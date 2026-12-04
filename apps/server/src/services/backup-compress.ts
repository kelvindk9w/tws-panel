/**
 * backup-compress.ts — comprime e abre os dumps dos bancos com o zstd.
 *
 * Por que aqui e não no 7-Zip: o LZMA2 do `-mx=5` passava de 0,5 MB/s num dump grande (7 GB levariam ~4 h, o prazo do
 * 7-Zip, e a cópia externa cifrada compacta tudo de novo). O zstd nível 3 comprime o SQL a ~100 MB/s com um núcleo,
 * mais rápido que o próprio pg_dump; então o dump sai do `docker exec` já comprimido (bancos/*.sql.zst,
 * *.archive.zst) e o 7-Zip só o guarda, sem comprimir de novo (ver backup-archive.ts).
 *
 *  - binário: o `zstd` da imagem do painel (pacote do Debian; ver Dockerfile), ou PAAS_ZSTD_BIN (os testes usam um
 *    zstd de mentira);
 *  - prioridade baixa (nice 10): a compressão cede a CPU aos projetos que estão rodando;
 *  - o zstd grava a soma de conferência no fim de cada arquivo (padrão da ferramenta): um .zst cortado ou estragado
 *    falha ao abrir, nunca vira um dump "menor";
 *  - ao abrir, o fim do fluxo só chega a quem lê DEPOIS de o zstd sair com 0: uma falha no meio vira erro, nunca um
 *    dump cortado que o cliente do banco aplicaria pela metade.
 *
 * Backups antigos (dumps .sql puros, manifesto sem `compression`) continuam abrindo: `openDump` sem compressão é só a
 * leitura do arquivo.
 *
 * Preparado para o cancelamento: as funções aceitam um AbortSignal que mata o zstd na hora.
 */
import { spawn, type ChildProcess } from "node:child_process";
import { createReadStream, createWriteStream } from "node:fs";
import { getPriority, setPriority } from "node:os";
import { Transform, type Readable, type Writable } from "node:stream";
import { pipeline } from "node:stream/promises";

/** Compressão de um dump no manifesto do backup. Ausente = dump puro (backup de antes desta versão). */
export type DumpCompression = "zstd";

/** A compressão dos dumps novos. */
export const DUMP_COMPRESSION: DumpCompression = "zstd";

/** Extensão acrescentada ao nome do dump comprimido (app.sql → app.sql.zst). */
export const ZSTD_EXT = ".zst";

/** Nível do zstd: o 3 (padrão da ferramenta) comprimiu o SQL a ~120 MB/s num núcleo, quase como o 7-Zip -mx=1. */
export const ZSTD_LEVEL = 3;

/** nice dos processos de compressão e do 7-Zip (0 = normal, 19 = o mais baixo). */
export const COMPRESS_NICE = 10;

/** Sem o tamanho original no manifesto: o dump aberto é estimado em até este múltiplo do .zst (SQL comprime ~3x). */
export const RAW_RATIO_FALLBACK = 10;

/** Teto da estimativa: o tamanho original declarado no manifesto nunca passa deste múltiplo do .zst. */
export const RAW_RATIO_CEILING = 1000;

export type CompressErrorCode = "missing" | "failed" | "timeout" | "cancelled" | "too_large" | "unsupported" | "disk";

export class CompressError extends Error {
  constructor(
    message: string,
    readonly code: CompressErrorCode,
  ) {
    super(message);
    this.name = "CompressError";
  }
}

export interface ZstdOptions {
  /** Caminho do zstd (padrão: PAAS_ZSTD_BIN ou "zstd"). */
  bin?: string;
  /** Prazo do processo; sem ele, não há prazo próprio (quem chama já tem o seu). */
  timeoutMs?: number;
  /** Interrompe na hora (mata o zstd). */
  signal?: AbortSignal;
}

function binOf(opts: ZstdOptions): string {
  return opts.bin ?? process.env.PAAS_ZSTD_BIN ?? "zstd";
}

/**
 * A compressão que o manifesto declara para um item. Ausente = dump puro (backup antigo). Um valor desconhecido (um
 * painel mais novo, ou um manifesto mexido) é recusado: mandar bytes comprimidos ao cliente do banco nunca é tentado.
 */
