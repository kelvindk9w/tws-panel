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
import { BACKUP_JOB_ENV, DockerCli, KILL_JOB_SCRIPT, isValidJobId } from "../src/services/backup-docker.js";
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
    const cli = await dockerDeMentira('if [ "$2" = "-e" ]; then exec sleep 30; fi\nexit 0');
    const ctl = new AbortController();
    const inicio = Date.now();
    const p = cli.execToFile("c1", "pg_dump app", [], path.join(dir, "a.sql"), { job: JOB, signal: ctl.signal });
    setTimeout(() => ctl.abort(), 150);
    await expect(p).rejects.toThrow(/interrompido: o backup foi cancelado/);
    expect(Date.now() - inicio).toBeLessThan(10_000);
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
  });

  it("com compressão: o zstd também é encerrado e a promessa termina", async () => {
    const cli = await dockerDeMentira('if [ "$2" = "-e" ]; then head -c 100000 /dev/zero; exec sleep 30; fi\nexit 0');
    const ctl = new AbortController();
    const p = cli.execToFile("c1", "pg_dump app", [], path.join(dir, "a.sql.zst"), { job: JOB, signal: ctl.signal, compress: "zstd" });
    setTimeout(() => ctl.abort(), 200);
    await expect(p).rejects.toThrow(/interrompido/);
  });

  it("varredura que falha (container parado): o cancelamento termina mesmo assim", async () => {
    const cli = await dockerDeMentira('if [ "$2" = "-e" ]; then exec sleep 30; fi\necho "container is not running" >&2\nexit 1');
    const ctl = new AbortController();
    const p = cli.execToFile("c1", "pg_dump app", [], path.join(dir, "a.sql"), { job: JOB, signal: ctl.signal });
    setTimeout(() => ctl.abort(), 150);
    await expect(p).rejects.toThrow(/interrompido/);
    await expect(cli.killJob("c1", JOB)).resolves.toBeUndefined();
    // id inválido: nem tenta
    const antes = (await chamadas()).length;
    await cli.killJob("c1", "x; reboot");
    expect((await chamadas()).length).toBe(antes);
  });

  it("já cancelado antes de começar: o Docker nem é chamado", async () => {
    const cli = await dockerDeMentira("echo SELECT 1");
    const ctl = new AbortController();
    ctl.abort();
    await expect(cli.execToFile("c1", "pg_dump", [], path.join(dir, "a.sql"), { job: JOB, signal: ctl.signal })).rejects.toThrow(/interrompido/);
    await expect(cli.copyOut("c1", "/dados", path.join(dir, "a.tar"), { signal: ctl.signal })).rejects.toThrow(/interrompido/);
    expect(await chamadas()).toEqual([]);
  });

  it("docker cp: encerra só o cliente (o daemon é quem lê; não há processo no container para varrer)", async () => {
    const cli = await dockerDeMentira("exec sleep 30");
    const ctl = new AbortController();
    const p = cli.copyOut("c1", "/dados", path.join(dir, "a.tar"), { signal: ctl.signal });
    setTimeout(() => ctl.abort(), 150);
    await expect(p).rejects.toThrow(/interrompido/);
    const todas = await chamadas();
    expect(todas).toHaveLength(1);
    expect(todas[0]!.slice(0, 2)).toEqual(["cp", "c1:/dados"]);
  });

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

describe.runIf(process.platform === "linux")("KILL_JOB_SCRIPT (rodando de verdade)", () => {
  const vivos: ChildProcess[] = [];
  afterEach(() => {
    for (const c of vivos.splice(0)) if (c.exitCode === null && c.signalCode === null) c.kill("SIGKILL");
  });

  function marcado(valor: string, comando = "sleep 30"): ChildProcess {
    const c = spawn("sh", ["-c", `exec ${comando}`], { env: { ...process.env, [BACKUP_JOB_ENV]: valor }, stdio: "ignore" });
    vivos.push(c);
    return c;
  }

  function fim(c: ChildProcess): Promise<NodeJS.Signals | number | null> {
    if (c.exitCode !== null || c.signalCode !== null) return Promise.resolve(c.signalCode ?? c.exitCode);
    return new Promise((resolve) => c.on("exit", (code, signal) => resolve(signal ?? code)));
  }

  function varrer(id: string): Promise<number | null> {
    return new Promise((resolve) => {
      const c = spawn("sh", ["-c", KILL_JOB_SCRIPT, "sh", id], { stdio: "ignore" });
      c.on("exit", (code) => resolve(code));
    });
  }

  it("TERM só em quem tem a marca exata: outro id, um id que começa igual e um sem marca ficam", async () => {
    const id = `t${randomBytes(6).toString("hex")}`;
    const alvo = marcado(id);
    const prefixo = marcado(`${id}x`);
    const outro = marcado(`t${randomBytes(6).toString("hex")}`);
    const semMarca = spawn("sleep", ["30"], { stdio: "ignore" });
    vivos.push(semMarca);
    await new Promise((r) => setTimeout(r, 100));
    expect(await varrer(id)).toBe(0);
    expect(await fim(alvo)).toBe("SIGTERM");
    await new Promise((r) => setTimeout(r, 100));
    for (const c of [prefixo, outro, semMarca]) expect(c.exitCode === null && c.signalCode === null).toBe(true);
  });

  it("a comparação é de texto fixo: um ponto no id não casa com qualquer caractere", async () => {
    const base = randomBytes(6).toString("hex");
    const alvo = marcado(`t${base}`);
    await new Promise((r) => setTimeout(r, 100));
    // "." seria "qualquer caractere" numa expressão regular
    expect(await varrer(`.${base}`)).toBe(0);
    await new Promise((r) => setTimeout(r, 100));
    expect(alvo.exitCode === null && alvo.signalCode === null).toBe(true);
  });

  it("nada marcado: sai na hora com 0", async () => {
    const inicio = Date.now();
    expect(await varrer(`t${randomBytes(6).toString("hex")}`)).toBe(0);
    expect(Date.now() - inicio).toBeLessThan(3000);
  });

  it("quem ignora o TERM leva KILL depois de 5 s", async () => {
    const id = `t${randomBytes(6).toString("hex")}`;
    // o "trap ''" faz o sh (e o sleep que ele abre) ignorar o TERM
    const teimoso = marcado(id, `sh -c 'trap "" TERM; while :; do sleep 1; done'`);
    await new Promise((r) => setTimeout(r, 200));
    expect(await varrer(id)).toBe(0);
    expect(await fim(teimoso)).toBe("SIGKILL");
  }, 20_000);
});
