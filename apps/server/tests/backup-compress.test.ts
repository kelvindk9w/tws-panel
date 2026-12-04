/**
 * backup-compress.test.ts — o zstd que comprime os dumps dos bancos no fluxo do `docker exec` e os abre na restauração.
 *
 * Um zstd de mentira (tests/helpers/fake-zstd.ts) faz o papel do binário: a regra que importa é a do painel em volta
 * dele — o arquivo sai completo ou o erro aparece; ao abrir, uma falha no meio NUNCA vira um fim de fluxo normal (um
 * dump cortado chegaria ao cliente do banco como se estivesse inteiro); o caminho do servidor não vaza na mensagem.
 *
 * Com o zstd de verdade no PATH (o runner do CI tem), roda também a ida e volta real.
 */
import { execFileSync, spawn } from "node:child_process";
import { getPriority, setPriority } from "node:os";
import { mkdtemp, readFile, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import type { Readable } from "node:stream";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  COMPRESS_NICE,
  CompressError,
  RAW_RATIO_CEILING,
  RAW_RATIO_FALLBACK,
  ZSTD_LEVEL,
  compressToFile,
  decompressToFile,
  diskFailure,
  dumpCompressionOf,
  estimateRawBytes,
  openDump,
  withDump,
  lowerPriority,
  testDump,
} from "../src/services/backup-compress.js";
import { FAKE_ZSTD_HEADER, fakeZstdBytes, writeFakeZstd } from "./helpers/fake-zstd.js";
import { removeDir } from "./helpers/tmp.js";

let dir: string;

beforeEach(async () => {
  dir = await mkdtemp(path.join(tmpdir(), "tws-zstd-"));
});

afterEach(async () => {
  await removeDir(dir);
});

async function readAll(stream: Readable): Promise<Buffer> {
  const chunks: Buffer[] = [];
  for await (const c of stream) chunks.push(Buffer.isBuffer(c) ? c : Buffer.from(c as string));
  return Buffer.concat(chunks);
}

/** Lê o fluxo até o fim ou o erro; devolve o que chegou e como terminou. */
async function drain(stream: Readable): Promise<{ data: Buffer; error: unknown; ended: boolean }> {
  const chunks: Buffer[] = [];
  let ended = false;
  stream.on("end", () => (ended = true));
  try {
    for await (const c of stream) chunks.push(c as Buffer);
    return { data: Buffer.concat(chunks), error: null, ended };
  } catch (err) {
    return { data: Buffer.concat(chunks), error: err, ended };
  }
}

async function compress(bin: string, out: string, text: string, opts: { timeoutMs?: number; signal?: AbortSignal } = {}): Promise<void> {
  const c = compressToFile(out, { bin, ...opts });
  c.input.end(text);
  await c.done;
}

describe("dumpCompressionOf — a compressão declarada no manifesto", () => {
  it("ausente (backup antigo) = dump puro; zstd = zstd", () => {
    expect(dumpCompressionOf(undefined)).toBeNull();
    expect(dumpCompressionOf(null)).toBeNull();
    expect(dumpCompressionOf("zstd")).toBe("zstd");
  });

  it("valor desconhecido (painel mais novo ou manifesto mexido) é recusado, sem tentar abrir", () => {
    for (const v of ["xz", "ZSTD", "", 1, true, {}, ["zstd"]]) {
      expect(() => dumpCompressionOf(v)).toThrowError(CompressError);
      try {
        dumpCompressionOf(v);
      } catch (err) {
        expect((err as CompressError).code).toBe("unsupported");
        expect((err as Error).message).toMatch(/atualize o painel/);
      }
    }
  });
});