export function dumpCompressionOf(value: unknown): DumpCompression | null {
  if (value === undefined || value === null) return null;
  if (value === "zstd") return "zstd";
  throw new CompressError(
    "este backup usa uma compressão dos dumps que esta versão do painel não conhece: atualize o painel e tente de novo",
    "unsupported",
  );
}

/**
 * Tamanho estimado de um dump depois de aberto, para conferir o espaço ANTES. `declared` vem do manifesto, que está
 * dentro do arquivo e pode ter vindo de fora (envio, outro servidor): é só uma estimativa, nunca um limite de
 * segurança. Um número não negativo vale, preso entre o tamanho do .zst e RAW_RATIO_CEILING vezes ele (um valor enorme
 * vira o teto, nunca a estimativa menor); sem número, o .zst vezes RAW_RATIO_FALLBACK.
 */
export function estimateRawBytes(compressedBytes: number, declared: unknown): number {
  const size = Number.isFinite(compressedBytes) && compressedBytes > 0 ? Math.floor(compressedBytes) : 0;
  if (typeof declared !== "number" || Number.isNaN(declared) || declared < 0) return size * RAW_RATIO_FALLBACK;
  return Math.min(Math.max(Math.floor(declared), size), size * RAW_RATIO_CEILING);
}

/** Mensagem para erro ao gravar (sem caminho do servidor). */
export function diskFailure(err: NodeJS.ErrnoException): CompressError {
  if (err.code === "ENOSPC") return new CompressError("o disco do servidor ficou sem espaço ao gravar o backup — libere espaço e faça de novo", "disk");
  return new CompressError(`não foi possível gravar o arquivo do dump (${err.code ?? err.message})`, "disk");
}

function spawnFailure(err: NodeJS.ErrnoException): CompressError {
  return err.code === "ENOENT"
    ? new CompressError("o zstd não está instalado no container do painel: atualize o painel (a imagem nova já traz o zstd)", "missing")
    : new CompressError(`não foi possível rodar o zstd (${err.message})`, "failed");
}

/** Código de saída diferente de 0: a última linha do zstd, sem o caminho do arquivo no servidor. */
function exitFailure(code: number | null, signal: NodeJS.Signals | null, stderr: string): CompressError {
  // só o nome do arquivo: o zstd pode citar o caminho inteiro (ou um pedaço dele) no servidor
  const line = stderr.trim().split(/[\r\n]+/).pop()!.trim().replace(/\S*\/([^\s/]+)/g, "$1").slice(0, 200);
  const how = code !== null ? `código ${code}` : `sinal ${signal}`;
  return new CompressError(`o zstd falhou (${how})${line ? `: ${line}` : ""}`, "failed");
}

/**
 * Põe um processo do backup (zstd, 7zz, tar) na prioridade baixa (nice COMPRESS_NICE), para ele ceder a CPU aos
 * projetos. Só baixa: se o painel já roda mais baixo, o filho fica como herdou. Sem permissão ou com o processo já
 * encerrado, segue como está.
 */
export function lowerPriority(child: ChildProcess): void {
  if (child.pid === undefined) return;
  try {
    if (getPriority(child.pid) < COMPRESS_NICE) setPriority(child.pid, COMPRESS_NICE);
  } catch {
    /* sem permissão para mudar a prioridade, ou o processo já saiu: segue como está */
  }
}

/** Erro de um dos canais do zstd (EPIPE com ele já morto): a causa vem do encerramento dele. */
const ignore = (): void => undefined;

/** Prazo e cancelamento de um processo: `stop` mata o zstd com o motivo; `clear` desliga os dois no fim. */
function guard(opts: ZstdOptions, stop: (why: CompressError) => void): () => void {
  const timer =
    opts.timeoutMs !== undefined
      ? setTimeout(() => stop(new CompressError("o zstd passou do prazo e foi interrompido", "timeout")), opts.timeoutMs)
      : null;
  const onAbort = () => stop(new CompressError("interrompido", "cancelled"));
  opts.signal?.addEventListener("abort", onAbort, { once: true });
  // já cancelado: interrompe logo depois (quem chama ainda está montando o processo)
  if (opts.signal?.aborted) queueMicrotask(onAbort);
  return () => {
    if (timer) clearTimeout(timer);
    opts.signal?.removeEventListener("abort", onAbort);
  };
}

