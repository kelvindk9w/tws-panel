/**
 * backup-docker-cancelar.test.ts — "Cancelar backup" na camada do Docker (DockerCli).
 *
 * Matar o cliente `docker exec` não mata o processo dentro do container (moby#9098). Por isso o dump roda com
 * `docker exec -e TWS_BACKUP_JOB=<id>` e, ao cancelar, outro `docker exec` varre /proc/<pid>/environ no container e
 * manda TERM (depois KILL) a quem tem a marca. Aqui:
 *  - o docker é um script de mentira no PATH que registra os argumentos de cada chamada;
 *  - o script de varredura (KILL_JOB_SCRIPT) roda DE VERDADE nesta máquina, contra processos `sleep` que o próprio
 *    teste cria com a marca no ambiente (só eles podem ter o id gerado aqui).
 */
import { spawn, type ChildProcess } from "node:child_process";
import { randomBytes } from "node:crypto";
import { existsSync } from "node:fs";
import { chmod, mkdir, mkdtemp, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { BACKUP_JOB_ENV, DockerCli, KILL_JOB_SCRIPT, isValidJobId, killJobScript } from "../src/services/backup-docker.js";
import { removeDir } from "./helpers/tmp.js";

let dir: string;
let pathAntes: string | undefined;
let logFile: string;

/** Docker de mentira: registra cada chamada (um argumento por linha, "----" no fim) e roda `corpo`. */
async function dockerDeMentira(corpo: string): Promise<DockerCli> {
  const bin = path.join(dir, "bin");
  await mkdir(bin, { recursive: true });
  await writeFile(path.join(bin, "docker"), `#!/bin/sh\n{ printf '%s\\n' "$@"; echo ----; } >> '${logFile}'\n${corpo}\n`);
  await chmod(path.join(bin, "docker"), 0o755);
  process.env.PATH = `${bin}:${pathAntes}`;
  return new DockerCli({ socketPath: "/var/run/docker.sock", helperImage: "alpine", timeoutMs: 20_000 });
}

/** As chamadas registradas: cada uma, a lista de argumentos. */
async function chamadas(): Promise<string[][]> {
  if (!existsSync(logFile)) return [];
  const blocos = (await readFile(logFile, "utf8")).split("----\n").filter((b) => b.length > 0);
  return blocos.map((b) => b.replace(/\n$/, "").split("\n"));
}

beforeEach(async () => {
  dir = await mkdtemp(path.join(tmpdir(), "paas-backup-docker-cancelar-"));
  logFile = path.join(dir, "chamadas.log");
  pathAntes = process.env.PATH;
});
afterEach(async () => {
  process.env.PATH = pathAntes;
  await removeDir(dir);
});

const JOB = "a1b2c3d4e5f6";

describe("marca do backup no dump", () => {
  it("o dump roda com -e TWS_BACKUP_JOB=<id> antes do container; sem `job`, como antes", async () => {
    const cli = await dockerDeMentira("echo SELECT 1");
    await cli.execToFile("c1", "pg_dump app", ["app"], path.join(dir, "a.sql"), { job: JOB });
    await cli.execToFile("c1", "pg_dump app", ["app"], path.join(dir, "b.sql"));
    const [com, sem] = await chamadas();
    expect(com!.slice(0, 5)).toEqual(["exec", "-e", `${BACKUP_JOB_ENV}=${JOB}`, "c1", "sh"]);
    expect(com!.at(-1)).toBe("app");
    expect(sem!.slice(0, 3)).toEqual(["exec", "c1", "sh"]);
  });

  it("id fora do formato (shell, espaço, quebra de linha, vazio, longo): recusado antes de chamar o Docker", async () => {
    const cli = await dockerDeMentira("echo SELECT 1");
    for (const ruim of ["x; rm -rf /", "a b", "a\nb", "$(id)", "", "a".repeat(65), "../x", "a=b"]) {
      expect(isValidJobId(ruim), JSON.stringify(ruim)).toBe(false);
      await expect(cli.execToFile("c1", "pg_dump", [], path.join(dir, "x.sql"), { job: ruim })).rejects.toThrow(/identificador do backup inválido/);
    }
    expect(await chamadas()).toEqual([]);
    for (const bom of [JOB, "A_b-9", "x".repeat(64)]) expect(isValidJobId(bom)).toBe(true);
  });
});

describe("cancelar o dump", () => {
  it("encerra o cliente e varre o container com o id como argumento (nunca dentro do script)", async () => {
    // o dump (com -e) fica preso; a varredura (sem -e) termina na hora
    const cli = await dockerDeMentira('if [ "$2" = "-e" ]; then exec sleep 300; fi\nexit 0');
    const ctl = new AbortController();
    const p = cli.execToFile("c1", "pg_dump app", [], path.join(dir, "a.sql"), { job: JOB, signal: ctl.signal });
    setTimeout(() => ctl.abort(), 150);
    await expect(p).rejects.toThrow(/interrompido: o backup foi cancelado/);
    // sem limite de tempo aqui: se o cliente não fosse encerrado, o sleep de 300 s estouraria o prazo do teste
    const todas = await chamadas();
    expect(todas).toHaveLength(2);
    const varredura = todas[1]!;
    expect(varredura.slice(0, 4)).toEqual(["exec", "c1", "sh", "-c"]);
    // sem a marca na varredura (ela nunca se encerra) e o id só como último argumento ($1)
    expect(varredura).not.toContain("-e");
    expect(varredura.at(-1)).toBe(JOB);
    expect(varredura.at(-2)).toBe("sh");
    expect(varredura.join("\n")).toContain('want="TWS_BACKUP_JOB=$1"');
    expect(KILL_JOB_SCRIPT).not.toContain(JOB);
  }, 60_000);

  it("com compressão: o zstd também é encerrado e a promessa termina", async () => {
    const cli = await dockerDeMentira('if [ "$2" = "-e" ]; then head -c 100000 /dev/zero; exec sleep 300; fi\nexit 0');
    const ctl = new AbortController();
    const p = cli.execToFile("c1", "pg_dump app", [], path.join(dir, "a.sql.zst"), { job: JOB, signal: ctl.signal, compress: "zstd" });
    setTimeout(() => ctl.abort(), 200);
    await expect(p).rejects.toThrow(/interrompido/);
  }, 60_000);

  it("varredura que falha (container parado): o cancelamento termina mesmo assim", async () => {
    const cli = await dockerDeMentira('if [ "$2" = "-e" ]; then exec sleep 300; fi\necho "container is not running" >&2\nexit 1');
    const ctl = new AbortController();
    const p = cli.execToFile("c1", "pg_dump app", [], path.join(dir, "a.sql"), { job: JOB, signal: ctl.signal });
    setTimeout(() => ctl.abort(), 150);
    await expect(p).rejects.toThrow(/interrompido/);
    await expect(cli.killJob("c1", JOB)).resolves.toBeUndefined();
    // id inválido: nem tenta
    const antes = (await chamadas()).length;
    await cli.killJob("c1", "x; reboot");
    expect((await chamadas()).length).toBe(antes);
  }, 60_000);

  it("já cancelado antes de começar: o Docker nem é chamado", async () => {
    const cli = await dockerDeMentira("echo SELECT 1");
    const ctl = new AbortController();
    ctl.abort();
    await expect(cli.execToFile("c1", "pg_dump", [], path.join(dir, "a.sql"), { job: JOB, signal: ctl.signal })).rejects.toThrow(/interrompido/);
    await expect(cli.copyOut("c1", "/dados", path.join(dir, "a.tar"), { signal: ctl.signal })).rejects.toThrow(/interrompido/);
    expect(await chamadas()).toEqual([]);
  });

  it("docker cp: encerra só o cliente (o daemon é quem lê; não há processo no container para varrer)", async () => {
    const cli = await dockerDeMentira("exec sleep 300");
    const ctl = new AbortController();
    const p = cli.copyOut("c1", "/dados", path.join(dir, "a.tar"), { signal: ctl.signal });
    setTimeout(() => ctl.abort(), 150);
    await expect(p).rejects.toThrow(/interrompido/);
    const todas = await chamadas();
    expect(todas).toHaveLength(1);
    expect(todas[0]!.slice(0, 2)).toEqual(["cp", "c1:/dados"]);
  }, 60_000);

  it("sinal que nunca dispara: o dump termina normal e o ouvinte é tirado", async () => {
    const cli = await dockerDeMentira("echo SELECT 1");
    const ctl = new AbortController();
    await cli.execToFile("c1", "pg_dump", [], path.join(dir, "a.sql"), { job: JOB, signal: ctl.signal });
    ctl.abort(); // depois do fim: nada acontece (nenhuma varredura)
    await new Promise((r) => setTimeout(r, 50));
    expect(await chamadas()).toHaveLength(1);
  });
});

// ---------------------------------------------------------------------------
// O script de varredura de verdade, contra processos desta máquina com a marca
// ---------------------------------------------------------------------------
//
// A varredura do /proc inteiro leva um tempo que depende da carga e do número de processos da máquina. Por isso os
// casos de regra (marca exata, texto fixo, TERM e depois KILL) rodam o script gerado com uma raiz FALSA: uma pasta com
// <pid>/environ só dos processos do teste (pids reais: os sinais chegam de verdade), apagada quando o processo sai,
// como o /proc faz. Um caso só lê o /proc real, sem limite apertado de tempo, para provar o formato de lá.

describe.runIf(process.platform === "linux")("KILL_JOB_SCRIPT (rodando de verdade)", () => {
  const vivos: ChildProcess[] = [];
  let raiz: string;
  beforeEach(async () => {
    raiz = path.join(dir, "proc");
    await mkdir(raiz, { recursive: true });
  });
  afterEach(() => {
    for (const c of vivos.splice(0)) if (c.exitCode === null && c.signalCode === null) c.kill("SIGKILL");
  });

  /** Processo com `valor` na marca; com `raiz`, ganha a entrada <pid>/environ na raiz falsa (apagada ao sair). */
  async function marcado(valor: string | null, comando = "sleep 300", raizFalsa: string | null = raiz): Promise<ChildProcess> {
    const env: NodeJS.ProcessEnv = { ...process.env };
    if (valor !== null) env[BACKUP_JOB_ENV] = valor;
    const c = spawn("sh", ["-c", `exec ${comando}`], { env, stdio: "ignore" });
    vivos.push(c);
    if (raizFalsa && c.pid) {
      const pasta = path.join(raizFalsa, String(c.pid));
      await mkdir(pasta, { recursive: true });
      // mesmo formato do /proc: VAR=valor separados por NUL
      const linhas = Object.entries(env).map(([k, v]) => `${k}=${v ?? ""}`);
      await writeFile(path.join(pasta, "environ"), `${linhas.join("\0")}\0`);
      c.on("exit", () => void removeDir(pasta));
    }
    return c;
  }

  function vivo(c: ChildProcess): boolean {
    return c.exitCode === null && c.signalCode === null;
  }

  function fim(c: ChildProcess): Promise<NodeJS.Signals | number | null> {
    if (!vivo(c)) return Promise.resolve(c.signalCode ?? c.exitCode);
    return new Promise((resolve) => c.on("exit", (code, signal) => resolve(signal ?? code)));
  }

  function varrer(id: string, script = killJobScript(raiz)): Promise<number | null> {
    return new Promise((resolve) => {
      const c = spawn("sh", ["-c", script, "sh", id], { stdio: "ignore" });
      c.on("exit", (code) => resolve(code));
    });
  }

  it("em produção a raiz é sempre /proc; o gerador recusa raiz com aspas, espaço, curinga ou relativa", () => {
    expect(KILL_JOB_SCRIPT).toBe(killJobScript("/proc"));
    expect(KILL_JOB_SCRIPT).toContain("for d in /proc/[0-9]*; do");
    for (const ruim of ["", "proc", "/tmp/a b", "/tmp/$(id)", '/tmp/"x', "/tmp/'x", "/tmp/*", "/tmp/a;b"]) {
      expect(() => killJobScript(ruim), JSON.stringify(ruim)).toThrow(/raiz de processos inválida/);
    }
  });

  it("TERM só em quem tem a marca exata: outro id, um id que começa igual e um sem marca ficam", async () => {
    const id = `t${randomBytes(6).toString("hex")}`;
    const alvo = await marcado(id);
    const prefixo = await marcado(`${id}x`);
    const outro = await marcado(`t${randomBytes(6).toString("hex")}`);
    const semMarca = await marcado(null);
    expect(await varrer(id)).toBe(0);
    expect(await fim(alvo)).toBe("SIGTERM");
    for (const c of [prefixo, outro, semMarca]) expect(vivo(c)).toBe(true);
  }, 60_000);

  it("a comparação é de texto fixo: um ponto no id não casa com qualquer caractere", async () => {
    const base = randomBytes(6).toString("hex");
    const alvo = await marcado(`t${base}`);
    // "." seria "qualquer caractere" numa expressão regular
    expect(await varrer(`.${base}`)).toBe(0);
    expect(vivo(alvo)).toBe(true);
  }, 60_000);

  it("nada marcado: sai com 0 sem mandar sinal a ninguém", async () => {
    const outro = await marcado(`t${randomBytes(6).toString("hex")}`);
    expect(await varrer(`t${randomBytes(6).toString("hex")}`)).toBe(0);
    expect(vivo(outro)).toBe(true);
  }, 60_000);

  it("quem ignora o TERM leva KILL depois da espera", async () => {
    const id = `t${randomBytes(6).toString("hex")}`;
    // o "trap ''" faz o sh (e o sleep que ele abre) ignorar o TERM
    const teimoso = await marcado(id, `sh -c 'trap "" TERM; while :; do sleep 1; done'`);
    await new Promise((r) => setTimeout(r, 200)); // o trap precisa estar armado antes do TERM
    expect(await varrer(id)).toBe(0);
    expect(await fim(teimoso)).toBe("SIGKILL");
  }, 60_000);

  it("no /proc de verdade: o processo com a marca recebe TERM e o outro fica", async () => {
    const id = `t${randomBytes(6).toString("hex")}`;
    const alvo = await marcado(id, "sleep 300", null);
    const outro = await marcado(`${id}x`, "sleep 300", null);
    await new Promise((r) => setTimeout(r, 100)); // o exec do sh já trocou para o sleep
    expect(await varrer(id, KILL_JOB_SCRIPT)).toBe(0);
    expect(await fim(alvo)).toBe("SIGTERM");
    expect(vivo(outro)).toBe(true);
  }, 120_000);
});