describe("estimateRawBytes — tamanho do dump aberto (o manifesto não é confiável)", () => {
  it("usa o tamanho declarado quando ele é coerente", () => {
    expect(estimateRawBytes(1000, 2700)).toBe(2700);
    expect(estimateRawBytes(1000, 1000)).toBe(1000);
  });

  it("nunca abaixo do próprio .zst nem acima do teto", () => {
    expect(estimateRawBytes(1000, 10)).toBe(1000);
    expect(estimateRawBytes(1000, 0)).toBe(1000);
    expect(estimateRawBytes(1000, Number.MAX_SAFE_INTEGER)).toBe(1000 * RAW_RATIO_CEILING);
    expect(estimateRawBytes(1000, 1000 * RAW_RATIO_CEILING + 1)).toBe(1000 * RAW_RATIO_CEILING);
    // valor enorme (manifesto que mente) é o teto, não a estimativa menor
    for (const v of [Number.MAX_SAFE_INTEGER + 2, 1e300, Number.POSITIVE_INFINITY]) expect(estimateRawBytes(1000, v)).toBe(1000 * RAW_RATIO_CEILING);
    expect(estimateRawBytes(1000, 2700.9)).toBe(2700);
  });

  it("sem valor válido: o .zst vezes o fator de segurança", () => {
    for (const v of [undefined, null, "2700", -1, Number.NEGATIVE_INFINITY, Number.NaN, {}, true]) {
      expect(estimateRawBytes(1000, v)).toBe(1000 * RAW_RATIO_FALLBACK);
    }
  });

  it("tamanho do .zst inválido ou zero vira zero", () => {
    expect(estimateRawBytes(0, 500)).toBe(0);
    expect(estimateRawBytes(-5, 500)).toBe(0);
    expect(estimateRawBytes(Number.NaN, undefined)).toBe(0);
    expect(estimateRawBytes(10.7, undefined)).toBe(10 * RAW_RATIO_FALLBACK);
  });
});

describe("diskFailure", () => {
  it("disco cheio tem mensagem própria; o resto diz o código, sem caminho", () => {
    expect(diskFailure(Object.assign(new Error("x"), { code: "ENOSPC" })).message).toMatch(/sem espaço/);
    const other = diskFailure(Object.assign(new Error("EACCES: /srv/segredo"), { code: "EACCES" }));
    expect(other.message).toContain("EACCES");
    expect(other.message).not.toContain("/srv");
    expect(diskFailure(new Error("estranho")).message).toContain("estranho");
  });
});