/** Um compressor: o que for escrito em `input` sai comprimido em `outFile`; `done` termina quando o arquivo está completo. */
export interface Compressor {
  input: Writable;
  /** Resolve com o zstd encerrado com 0 e o arquivo fechado; rejeita com CompressError. */
  done: Promise<void>;
}

/** Comprime (zstd nível 3, prioridade baixa) o que for escrito em `input` para `outFile` (criado com permissão 0600). */
export function compressToFile(outFile: string, opts: ZstdOptions = {}): Compressor {
  const child = spawn(binOf(opts), ["-q", `-${ZSTD_LEVEL}`, "-c"], { stdio: ["pipe", "pipe", "pipe"] });
  lowerPriority(child);
  // zstd morto (ausente, falhou): a escrita dá EPIPE; a causa vem do encerramento dele, abaixo.
  child.stdin.on("error", ignore);
  let stderr = "";
  child.stderr.on("data", (c: Buffer) => {
    stderr = (stderr + c.toString("utf8")).slice(-2000);
  });
  let failure: CompressError | null = null;
  const stop = (why: CompressError): void => {
    failure ??= why;
    child.kill("SIGKILL"); // já encerrado: não faz nada
  };
  const out = createWriteStream(outFile, { mode: 0o600 });
  const outClosed = new Promise<void>((r) => out.on("close", () => r()));
  out.on("error", (err: NodeJS.ErrnoException) => {
    child.stdout.unpipe(out);
    child.stdout.resume();
    stop(diskFailure(err));
  });
  child.stdout.pipe(out);
  const clear = guard(opts, stop);
  const done = new Promise<void>((resolve, reject) => {
    let settled = false;
    const settle = (code: number | null, signal: NodeJS.Signals | null): void => {
      if (settled) return;
      settled = true;
      clear();
      void outClosed.then(() => {
        if (!failure && code !== 0) failure = exitFailure(code, signal, stderr);
        if (failure) reject(failure);
        else resolve();
      });
    };
    child.on("error", (err: NodeJS.ErrnoException) => {
      failure ??= spawnFailure(err);
      child.stdout.unpipe(out);
      out.end();
      settle(null, null);
    });
    child.on("close", (code, signal) => settle(code, signal));
  });
  return { input: child.stdin, done };
}

/**
 * O dump aberto para leitura: o arquivo como está (`compression` null, backup antigo) ou descomprimido pelo zstd.
 * Descomprimido, o fim do fluxo só chega depois de o zstd sair com 0; qualquer falha vira erro do fluxo
 * (CompressError). Destruir o fluxo antes do fim mata o zstd.
 */
export function openDump(file: string, compression: DumpCompression | null | undefined, opts: ZstdOptions = {}): Readable {
  if (!compression) return createReadStream(file);
  const child = spawn(binOf(opts), ["-q", "-d", "-c", "--", file], { stdio: ["ignore", "pipe", "pipe"] });
  lowerPriority(child);
  let stderr = "";
  child.stderr.on("data", (c: Buffer) => {
    stderr = (stderr + c.toString("utf8")).slice(-2000);
  });
  let failure: CompressError | null = null;
  const exited = new Promise<void>((resolve) => {
    child.on("error", (err: NodeJS.ErrnoException) => {
      failure ??= spawnFailure(err);
      resolve();
      gate.destroy(failure);
    });
    child.on("close", (code, signal) => {
      if (!failure && code !== 0) failure = exitFailure(code, signal, stderr);
      resolve();
    });
  });
  const gate = new Transform({
    transform(chunk: Buffer, _enc, cb) {
      cb(null, chunk);
    },
    // o fim só passa com o zstd encerrado com 0
    flush(cb) {
      void exited.then(() => cb(failure ?? undefined));
    },
    destroy(err, cb) {
      clear();
      child.kill("SIGKILL"); // já encerrado: não faz nada
      cb(err);
    },
  });
  const clear = guard(opts, (why) => {
    failure ??= why;
    gate.destroy(why);
  });
  child.stdout.on("error", ignore);
  child.stdout.pipe(gate);
  void exited.then(clear);
  return gate;
}

