/**
 * backup-archive.test.ts — o 7-Zip que monta e confere os .7z.
 *
 * Um 7zz de mentira (script Node) registra os argumentos e o que chegou pela
 * entrada padrão: a regra é que a senha NUNCA aparece nos argumentos (que
 * qualquer processo da máquina vê no `ps`) — ela vai pelo stdin.
 *
 * Com PAAS_TEST_7Z apontando para um 7zz de verdade, roda também um teste
 * real (criar cifrado, testar com a senha certa e errada, extrair).
 */
import { chmod, mkdir, mkdtemp, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { ArchiveError, SevenZip, SevenZipProgressParser, parseArchiveListing, parseArchiveWarnings, parseSevenZipPercent } from "../src/services/backup-archive.js";
import { removeDir } from "./helpers/tmp.js";
import { COMPRESS_NICE } from "../src/services/backup-compress.js";

let dir: string;
let fakeBin: string;
let logFile: string;

const FAKE = `#!/usr/bin/env node
const fs = require("node:fs");
const args = process.argv.slice(2);
let input = "";
process.stdin.on("data", (c) => (input += c));
process.stdin.on("end", () => {
  // o nice é lido depois da entrada: o painel baixa a prioridade logo ao iniciar, antes de escrever nela
  fs.appendFileSync(process.env.FAKE_LOG, JSON.stringify({ args, stdin: input, cwd: process.cwd(), nice: require("node:os").getPriority() }) + "\\n");
  const mode = process.env.FAKE_MODE || "ok";
  if (mode === "slow") return setTimeout(() => process.exit(0), 5000);
  if (mode === "crash") { process.stderr.write("ERROR: Data Error : arquivo.7z\\n"); process.exit(2); }
  if (mode === "warnbare") return process.exit(1);
  if (mode === "warn") {
    // saída do 7-Zip 24 com uma entrada que sumiu e um arquivo sem leitura (código 1)
    const inputs = args.filter((a) => a.startsWith("/") && !a.endsWith(".7z"));
    fs.writeFileSync(args.find((a) => a.endsWith(".7z")), "7z|aberto");
    process.stderr.write("\\nWARNING: errno=2 : No such file or directory\\n" + inputs[0] + "/sumiu.json\\n\\n");
    process.stderr.write("Scan WARNINGS for files and folders:\\n\\n" + inputs[0] + "/sumiu.json : errno=2 : No such file or directory\\n");
    process.stderr.write(inputs[0] + "/sub/trancado.key : errno=13 : Permission denied\\n----------------\\nScan WARNINGS: 2\\n");
    return process.exit(1);
  }
  if (process.env.FAKE_PROGRESS && args[0] === "a") {
    // progresso real do 7zz (fixture) na saída padrão, em pedaços pequenos que partem os trechos ao meio
    const data = fs.readFileSync(process.env.FAKE_PROGRESS);
    const inputs = args.filter((a) => a.startsWith("/") && !a.endsWith(".7z"));
    if (mode === "progresswarn") process.stderr.write("\\nScan WARNINGS for files and folders:\\n\\n" + inputs[0] + "/sumiu.json : errno=2 : No such file or directory\\n");
    let i = 0;
    const step = () => {
      if (i >= data.length) {
        fs.writeFileSync(args.find((a) => a.endsWith(".7z")), "7z|aberto");
        return process.exit(mode === "progresswarn" ? 1 : 0);
      }
      const chunk = data.subarray(i, i + 37);
      i += 37;
      process.stdout.write(chunk, step);
    };
    return step();
  }
  const cmd = args[0];
  if (cmd === "a") {
    const archive = args.find((a) => a.endsWith(".7z"));
    // como o 7zz: acrescentar a um .7z cifrado lê a senha do que existe e, numa segunda linha, a do que entra
    const lines = input.split("\\n");
    let pw = args.includes("-p") ? lines[0] : null;
    const cur = fs.existsSync(archive) ? fs.readFileSync(archive, "utf8") : "";
    if (pw !== null && cur.startsWith("7z|senha:")) {
      if (lines[0] !== cur.slice(9)) { process.stdout.write("ERROR: Wrong password\\n"); return process.exit(2); }
      if (!lines[1]) { process.stderr.write("\\n\\nBreak signaled\\n"); return process.exit(255); }
      pw = lines[1];
    }
    fs.writeFileSync(archive, "7z|" + (pw !== null ? "senha:" + pw : "aberto"));
    return process.exit(0);
  }
  if (cmd === "t" || cmd === "x") {
    const archive = args.find((a) => a.endsWith(".7z"));
    const content = fs.readFileSync(archive, "utf8");
    const pw = content.startsWith("7z|senha:") ? content.slice(9) : null;
    if (pw !== null && input.trim() !== pw) {
      // com -so a saída padrão é o dado: o 7-Zip escreve o erro na saída de erro
      (args.includes("-so") ? process.stderr : process.stdout).write("ERROR: Cannot open encrypted archive. Wrong password?\\n");
      return process.exit(2);
    }
    if (cmd === "x" && args.includes("-so")) {
      if (mode === "sofail") { process.stderr.write("ERROR: CRC Failed\\n"); return process.exit(2); }
      process.stdout.write("bytes-do-tar:" + args[args.length - 1]);
      return process.exit(0);
    }
    if (cmd === "x") {
      const out = args.find((a) => a.startsWith("-o")).slice(2);
      fs.mkdirSync(out, { recursive: true });
      fs.writeFileSync(out + "/extraido.txt", "ok");
    }
    return process.exit(0);
  }
  if (cmd === "l") {
    if (input.trim() === "errada") { process.stdout.write("ERROR: Cannot open encrypted archive. Wrong password?\\n"); return process.exit(2); }
    process.stdout.write("Path = manifesto.json\\nSize = 120\\nPacked Size = 80\\n\\nPath = bancos\\nFolder = +\\nSize = 0\\n\\nPath = bancos/db/loja.sql\\nSize = 9000000000\\nFolder = -\\n\\n");
    return process.exit(0);
  }
  if (cmd === "i") return process.exit(0);
  process.exit(7);
});
`;

function calls(): Array<{ args: string[]; stdin: string; cwd: string; nice: number }> {
  return readFile(logFile, "utf8").then((t) =>
    t
      .split("\n")
      .filter(Boolean)
      .map((l) => JSON.parse(l) as { args: string[]; stdin: string; cwd: string; nice: number }),
  ) as unknown as Array<{ args: string[]; stdin: string; cwd: string; nice: number }>;
}

beforeEach(async () => {
  dir = await mkdtemp(path.join(tmpdir(), "paas-7z-"));
  fakeBin = path.join(dir, "7zz");
  logFile = path.join(dir, "log.jsonl");
  await writeFile(fakeBin, FAKE);
  await chmod(fakeBin, 0o755);
  process.env.FAKE_LOG = logFile;
  process.env.FAKE_MODE = "ok";
});

afterEach(async () => {
  delete process.env.FAKE_MODE;
  delete process.env.FAKE_PROGRESS;
  await removeDir(dir);
});

describe("SevenZip (7zz de mentira)", () => {
  it("cifrado: senha pelo stdin, nunca nos argumentos; nomes cifrados (-mhe=on)", async () => {
    const z = new SevenZip({ bin: fakeBin });
    const archive = path.join(dir, "b.7z");
    await z.create(archive, [path.join(dir, "log.jsonl")], { password: "frase-secreta-longa" });
    const [call] = await calls();
    expect(call!.args).toContain("-mhe=on");
    expect(call!.args).toContain("-p");
    expect(call!.args.join(" ")).not.toContain("frase-secreta-longa");
    expect(call!.stdin).toBe("frase-secreta-longa\n");
  });

  it("sem senha: .7z comum, nada no stdin", async () => {
    const z = new SevenZip({ bin: fakeBin });
    await z.create(path.join(dir, "b.7z"), [dir], {});
    const [call] = await calls();
    expect(call!.args).not.toContain("-p");
    expect(call!.args).not.toContain("-mhe=on");
    expect(call!.stdin).toBe("");
  });

  it("testa e extrai com a senha certa; a errada vira wrong_password", async () => {
    const z = new SevenZip({ bin: fakeBin });
    const archive = path.join(dir, "b.7z");
    await z.create(archive, [dir], { password: "frase-secreta-longa" });
    await z.test(archive, "frase-secreta-longa");
    const err = await z.test(archive, "outra-senha-qualquer").catch((e: unknown) => e);
    expect(err).toBeInstanceOf(ArchiveError);
    expect((err as ArchiveError).code).toBe("wrong_password");
    expect((err as ArchiveError).message).not.toContain("outra-senha-qualquer");
    const out = path.join(dir, "saida");
    await z.extract(archive, out, "frase-secreta-longa");
    expect(await readFile(path.join(out, "extraido.txt"), "utf8")).toBe("ok");
  });

  it("extrair só alguns caminhos (teste de restauração): passa os nomes depois do arquivo; sem a lista, nada muda", async () => {
    const z = new SevenZip({ bin: fakeBin });
    const archive = path.join(dir, "b.7z");
    await z.create(archive, [dir], {});
    await z.extract(archive, path.join(dir, "s1"), null, ["manifesto.json", "bancos"]);
    await z.extract(archive, path.join(dir, "s2"), null);
    const all = await calls();
    const only = all[1]!.args;
    expect(only.slice(only.indexOf(archive))).toEqual([archive, "manifesto.json", "bancos"]);
    const full = all[2]!.args;
    expect(full[full.length - 1]).toBe(archive);
  });

  it("sem senha num arquivo comum: passa -p vazio para nunca ficar esperando a senha", async () => {
    const z = new SevenZip({ bin: fakeBin });
    const archive = path.join(dir, "b.7z");
    await z.create(archive, [dir], {});
    await z.test(archive, null);
    const all = await calls();
    expect(all[1]!.args).toContain("-p");
    expect(all[1]!.stdin).toBe("");
  });

  it("arquivo corrompido e prazo esgotado", async () => {
    // o prazo curto só vale para o caso "slow"; no "crash" o processo precisa subir (com a máquina ocupada passa de 200 ms)
    const z = new SevenZip({ bin: fakeBin, timeoutMs: 200 });
    const zCrash = new SevenZip({ bin: fakeBin, timeoutMs: 30_000 });
    process.env.FAKE_MODE = "crash";
    const err = await zCrash.test(path.join(dir, "x.7z"), null).catch((e: unknown) => e);
    expect((err as ArchiveError).code).toBe("failed");
    expect((err as ArchiveError).message).toMatch(/Data Error/);
    process.env.FAKE_MODE = "slow";
    const slow = await z.test(path.join(dir, "x.7z"), null).catch((e: unknown) => e);
    expect((slow as ArchiveError).code).toBe("timeout");
  });

  it("código 1 (aviso: arquivo não lido ou que sumiu) ao criar é falha, com os arquivos no motivo", async () => {
    const z = new SevenZip({ bin: fakeBin });
    process.env.FAKE_MODE = "warn";
    const painel = path.join(dir, "painel");
    const err = await z.create(path.join(dir, "b.7z"), [painel], {}).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(ArchiveError);
    expect((err as ArchiveError).code).toBe("incomplete");
    expect((err as ArchiveError).message).toMatch(/2 arquivo\(s\)/);
    expect((err as ArchiveError).message).toContain("painel/sumiu.json (não encontrado)");
    expect((err as ArchiveError).message).toContain("painel/sub/trancado.key (sem permissão de leitura)");
    expect((err as ArchiveError).message).not.toContain(dir);
  });

  it("código 1 sem lista de arquivos ao criar também é falha; ao testar ou extrair segue valendo como antes", async () => {
    const z = new SevenZip({ bin: fakeBin });
    process.env.FAKE_MODE = "warnbare";
    const err = await z.create(path.join(dir, "b.7z"), [dir], {}).catch((e: unknown) => e);
    expect((err as ArchiveError).code).toBe("incomplete");
    expect((err as ArchiveError).message).toMatch(/não conseguiu ler algum arquivo/);
    await expect(z.test(path.join(dir, "b.7z"), null)).resolves.toBeUndefined();
  });

  it("parseArchiveWarnings: caminho a partir da entrada, sem repetir, outros erros com o texto do 7-Zip", () => {
    const out = [
      "/tmp/s/painel/a : errno=2 : No such file or directory",
      "/tmp/s/painel/a : errno=2 : No such file or directory",
      "/outro/lugar/b : errno=5 : Input/output error",
      "linha qualquer",
    ].join("\n");
    expect(parseArchiveWarnings(out, ["/tmp/s/painel"])).toEqual(["painel/a (não encontrado)", "b (Input/output error)"]);
  });

  it("muitos arquivos com aviso: o motivo mostra cinco e conta o resto", async () => {
    const z = new SevenZip({ bin: fakeBin });
    const lines = Array.from({ length: 7 }, (_, i) => `${dir}/f${i} : errno=2 : No such file or directory`).join("\\n");
    await writeFile(fakeBin, FAKE.replace('if (mode === "warnbare") return process.exit(1);', `if (mode === "warnbare") { process.stdout.write("${lines}\\n"); return process.exit(1); }`));
    process.env.FAKE_MODE = "warnbare";
    const err = await z.create(path.join(dir, "b.7z"), [dir], {}).catch((e: unknown) => e);
    expect((err as ArchiveError).message).toMatch(/7 arquivo\(s\): .*f4 \(não encontrado\) e mais 2\./);
  });

  it("compressão rápida: LZMA2 nível 1 (o -mx=5 de antes não volta)", async () => {
    const z = new SevenZip({ bin: fakeBin });
    await z.create(path.join(dir, "b.7z"), [path.join(dir, "log.jsonl")], {});
    const [call] = await calls();
    expect(call!.args.slice(0, 3)).toEqual(["a", "-t7z", "-mx=1"]);
    expect(call!.args.some((a) => a.startsWith("-mx=5"))).toBe(false);
  });

  it("dumps já comprimidos (.zst): só guardados (-mx=0), numa segunda chamada, com o caminho de dentro da pasta; a primeira os pula", async () => {
    const z = new SevenZip({ bin: fakeBin });
    const content = path.join(dir, "conteudo");
    const bancos = path.join(content, "bancos");
    const archive = path.join(dir, "b.7z");
    const stored = [path.join(bancos, "db", "app.sql.zst"), path.join(bancos, "db", "_papeis.sql.zst"), path.join(bancos, "-mongo.archive.zst")];
    await mkdir(path.join(bancos, "db"), { recursive: true });
    await z.create(archive, [bancos, path.join(content, "volumes"), path.join(content, "manifesto.json")], { stored });
    const [packed, copy, ...rest] = await calls();
    expect(rest).toEqual([]);
    expect(packed!.args).toEqual([
      "a",
      "-t7z",
      "-mx=1",
      "-x!bancos/db/app.sql.zst",
      "-x!bancos/db/_papeis.sql.zst",
      "-x!bancos/-mongo.archive.zst",
      "-bd",
      "-bsp0",
      "-bso0",
      "-y",
      archive,
      bancos,
      path.join(content, "volumes"),
      path.join(content, "manifesto.json"),
    ]);
    expect(copy!.args).toEqual(["a", "-t7z", "-mx=0", "-bd", "-bsp0", "-bso0", "-y", "--", archive, "bancos/db/app.sql.zst", "bancos/db/_papeis.sql.zst", "bancos/-mongo.archive.zst"]);
    expect(copy!.cwd).toBe(content);
    expect(copy!.stdin).toBe("");
  });

  it("cifrado: as duas chamadas cifram com nomes escondidos, e a que acrescenta manda a senha DUAS vezes pelo stdin", async () => {
    const z = new SevenZip({ bin: fakeBin });
    const bancos = path.join(dir, "conteudo", "bancos");
    await mkdir(bancos, { recursive: true });
    const archive = path.join(dir, "externo.7z");
    await z.create(archive, [bancos], { password: "frase-secreta-longa", stored: [path.join(bancos, "db", "app.sql.zst")] });
    const all = await calls();
    expect(all).toHaveLength(2);
    for (const c of all) {
      expect(c.args).toContain("-p");
      expect(c.args).toContain("-mhe=on");
      expect(c.args.join(" ")).not.toContain("frase-secreta-longa");
    }
    expect(all[0]!.stdin).toBe("frase-secreta-longa\n");
    expect(all[1]!.stdin).toBe("frase-secreta-longa\nfrase-secreta-longa\n");
    // o .7z resultante abre com a senha
    await z.test(archive, "frase-secreta-longa");
  });

  it("guardado que é a própria entrada, ou fora de todas: entra pelo nome, sem pular nada na primeira chamada", async () => {
    const z = new SevenZip({ bin: fakeBin });
    const solto = path.join(dir, "fora", "solto.sql.zst");
    const proprio = path.join(dir, "proprio.sql.zst");
    await mkdir(path.join(dir, "fora"));
    await z.create(path.join(dir, "b.7z"), [proprio, path.join(dir, "manifesto.json")], { stored: [proprio, solto] });
    const [packed, primeiro, segundo] = await calls();
    expect(packed!.args.filter((a) => a.startsWith("-x!"))).toEqual([]);
    expect(packed!.args.slice(-1)).toEqual([path.join(dir, "manifesto.json")]);
    expect(primeiro!.cwd).toBe(dir);
    expect(primeiro!.args.slice(-1)).toEqual(["proprio.sql.zst"]);
    expect(segundo!.cwd).toBe(path.join(dir, "fora"));
    expect(segundo!.args.slice(-1)).toEqual(["solto.sql.zst"]);
  });

  it("só guardados (nada para comprimir): a primeira chamada cria com a senha uma vez; as seguintes acrescentam com duas", async () => {
    const z = new SevenZip({ bin: fakeBin });
    const a = path.join(dir, "a", "x.sql.zst");
    const b = path.join(dir, "b", "y.sql.zst");
    await mkdir(path.join(dir, "a"));
    await mkdir(path.join(dir, "b"));
    await z.create(path.join(dir, "b.7z"), [a, b], { password: "frase", stored: [a, b] });
    const all = await calls();
    expect(all.map((c) => c.stdin)).toEqual(["frase\n", "frase\nfrase\n"]);
    expect(all.every((c) => c.args.includes("-mx=0"))).toBe(true);
  });

  it("acrescentar a um .7z cifrado com a senha uma vez só: o 7zz para (Break signaled), que é erro de senha; por isso vão duas", async () => {
    const archive = path.join(dir, "c.7z");
    await writeFile(archive, "7z|senha:frase");
    const { spawnSync } = await import("node:child_process");
    const r = spawnSync(fakeBin, ["a", "-t7z", "-mx=0", "-p", "-mhe=on", "--", archive, "x.zst"], { input: "frase\n", env: process.env });
    expect(r.status).toBe(255);
    expect(r.stderr.toString()).toContain("Break signaled");
  });

  it("nome com curinga do 7-Zip num guardado é recusado (pularia outros arquivos)", async () => {
    const z = new SevenZip({ bin: fakeBin });
    const bancos = path.join(dir, "bancos");
    await expect(z.create(path.join(dir, "b.7z"), [bancos], { stored: [path.join(bancos, "a*.zst")] })).rejects.toMatchObject({ code: "failed" });
    await expect(z.create(path.join(dir, "b.7z"), [bancos], { stored: [path.join(bancos, "a?.zst")] })).rejects.toMatchObject({ code: "failed" });
  });

  it("prioridade baixa: criar (as duas etapas), testar, listar e extrair rodam com nice 10, como o zstd", async () => {
    const z = new SevenZip({ bin: fakeBin });
    const bancos = path.join(dir, "bancos");
    const archive = path.join(dir, "p.7z");
    await z.create(archive, [bancos, path.join(dir, "manifesto.json")], { password: "frase", stored: [path.join(bancos, "app.sql.zst")] });
    await z.test(archive, "frase");
    await z.list(archive, "frase");
    await z.extract(archive, path.join(dir, "saida"), "frase");
    const log = await calls();
    expect(log.map((c) => c.args[0])).toEqual(["a", "a", "t", "l", "x"]);
    for (const c of log) expect(c.nice).toBeGreaterThanOrEqual(COMPRESS_NICE);
  });

  it("progresso: cada etapa informa a sua porcentagem, com a etapa", async () => {
    const z = new SevenZip({ bin: fakeBin });
    const fixture = path.join(dir, "progresso.txt");
    // cada leitura num pedaço próprio (o 7zz de mentira manda 37 bytes por vez)
    await writeFile(fixture, ["  0%", " 40% 1 + a", "100%"].map((t) => t.padEnd(36, " ") + "\b").join(""));
    process.env.FAKE_PROGRESS = fixture;
    const bancos = path.join(dir, "bancos");
    const seen: string[] = [];
    await z.create(path.join(dir, "b.7z"), [bancos, path.join(dir, "manifesto.json")], {
      stored: [path.join(bancos, "app.sql.zst")],
      onProgress: (p, part) => seen.push(`${part}:${p}`),
    });
    // o sistema pode juntar dois pedaços numa leitura só (vale a última porcentagem dela): confere a ordem e o fim
    const packed = seen.filter((x) => x.startsWith("packed:"));
    const stored = seen.filter((x) => x.startsWith("stored:"));
    expect(seen).toEqual([...packed, ...stored]);
    for (const list of [packed, stored]) {
      const values = list.map((x) => Number(x.split(":")[1]));
      expect(values.every((v) => [0, 40, 100].includes(v))).toBe(true);
      expect(values).toEqual([...values].sort((a, b) => a - b));
      expect(values.at(-1)).toBe(100);
    }
  });

  it("cancelado no meio da criação (C2): o 7zz é morto e nenhuma etapa seguinte começa", async () => {
    const z = new SevenZip({ bin: fakeBin });
    process.env.FAKE_MODE = "slow";
    const ctl = new AbortController();
    const bancos = path.join(dir, "bancos");
    const p = z.create(path.join(dir, "b.7z"), [bancos], { stored: [path.join(bancos, "a.zst")], signal: ctl.signal });
    // cancela com a primeira etapa já rodando (o 7zz de mentira registra a chamada ao começar; com a máquina
    // ocupada ele pode levar mais que um tempo fixo para iniciar)
    for (let i = 0; i < 500 && (await readFile(logFile, "utf8").catch(() => "")) === ""; i++) await new Promise((r) => setTimeout(r, 10));
    ctl.abort();
    await expect(p).rejects.toMatchObject({ code: "cancelled" });
    expect(await calls()).toHaveLength(1);
  });

  it("disponível só quando o programa existe", async () => {
    expect(await new SevenZip({ bin: fakeBin }).available()).toBe(true);
    expect(await new SevenZip({ bin: path.join(dir, "nao-existe") }).available()).toBe(false);
    const err = await new SevenZip({ bin: path.join(dir, "nao-existe") }).create(path.join(dir, "a.7z"), [dir], {}).catch((e: unknown) => e);
    expect((err as ArchiveError).code).toBe("missing");
  });
});

const REAL = process.env.PAAS_TEST_7Z;
describe.skipIf(!REAL)("SevenZip (7zz de verdade, PAAS_TEST_7Z)", () => {
  it("cria cifrado com nomes cifrados, testa e extrai", async () => {
    const z = new SevenZip({ bin: REAL! });
    const src = path.join(dir, "src");
    await mkdir(path.join(src, "bancos"), { recursive: true });
    await writeFile(path.join(src, "bancos", "app.sql"), "create table x(id int);\n");
    const archive = path.join(dir, "real.7z");
    await z.create(archive, [path.join(src, "bancos")], { password: "frase-secreta-longa" });
    await z.test(archive, "frase-secreta-longa");
    expect(((await z.test(archive, "errada-errada").catch((e: unknown) => e)) as ArchiveError).code).toBe("wrong_password");
    expect(((await z.test(archive, null).catch((e: unknown) => e)) as ArchiveError).code).toBe("wrong_password");
    const out = path.join(dir, "out");
    await z.extract(archive, out, "frase-secreta-longa");
    expect(await readFile(path.join(out, "bancos", "app.sql"), "utf8")).toContain("create table");
  });

  it("dumps .zst só guardados (Copy) e o resto em LZMA2, cifrado com nomes escondidos nas duas etapas; abre com a senha", async () => {
    const z = new SevenZip({ bin: REAL! });
    const content = path.join(dir, "conteudo");
    await mkdir(path.join(content, "bancos", "db"), { recursive: true });
    await writeFile(path.join(content, "bancos", "db", "app.sql.zst"), Buffer.from([0x28, 0xb5, 0x2f, 0xfd, 1, 2, 3]));
    await writeFile(path.join(content, "bancos", "cache-redis.tar"), "tar do redis");
    await writeFile(path.join(content, "manifesto.json"), "{}");
    const archive = path.join(dir, "externo.7z");
    const parts = new Set<string>();
    await z.create(archive, [path.join(content, "bancos"), path.join(content, "manifesto.json")], {
      password: "frase-secreta-longa",
      stored: [path.join(content, "bancos", "db", "app.sql.zst")],
      onProgress: (_p, part) => void parts.add(part),
    });
    expect([...parts].sort()).toEqual(["packed", "stored"]);
    const { execFileSync } = await import("node:child_process");
    const listing = execFileSync(REAL!, ["l", "-slt", "-ba", archive], { input: "frase-secreta-longa\n" }).toString();
    const methods = Object.fromEntries(
      listing
        .split(/\n\n/)
        .map((b) => [/^Path = (.+)$/m.exec(b)?.[1], /^Method = (.*)$/m.exec(b)?.[1]])
        .filter(([p, m]) => p && m),
    );
    expect(methods["bancos/db/app.sql.zst"]).toMatch(/^Copy 7zAES/);
    expect(methods["bancos/cache-redis.tar"]).toMatch(/^LZMA2:\d+ 7zAES/);
    expect(methods["manifesto.json"]).toMatch(/^LZMA2:\d+ 7zAES/);
    // nomes escondidos: sem a senha nem a listagem abre
    expect(((await z.list(archive, null).catch((e: unknown) => e)) as ArchiveError).code).toBe("wrong_password");
    const out = path.join(dir, "out");
    await z.extract(archive, out, "frase-secreta-longa");
    expect([...(await readFile(path.join(out, "bancos", "db", "app.sql.zst")))]).toEqual([0x28, 0xb5, 0x2f, 0xfd, 1, 2, 3]);
    expect(await readFile(path.join(out, "bancos", "cache-redis.tar"), "utf8")).toBe("tar do redis");
  });

  it("entrada que sumiu e arquivo sem permissão: o 7-Zip sai com código 1 e o backup é recusado", async () => {
    const z = new SevenZip({ bin: REAL! });
    const src = path.join(dir, "painel");
    await mkdir(path.join(src, "sub"), { recursive: true });
    await writeFile(path.join(src, "users.json"), "{}");
    await writeFile(path.join(src, "sub", "trancado.key"), "x");
    await chmod(path.join(src, "sub", "trancado.key"), 0o000);
    try {
      const err = await z.create(path.join(dir, "p.7z"), [src, path.join(dir, "sumiu.json")], {}).catch((e: unknown) => e);
      expect((err as ArchiveError).code).toBe("incomplete");
      expect((err as ArchiveError).message).toContain("sumiu.json (não encontrado)");
      expect((err as ArchiveError).message).toContain("painel/sub/trancado.key (sem permissão de leitura)");
    } finally {
      await chmod(path.join(src, "sub", "trancado.key"), 0o600);
    }
  });
});

describe("listar o conteúdo do .7z (tamanhos antes de extrair)", () => {
  it("lista os arquivos com o tamanho que terão, sem as pastas; a senha vai pelo stdin", async () => {
    const z = new SevenZip({ bin: fakeBin });
    const archive = path.join(dir, "b.7z");
    await writeFile(archive, "7z|aberto");
    expect(await z.list(archive, null)).toEqual([
      { path: "manifesto.json", size: 120 },
      { path: "bancos/db/loja.sql", size: 9_000_000_000 },
    ]);
    await z.list(archive, "frase");
    const sent = await calls();
    expect(sent[0]!.args).toEqual(["l", "-slt", "-ba", "-p", archive]);
    expect(sent[1]!.args).toEqual(["l", "-slt", "-ba", archive]);
    expect(sent[1]!.args.join(" ")).not.toContain("frase");
    expect(sent[1]!.stdin).toBe("frase\n");
  });

  it("senha errada é erro do 7-Zip", async () => {
    const z = new SevenZip({ bin: fakeBin });
    await expect(z.list(path.join(dir, "b.7z"), "errada")).rejects.toMatchObject({ code: "wrong_password" });
  });

  it("parseArchiveListing ignora blocos sem caminho ou sem tamanho e aceita CRLF", () => {
    expect(parseArchiveListing("Path = a\r\nSize = 5\r\n\r\nPath = b\r\n\r\nSize = 3\r\n\r\nPath = c\r\nSize = x\r\n\r\nPath = d\r\nFolder = +\r\nSize = 0\r\n")).toEqual([{ path: "a", size: 5 }]);
    expect(parseArchiveListing("")).toEqual([]);
  });
});

describe("listar um .tar de dentro do .7z sem extrair no disco", () => {
  /** tar de mentira: lê o que o 7zz mandou e imprime uma entrada por linha (ou falha). */
  const FAKE_TAR = `#!/usr/bin/env node
const fs = require("node:fs");
let input = "";
process.stdin.on("data", (c) => (input += c));
process.stdin.on("end", () => {
  fs.appendFileSync(process.env.FAKE_LOG, JSON.stringify({ tar: process.argv.slice(2), stdin: input }) + "\\n");
  if (process.env.FAKE_TAR === "fail") { process.stderr.write("tar: This does not look like a tar archive\\n"); return process.exit(2); }
  if (process.env.FAKE_TAR === "silent") return process.exit(2);
  process.stdout.write("pasta/\\npasta/a.txt\\npasta/b.txt");
  process.exit(0);
});
`;
  let tarBin: string;
  beforeEach(async () => {
    tarBin = path.join(dir, "tar");
    await writeFile(tarBin, FAKE_TAR);
    await chmod(tarBin, 0o755);
    delete process.env.FAKE_TAR;
  });

  it("o 7zz manda o .tar pela saída padrão (senha pelo stdin) e o tar -t conta as entradas", async () => {
    const z = new SevenZip({ bin: fakeBin, tarBin });
    const archive = path.join(dir, "v.7z");
    await writeFile(archive, "7z|senha:frase");
    expect(await z.listTar(archive, "frase", "volumes/web.tar")).toBe(3);
    const sent = await calls();
    const zip = sent.find((c) => c.args)!;
    expect(zip.args).toEqual(["x", "-so", "-bd", "-bsp0", archive, "volumes/web.tar"]);
    expect(zip.stdin).toBe("frase\n");
    // o 7zz da conferência também roda com prioridade baixa
    expect(zip.nice).toBeGreaterThanOrEqual(COMPRESS_NICE);
    const tar = (sent as unknown as Array<{ tar?: string[]; stdin: string }>).find((c) => c.tar)!;
    expect(tar).toEqual({ tar: ["-tf", "-"], stdin: "bytes-do-tar:volumes/web.tar" });
    await writeFile(archive, "7z|aberto");
    expect(await z.listTar(archive, null, "volumes/web.tar")).toBe(3);
    expect((await calls()).filter((c) => c.args).at(-1)!.args).toContain("-p");
  });

  it("CRC errado, senha errada, .tar ilegível, programa ausente e prazo: erro claro", async () => {
    const archive = path.join(dir, "v.7z");
    await writeFile(archive, "7z|senha:frase");
    const z = new SevenZip({ bin: fakeBin, tarBin });
    await expect(z.listTar(archive, "errada", "volumes/web.tar")).rejects.toMatchObject({ code: "wrong_password" });
    process.env.FAKE_MODE = "sofail";
    await expect(z.listTar(archive, "frase", "volumes/web.tar")).rejects.toMatchObject({ code: "failed", message: expect.stringContaining("código 2") });
    process.env.FAKE_MODE = "ok";
    process.env.FAKE_TAR = "fail";
    await expect(z.listTar(archive, "frase", "volumes/web.tar")).rejects.toMatchObject({ code: "failed", message: expect.stringContaining("does not look like") });
    process.env.FAKE_TAR = "silent";
    await expect(z.listTar(archive, "frase", "volumes/web.tar")).rejects.toMatchObject({ message: "O arquivo volumes/web.tar não é um .tar legível." });
    delete process.env.FAKE_TAR;
    await expect(new SevenZip({ bin: path.join(dir, "nao-existe"), tarBin }).listTar(archive, "frase", "x.tar")).rejects.toMatchObject({ code: "missing" });
    await expect(new SevenZip({ bin: fakeBin, tarBin: path.join(dir, "nao-existe") }).listTar(archive, "frase", "x.tar")).rejects.toMatchObject({ code: "missing" });
    process.env.FAKE_MODE = "slow";
    await expect(new SevenZip({ bin: fakeBin, tarBin, timeoutMs: 300 }).listTar(archive, "frase", "x.tar")).rejects.toMatchObject({ code: "timeout" });
  });

  it("cancelado (teste de restauração): mata o 7-Zip e o tar na hora; sinal já disparado nem começa", async () => {
    const archive = path.join(dir, "v.7z");
    await writeFile(archive, "7z|aberto");
    process.env.FAKE_MODE = "slow";
    const z = new SevenZip({ bin: fakeBin, tarBin });
    const ctl = new AbortController();
    const started = Date.now();
    const p = z.listTar(archive, null, "x.tar", ctl.signal);
    setTimeout(() => ctl.abort(), 200);
    await expect(p).rejects.toMatchObject({ code: "cancelled" });
    expect(Date.now() - started).toBeLessThan(4000);
    await expect(z.listTar(archive, null, "x.tar", ctl.signal)).rejects.toMatchObject({ code: "cancelled" });
  });
});

describe("SevenZip: cancelar o teste, a extração e a listagem", () => {
  it("o sinal mata o 7zz em andamento (teste, extração, listagem); já disparado, nem começa", async () => {
    const z = new SevenZip({ bin: fakeBin });
    const archive = path.join(dir, "c.7z");
    await writeFile(archive, "7z|aberto");
    process.env.FAKE_MODE = "slow";
    for (const run of [
      (s: AbortSignal) => z.test(archive, null, s),
      (s: AbortSignal) => z.extract(archive, path.join(dir, "out"), null, ["bancos"], s),
      (s: AbortSignal) => z.list(archive, null, s),
    ]) {
      const ctl = new AbortController();
      const started = Date.now();
      const p = run(ctl.signal);
      setTimeout(() => ctl.abort(), 200);
      await expect(p).rejects.toMatchObject({ code: "cancelled" });
      expect(Date.now() - started).toBeLessThan(4000);
      await expect(run(ctl.signal)).rejects.toMatchObject({ code: "cancelled" });
    }
    // sem cancelar, o sinal não atrapalha
    process.env.FAKE_MODE = "ok";
    await z.test(archive, null, new AbortController().signal);
  });
});

/**
 * Saídas REAIS do `7zz a -t7z -mx=5 -bsp1 -bso0 -y`, capturadas do 7-Zip 26.02 do pacote `7zip` do Debian 12
 * (versão 22.01+really26.02+dfsg-0+deb12u1, o mesmo pacote da imagem do painel), num container descartável
 * `node:22-bookworm-slim`, com a saída padrão num arquivo (sem terminal, como no painel):
 *  - 7zz-bsp1-criar.txt: 300 MB aleatórios + 50 MB de zeros + um arquivo pequeno, sem senha;
 *  - 7zz-bsp1-criar-cifrado.txt: o mesmo, com -p -mhe=on (senha pela entrada padrão);
 *  - 7zz-bsp1-arquivo-pequeno.txt: um arquivo de 2 bytes (o 7-Zip só chega a imprimir "0%").
 * Cada leitura é reescrita no lugar da anterior com backspaces (\b), sem quebra de linha. Com `-bd -bsp1`
 * a saída sai VAZIA (o -bd desliga o indicador): por isso o create com progresso não passa o -bd.
 */
const FIXTURES = path.join(path.dirname(new URL(import.meta.url).pathname), "fixtures");
const BSP1_REAL = path.join(FIXTURES, "7zz-bsp1-criar.txt");
const BSP1_CIPHER = path.join(FIXTURES, "7zz-bsp1-criar-cifrado.txt");
const BSP1_SMALL = path.join(FIXTURES, "7zz-bsp1-arquivo-pequeno.txt");

function percentsOf(text: string, chunk: number): number[] {
  const parser = new SevenZipProgressParser();
  const seen: number[] = [];
  for (let i = 0; i < text.length; i += chunk) {
    // cada pedaço pode trazer várias leituras: o parser devolve só a última; aqui, uma a uma
    for (const piece of text.slice(i, i + chunk).split(/(?<=[\b])/)) {
      const n = parser.push(piece);
      if (n !== null) seen.push(n);
    }
  }
  return seen;
}

describe("progresso do 7-Zip (-bsp1)", () => {
  it("parseSevenZipPercent: a porcentagem no começo do trecho; o resto é ignorado", () => {
    expect(parseSevenZipPercent("  0%")).toBe(0);
    expect(parseSevenZipPercent(" 45% 3 + in/a.bin")).toBe(45);
    expect(parseSevenZipPercent("100% 3 Header creation")).toBe(100);
    expect(parseSevenZipPercent("  0M Scan  /t/")).toBeNull();
    expect(parseSevenZipPercent("")).toBeNull();
    expect(parseSevenZipPercent("   ")).toBeNull();
    expect(parseSevenZipPercent("150% 3 + x")).toBeNull();
    expect(parseSevenZipPercent("1000%")).toBeNull();
    expect(parseSevenZipPercent("12%x")).toBeNull();
    expect(parseSevenZipPercent("abc% 1 + y")).toBeNull();
    expect(parseSevenZipPercent("%")).toBeNull();
    expect(parseSevenZipPercent("-5%")).toBeNull();
    expect(parseSevenZipPercent("ERROR: 50% of nothing")).toBeNull();
  });

  it("saída real (sem senha): de 0 a 100, nunca voltando, ignorando a varredura", async () => {
    const text = await readFile(BSP1_REAL, "latin1");
    const seen = percentsOf(text, text.length);
    expect(seen[0]).toBe(0);
    expect(seen.at(-1)).toBe(100);
    expect(seen.length).toBeGreaterThan(50);
    for (let i = 1; i < seen.length; i++) expect(seen[i]!).toBeGreaterThanOrEqual(seen[i - 1]!);
  });

  it("saída real em pedaços de qualquer tamanho (o trecho partido entre dois pedaços): o mesmo resultado", async () => {
    const text = await readFile(BSP1_REAL, "latin1");
    const whole = percentsOf(text, text.length);
    for (const size of [1, 2, 3, 7, 16, 37, 100, 1000]) expect(percentsOf(text, size), `pedaços de ${size}`).toEqual(whole);
  });

  it("saída real cifrada e a de um arquivo pequeno", async () => {
    const cipher = percentsOf(await readFile(BSP1_CIPHER, "latin1"), 64);
    expect(cipher[0]).toBe(0);
    expect(cipher.at(-1)).toBe(100);
    expect(percentsOf(await readFile(BSP1_SMALL, "latin1"), 5)).toEqual([0]);
  });

  it("lixo não derruba o parser: bytes aleatórios, linhas soltas, texto enorme sem separador", () => {
    const parser = new SevenZipProgressParser();
    const junk = Buffer.from(Array.from({ length: 5000 }, (_, i) => (i * 7919) % 256)).toString("latin1");
    expect(() => parser.push(junk)).not.toThrow();
    expect(parser.push("ERROR: algo\nWARNING: x\r\n")).toBeNull();
    expect(parser.push("x".repeat(100_000))).toBeNull();
    // o resto guardado é limitado: depois do lixo, uma leitura válida ainda é lida
    expect(parser.push("\b 42% 1 + a\b")).toBe(42);
    expect(parser.push("\r 43% 1 + a\n")).toBe(43);
  });

  it("create com progresso: -bsp1 sem -bd (que desligaria o indicador) e as porcentagens chegam a quem acompanha", async () => {
    const z = new SevenZip({ bin: fakeBin });
    process.env.FAKE_PROGRESS = BSP1_REAL;
    const seen: number[] = [];
    await z.create(path.join(dir, "b.7z"), [path.join(dir, "log.jsonl")], { onProgress: (p) => seen.push(p) });
    const [call] = await calls();
    expect(call!.args).toContain("-bsp1");
    expect(call!.args).not.toContain("-bd");
    expect(call!.args).not.toContain("-bsp0");
    expect(call!.args).toContain("-bso0");
    expect(seen.length).toBeGreaterThan(0);
    expect(seen.at(-1)).toBe(100);
    for (let i = 1; i < seen.length; i++) expect(seen[i]!).toBeGreaterThanOrEqual(seen[i - 1]!);
  });

  it("create sem quem acompanhe: como antes (-bd -bsp0)", async () => {
    const z = new SevenZip({ bin: fakeBin });
    await z.create(path.join(dir, "b.7z"), [dir], {});
    const [call] = await calls();
    expect(call!.args).toContain("-bd");
    expect(call!.args).toContain("-bsp0");
    expect(call!.args).not.toContain("-bsp1");
  });

  it("erro em quem acompanha não derruba a compactação", async () => {
    const z = new SevenZip({ bin: fakeBin });
    process.env.FAKE_PROGRESS = BSP1_REAL;
    let calls = 0;
    await expect(
      z.create(path.join(dir, "b.7z"), [dir], {
        onProgress: () => {
          calls++;
          throw new Error("medidor quebrado");
        },
      }),
    ).resolves.toBeUndefined();
    expect(calls).toBeGreaterThan(0);
  });

  it("com progresso, o aviso de arquivo não lido (saída de erro) continua virando falha, mesmo com muita saída de progresso", async () => {
    const z = new SevenZip({ bin: fakeBin });
    process.env.FAKE_PROGRESS = BSP1_REAL;
    process.env.FAKE_MODE = "progresswarn";
    const painel = path.join(dir, "painel");
    const err = await z.create(path.join(dir, "b.7z"), [painel], { onProgress: () => undefined }).catch((e: unknown) => e);
    expect((err as ArchiveError).code).toBe("incomplete");
    expect((err as ArchiveError).message).toContain("painel/sumiu.json (não encontrado)");
  });
});