describe("compressToFile — o dump sai do docker exec já comprimido", () => {
  it("grava o arquivo comprimido (0600) com zstd nível 3 na saída padrão", async () => {
    const bin = await writeFakeZstd(dir);
    const out = path.join(dir, "app.sql.zst");
    await compress(bin, out, "CREATE TABLE t (id int);\n");
    expect((await readFile(out)).equals(fakeZstdBytes("CREATE TABLE t (id int);\n"))).toBe(true);
    expect((await stat(out)).mode & 0o777).toBe(0o600);
    expect((await readFile(`${bin}.log`, "utf8")).trim()).toBe(`-q -${ZSTD_LEVEL} -c`);
  });

  it("sem nada escrito: o arquivo comprimido de um dump vazio", async () => {
    const bin = await writeFakeZstd(dir);
    const out = path.join(dir, "vazio.zst");
    await compress(bin, out, "");
    expect(await readFile(out, "utf8")).toBe(FAKE_ZSTD_HEADER);
  });

  it("usa PAAS_ZSTD_BIN quando não recebe o binário", async () => {
    const bin = await writeFakeZstd(dir);
    const before = process.env.PAAS_ZSTD_BIN;
    process.env.PAAS_ZSTD_BIN = bin;
    try {
      const c = compressToFile(path.join(dir, "env.zst"));
      c.input.end("x");
      await c.done;
    } finally {
      if (before === undefined) delete process.env.PAAS_ZSTD_BIN;
      else process.env.PAAS_ZSTD_BIN = before;
    }
    expect(await readFile(path.join(dir, "env.zst"), "utf8")).toBe(`${FAKE_ZSTD_HEADER}x`);
  });

  it("sem PAAS_ZSTD_BIN: o zstd do PATH", async () => {
    await writeFakeZstd(dir);
    const before = { bin: process.env.PAAS_ZSTD_BIN, path: process.env.PATH };
    delete process.env.PAAS_ZSTD_BIN;
    process.env.PATH = dir;
    try {
      const c = compressToFile(path.join(dir, "path.zst"));
      c.input.end("y");
      await c.done;
    } finally {
      process.env.PATH = before.path;
      if (before.bin !== undefined) process.env.PAAS_ZSTD_BIN = before.bin;
    }
    expect(await readFile(path.join(dir, "path.zst"), "utf8")).toBe(`${FAKE_ZSTD_HEADER}y`);
  });

  it("zstd morto por um sinal de fora: falha dizendo o sinal", async () => {
    const bin = await writeFakeZstd(dir, "killed");
    const c = compressToFile(path.join(dir, "x.zst"), { bin });
    c.input.end("dados");
    await expect(c.done).rejects.toMatchObject({ code: "failed", message: "o zstd falhou (sinal SIGKILL)" });
  });

  it("erro na escrita para o zstd (EPIPE) não derruba o painel: a causa vem do encerramento dele", async () => {
    const bin = await writeFakeZstd(dir);
    const c = compressToFile(path.join(dir, "x.zst"), { bin });
    c.input.emit("error", Object.assign(new Error("write EPIPE"), { code: "EPIPE" }));
    c.input.end("ok");
    await c.done;
  });

  it("zstd ausente: diz para atualizar o painel", async () => {
    const c = compressToFile(path.join(dir, "x.zst"), { bin: path.join(dir, "nao-existe") });
    c.input.end("dados");
    await expect(c.done).rejects.toMatchObject({ code: "missing", message: expect.stringMatching(/zstd não está instalado.*atualize o painel/) });
  });

  it("zstd que não roda (sem permissão de execução) vira falha com o motivo", async () => {
    const bin = path.join(dir, "zstd-sem-x");
    await writeFile(bin, "#!/bin/sh\n", { mode: 0o644 });
    const c = compressToFile(path.join(dir, "x.zst"), { bin });
    c.input.end("dados");
    await expect(c.done).rejects.toMatchObject({ code: "failed", message: expect.stringMatching(/não foi possível rodar o zstd/) });
  });

  it("zstd que sai com erro no meio: falha com o código e a última linha dele", async () => {
    const bin = await writeFakeZstd(dir, "fail-compress");
    const c = compressToFile(path.join(dir, "x.zst"), { bin });
    c.input.write("a".repeat(1000));
    c.input.end("b".repeat(1000));
    await expect(c.done).rejects.toMatchObject({ code: "failed", message: expect.stringMatching(/o zstd falhou \(código 1\): zstd: error 70/) });
  });

  it("disco sem lugar para o arquivo: erro de gravação, sem caminho do servidor", async () => {
    const bin = await writeFakeZstd(dir);
    const c = compressToFile(path.join(dir, "nao", "existe.zst"), { bin });
    c.input.end("dados");
    const err = await c.done.catch((e: unknown) => e as CompressError);
    expect(err).toBeInstanceOf(CompressError);
    expect((err as CompressError).code).toBe("disk");
    expect((err as Error).message).toContain("ENOENT");
    expect((err as Error).message).not.toContain(dir);
  });

  it("passou do prazo: o zstd é morto e o erro diz isso", async () => {
    const bin = await writeFakeZstd(dir, "hang");
    const c = compressToFile(path.join(dir, "x.zst"), { bin, timeoutMs: 200 });
    await expect(c.done).rejects.toMatchObject({ code: "timeout" });
  });

  it("cancelado no meio (C2): o zstd é morto na hora", async () => {
    const bin = await writeFakeZstd(dir, "hang");
    const abort = new AbortController();
    const c = compressToFile(path.join(dir, "x.zst"), { bin, signal: abort.signal });
    setTimeout(() => abort.abort(), 100);
    await expect(c.done).rejects.toMatchObject({ code: "cancelled" });
  });

  it("já cancelado antes de começar: não espera o zstd", async () => {
    const bin = await writeFakeZstd(dir, "hang");
    const abort = new AbortController();
    abort.abort();
    const c = compressToFile(path.join(dir, "x.zst"), { bin, signal: abort.signal });
    await expect(c.done).rejects.toMatchObject({ code: "cancelled" });
  });

  it("prioridade baixa: o valor do nice é 10", () => {
    expect(COMPRESS_NICE).toBe(10);
  });

  /** Um processo que espera a entrada acabar e diz o próprio nice (o painel baixa a prioridade antes de escrever nela). */
  function niceChild() {
    return spawn(process.execPath, ["-e", "process.stdin.resume();process.stdin.on('end',()=>process.stdout.write(String(require('node:os').getPriority())))"], { stdio: ["pipe", "pipe", "ignore"] });
  }
  async function niceOf(child: ReturnType<typeof niceChild>): Promise<number> {
    child.stdin.end();
    return Number((await readAll(child.stdout)).toString());
  }

  it("lowerPriority: o processo passa para nice 10; quem já está mais baixo não sobe", async () => {
    const a = niceChild();
    lowerPriority(a);
    expect(await niceOf(a)).toBe(Math.max(getPriority(), COMPRESS_NICE));
    const b = niceChild();
    setPriority(b.pid!, 15);
    lowerPriority(b);
    expect(await niceOf(b)).toBe(Math.max(getPriority(), 15));
  });

  it("lowerPriority: processo que não iniciou ou já saiu não quebra nada", async () => {
    const missing = spawn(path.join(dir, "nao-existe"));
    missing.on("error", () => undefined);
    expect(() => lowerPriority(missing)).not.toThrow();
    const done = niceChild();
    await niceOf(done);
    await new Promise<void>((r) => (done.exitCode !== null ? r() : done.on("exit", () => r())));
    expect(() => lowerPriority(done)).not.toThrow();
  });
});