/**
 * Entrega o dump a `use` (o caminho do arquivo, num dump puro; o fluxo aberto pelo zstd, num .zst) e, quando `use`
 * termina (deu certo ou não), encerra o fluxo. Assim o zstd nunca fica parado esperando quem leia (quem consome pode
 * desistir antes do fim, ou nem começar) e uma falha dele sem ninguém ouvindo não vira exceção solta que derruba o
 * painel: quem consome recebe o erro pelo próprio ouvinte, como o DockerCli faz.
 */
export async function withDump<T>(file: string, compression: DumpCompression | null | undefined, use: (input: string | Readable) => Promise<T>, opts: ZstdOptions = {}): Promise<T> {
  if (!compression) return use(file);
  const input = openDump(file, compression, opts);
  input.on("error", ignore);
  try {
    return await use(input);
  } finally {
    input.destroy();
  }
}

/**
 * Confere um .zst inteiro sem gravar nada (`zstd -t`: lê tudo e confere a soma do fim). Lança CompressError se ele
 * está estragado ou cortado. A restauração do projeto confere os dumps ANTES de parar o app: um .zst ruim é recusado
 * sem mexer em nada, em vez de depender da volta pela cópia de segurança.
 */
export function testDump(file: string, opts: ZstdOptions = {}): Promise<void> {
  return new Promise((resolve, reject) => {
    const child = spawn(binOf(opts), ["-q", "-t", "--", file], { stdio: ["ignore", "ignore", "pipe"] });
    lowerPriority(child);
    let stderr = "";
    child.stderr.on("data", (c: Buffer) => {
      stderr = (stderr + c.toString("utf8")).slice(-2000);
    });
    let failure: CompressError | null = null;
    const clear = guard(opts, (why) => {
      failure ??= why;
      child.kill("SIGKILL");
    });
    // o zstd que nem iniciou (ausente) só avisa pelo "error"; o que rodou termina pelo "close"
    child.on("error", (err: NodeJS.ErrnoException) => {
      clear();
      reject(failure ?? spawnFailure(err));
    });
    child.on("close", (code, signal) => {
      clear();
      if (!failure && code !== 0) failure = exitFailure(code, signal, stderr);
      if (failure) reject(failure);
      else resolve();
    });
  });
}

/**
 * Abre um dump comprimido em `dest` (permissão 0600) e devolve quantos bytes ele tem. `maxBytes`: passou disso,
 * para e lança "too_large" (o tamanho declarado no manifesto não é confiável: o limite vale pelo que sai de fato).
 * `onBytes`: chamado com o total a cada pedaço; se lançar, a abertura para com esse erro (ex.: disco quase cheio).
 */
export async function decompressToFile(
  src: string,
  dest: string,
  opts: ZstdOptions & { maxBytes?: number; onBytes?: (total: number) => void | Promise<void> } = {},
): Promise<number> {
  let total = 0;
  const counter = new Transform({
    transform(chunk: Buffer, _enc, cb) {
      total += chunk.length;
      if (opts.maxBytes !== undefined && total > opts.maxBytes) {
        cb(new CompressError("o dump aberto passou do espaço disponível", "too_large"));
        return;
      }
      Promise.resolve()
        .then(() => opts.onBytes?.(total))
        .then(
          () => cb(null, chunk),
          (err: unknown) => cb(err instanceof Error ? err : new Error(String(err))),
        );
    },
  });
  try {
    await pipeline(openDump(src, DUMP_COMPRESSION, opts), counter, createWriteStream(dest, { mode: 0o600 }));
  } catch (err) {
    if (err instanceof CompressError) throw err;
    const code = (err as NodeJS.ErrnoException).code;
    if (typeof code === "string" && code.startsWith("E")) throw diskFailure(err as NodeJS.ErrnoException);
    throw err;
  }
  return total;
}