describe("openDump — o dump aberto para o cliente do banco", () => {
  it("backup antigo (sem compressão): o arquivo como está, sem chamar o zstd", async () => {
    const bin = await writeFakeZstd(dir);
    const file = path.join(dir, "app.sql");
    await writeFile(file, "SELECT 1;\n");
    expect((await readAll(openDump(file, null, { bin }))).toString()).toBe("SELECT 1;\n");
    expect((await readAll(openDump(file, undefined, { bin }))).toString()).toBe("SELECT 1;\n");
    await expect(stat(`${bin}.log`)).rejects.toThrow();
  });

  it("comprimido: os bytes originais, pelo zstd -d com o arquivo depois do --", async () => {
    const bin = await writeFakeZstd(dir);
    const file = path.join(dir, "app.sql.zst");
    await writeFile(file, fakeZstdBytes("linha 1\nlinha 2\n"));
    expect((await readAll(openDump(file, "zstd", { bin }))).toString()).toBe("linha 1\nlinha 2\n");
    expect((await readFile(`${bin}.log`, "utf8")).trim()).toBe(`-q -d -c -- ${file}`);
  });

  it("um .sql puro declarado como comprimido: erro, nunca bytes ao banco; o caminho do servidor não aparece", async () => {
    const bin = await writeFakeZstd(dir);
    const file = path.join(dir, "puro.sql");
    await writeFile(file, "SELECT 1;\n");
    const r = await drain(openDump(file, "zstd", { bin }));
    expect(r.error).toBeInstanceOf(CompressError);
    expect((r.error as Error).message).toBe("o zstd falhou (código 1): zstd: puro.sql: unsupported format");
    expect(r.data.length).toBe(0);
    expect(r.ended).toBe(false);
  });

  it("falha NO MEIO (.zst cortado): o que já saiu chega, mas o fluxo termina em erro, não em fim normal", async () => {
    const bin = await writeFakeZstd(dir, "fail-decompress-mid");
    const file = path.join(dir, "cortado.sql.zst");
    await writeFile(file, fakeZstdBytes("x".repeat(200_000)));
    const r = await drain(openDump(file, "zstd", { bin }));
    expect(r.data.length).toBe(100_000);
    expect(r.ended).toBe(false);
    expect((r.error as CompressError).code).toBe("failed");
    expect((r.error as Error).message).toContain("cortado.sql.zst : Read error (39) : premature end");
    expect((r.error as Error).message).not.toContain(dir);
  });

  it("zstd ausente: erro com a orientação de atualizar o painel", async () => {
    const file = path.join(dir, "app.sql.zst");
    await writeFile(file, fakeZstdBytes("x"));
    const r = await drain(openDump(file, "zstd", { bin: path.join(dir, "nao-existe") }));
    expect((r.error as CompressError).code).toBe("missing");
  });

  it("arquivo que não existe: erro do zstd, sem o caminho", async () => {
    const bin = await writeFakeZstd(dir);
    const r = await drain(openDump(path.join(dir, "sumiu.sql.zst"), "zstd", { bin }));
    expect((r.error as Error).message).toMatch(/can't stat sumiu\.sql\.zst/);
    expect((r.error as Error).message).not.toContain(dir);
  });

  it("quem para de ler destrói o fluxo e o zstd morre (nada fica pendurado)", async () => {
    const bin = await writeFakeZstd(dir, "hang");
    const file = path.join(dir, "app.sql.zst");
    await writeFile(file, fakeZstdBytes("x"));
    const s = openDump(file, "zstd", { bin });
    await new Promise((r) => setTimeout(r, 100));
    s.destroy();
    await new Promise<void>((r) => s.on("close", () => r()));
    expect(s.destroyed).toBe(true);
  });

  it("prazo e cancelamento valem também ao abrir", async () => {
    const bin = await writeFakeZstd(dir, "hang");
    const file = path.join(dir, "app.sql.zst");
    await writeFile(file, fakeZstdBytes("x"));
    expect(((await drain(openDump(file, "zstd", { bin, timeoutMs: 150 }))).error as CompressError).code).toBe("timeout");
    const abort = new AbortController();
    setTimeout(() => abort.abort(), 100);
    expect(((await drain(openDump(file, "zstd", { bin, signal: abort.signal }))).error as CompressError).code).toBe("cancelled");
  });
});

describe("withDump — o dump entregue a quem restaura e encerrado no fim", () => {
  it("dump puro: quem usa recebe o caminho do arquivo e o zstd nem é chamado", async () => {
    const bin = await writeFakeZstd(dir);
    const file = path.join(dir, "app.sql");
    expect(await withDump(file, null, async (input) => input, { bin })).toBe(file);
    await expect(stat(`${bin}.log`)).rejects.toThrow();
  });

  it("comprimido: quem usa lê os bytes originais; no fim o fluxo está encerrado", async () => {
    const bin = await writeFakeZstd(dir);
    const file = path.join(dir, "app.sql.zst");
    await writeFile(file, fakeZstdBytes("SELECT 1;\n"));
    let stream: Readable | null = null;
    const text = await withDump(file, "zstd", async (input) => {
      stream = input as Readable;
      return (await readAll(stream)).toString();
    }, { bin });
    expect(text).toBe("SELECT 1;\n");
    expect(stream!.destroyed).toBe(true);
  });

  it("quem usa desiste sem ler (o docker nem rodou): o zstd é encerrado e a falha dele não vira exceção solta", async () => {
    const bin = await writeFakeZstd(dir);
    let stream: Readable | null = null;
    // arquivo que não existe: o zstd falha logo, sem ninguém lendo o fluxo
    await expect(
      withDump(path.join(dir, "sumiu.sql.zst"), "zstd", async (input) => {
        stream = input as Readable;
        await new Promise((r) => setTimeout(r, 200));
        throw new Error("não foi possível rodar o docker");
      }, { bin }),
    ).rejects.toThrow("não foi possível rodar o docker");
    expect(stream!.destroyed).toBe(true);
  });

  it("zstd parado esperando quem leia: encerrado quando quem usa termina", async () => {
    const bin = await writeFakeZstd(dir, "hang");
    const file = path.join(dir, "app.sql.zst");
    await writeFile(file, fakeZstdBytes("x"));
    let stream: Readable | null = null;
    expect(await withDump(file, "zstd", async (input) => {
      stream = input as Readable;
      return "ok";
    }, { bin })).toBe("ok");
    await new Promise<void>((r) => (stream!.closed ? r() : stream!.on("close", () => r())));
    expect(stream!.destroyed).toBe(true);
  });
});

describe("testDump — confere o .zst inteiro antes de restaurar (zstd -t)", () => {
  it("íntegro: passa, com zstd -t e o arquivo depois do --, sem gravar nada", async () => {
    const bin = await writeFakeZstd(dir);
    const file = path.join(dir, "app.sql.zst");
    await writeFile(file, fakeZstdBytes("SELECT 1;\n"));
    await expect(testDump(file, { bin })).resolves.toBeUndefined();
    expect((await readFile(`${bin}.log`, "utf8")).trim()).toBe(`-q -t -- ${file}`);
  });

  it("estragado ou sumido: falha com a última linha do zstd, sem o caminho do servidor", async () => {
    const bin = await writeFakeZstd(dir);
    const file = path.join(dir, "estragado.sql.zst");
    await writeFile(file, "nao-e-zstd");
    const err = (await testDump(file, { bin }).catch((e: unknown) => e)) as CompressError;
    expect(err).toBeInstanceOf(CompressError);
    expect(err.message).toBe("o zstd falhou (código 1): zstd: estragado.sql.zst: unsupported format");
    const gone = (await testDump(path.join(dir, "sumiu.sql.zst"), { bin }).catch((e: unknown) => e)) as Error;
    expect(gone.message).toMatch(/can't stat sumiu\.sql\.zst/);
    expect(gone.message).not.toContain(dir);
  });

  it("zstd ausente, morto, fora do prazo ou cancelado", async () => {
    const file = path.join(dir, "app.sql.zst");
    await writeFile(file, fakeZstdBytes("x"));
    expect(((await testDump(file, { bin: path.join(dir, "nao-existe") }).catch((e: unknown) => e)) as CompressError).code).toBe("missing");
    const killed = await writeFakeZstd(dir, "killed", "zstd-morto");
    expect(((await testDump(file, { bin: killed }).catch((e: unknown) => e)) as Error).message).toMatch(/sinal SIGKILL/);
    const hang = await writeFakeZstd(dir, "hang", "zstd-parado");
    expect(((await testDump(file, { bin: hang, timeoutMs: 150 }).catch((e: unknown) => e)) as CompressError).code).toBe("timeout");
    const abort = new AbortController();
    setTimeout(() => abort.abort(), 100);
    expect(((await testDump(file, { bin: hang, signal: abort.signal }).catch((e: unknown) => e)) as CompressError).code).toBe("cancelled");
  });

  it("usa PAAS_ZSTD_BIN quando não recebe o binário", async () => {
    const file = path.join(dir, "app.sql.zst");
    await writeFile(file, fakeZstdBytes("x"));
    await expect(testDump(file)).resolves.toBeUndefined();
  });
});

describe("decompressToFile — o dump aberto em disco (Restaurar de um arquivo)", () => {
  it("grava o dump aberto (0600) e devolve quantos bytes ele tem", async () => {
    const bin = await writeFakeZstd(dir);
    const src = path.join(dir, "app.sql.zst");
    await writeFile(src, fakeZstdBytes("CREATE TABLE a (id int);\n"));
    const dest = path.join(dir, "app.sql");
    const totals: number[] = [];
    expect(await decompressToFile(src, dest, { bin, onBytes: (n) => void totals.push(n) })).toBe(25);
    expect(await readFile(dest, "utf8")).toBe("CREATE TABLE a (id int);\n");
    expect((await stat(dest)).mode & 0o777).toBe(0o600);
    expect(totals.at(-1)).toBe(25);
  });

  it("no limite exato passa; um byte além para com too_large", async () => {
    const bin = await writeFakeZstd(dir);
    const src = path.join(dir, "app.sql.zst");
    await writeFile(src, fakeZstdBytes("0123456789"));
    expect(await decompressToFile(src, path.join(dir, "ok.sql"), { bin, maxBytes: 10 })).toBe(10);
    await expect(decompressToFile(src, path.join(dir, "grande.sql"), { bin, maxBytes: 9 })).rejects.toMatchObject({ code: "too_large" });
  });

  it("quem acompanha os bytes pode parar a abertura (disco quase cheio)", async () => {
    const bin = await writeFakeZstd(dir);
    const src = path.join(dir, "app.sql.zst");
    await writeFile(src, fakeZstdBytes("dados"));
    await expect(
      decompressToFile(src, path.join(dir, "x.sql"), {
        bin,
        onBytes: () => {
          throw new Error("pouco espaço livre");
        },
      }),
    ).rejects.toThrow("pouco espaço livre");
    await expect(
      decompressToFile(src, path.join(dir, "y.sql"), {
        bin,
        onBytes: () => Promise.reject("texto solto"),
      }),
    ).rejects.toThrow("texto solto");
  });

  it("falha do zstd no meio e destino impossível viram erro", async () => {
    const mid = await writeFakeZstd(dir, "fail-decompress-mid", "zstd-meio");
    const src = path.join(dir, "app.sql.zst");
    await writeFile(src, fakeZstdBytes("x".repeat(10_000)));
    await expect(decompressToFile(src, path.join(dir, "x.sql"), { bin: mid })).rejects.toMatchObject({ code: "failed" });
    const bin = await writeFakeZstd(dir);
    await expect(decompressToFile(src, path.join(dir, "nao", "existe.sql"), { bin })).rejects.toMatchObject({ code: "disk" });
  });
});

function realZstd(): string | null {
  try {
    execFileSync("zstd", ["--version"], { stdio: "ignore" });
    return "zstd";
  } catch {
    return null;
  }
}

describe.skipIf(realZstd() === null)("zstd de verdade (ida e volta)", () => {
  it("comprime, abre igual, e um .zst cortado falha em vez de terminar", async () => {
    const text = Array.from({ length: 50_000 }, (_, i) => `INSERT INTO t VALUES (${i}, 'linha ${i}');`).join("\n") + "\n";
    const out = path.join(dir, "real.sql.zst");
    await compress("zstd", out, text);
    const size = (await stat(out)).size;
    expect(size).toBeLessThan(Buffer.byteLength(text));
    expect((await readAll(openDump(out, "zstd", { bin: "zstd" }))).toString()).toBe(text);
    const cut = path.join(dir, "cortado.sql.zst");
    await writeFile(cut, (await readFile(out)).subarray(0, Math.floor(size / 2)));
    const r = await drain(openDump(cut, "zstd", { bin: "zstd" }));
    expect(r.error).toBeInstanceOf(CompressError);
    expect(r.ended).toBe(false);
  });
});
