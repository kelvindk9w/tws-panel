/**
 * backup-archive.ts — monta, confere e abre os arquivos .7z dos backups.
 *
 * Usa o 7-Zip instalado na imagem do painel (pacote `7zip` do Debian, binário
 * `7zz`; ver Dockerfile). O .7z abre no 7-Zip (Windows) e no Keka (Mac) sem
 * o painel.
 *
 * Compressão: LZMA2 nível 1 no que chega cru (volumes, pastas, código,
 * manifesto) e só guardado (Copy) nos dumps que já vêm comprimidos pelo zstd
 * (backup-compress.ts). O `-mx=5` de antes passava de 0,5 MB/s num dump grande.
 *
 * Senha: vai pela ENTRADA PADRÃO do 7zz (ele pergunta "Enter password:" e lê
 * a linha), nunca pela linha de comando — os argumentos de qualquer processo
 * aparecem no `ps` de quem estiver no servidor. Com senha, os nomes dos
 * arquivos também são cifrados (-mhe=on). Sem senha, para nunca ficar
 * esperando uma senha que não vem, o teste e a extração passam `-p` vazio.
 */
import { spawn } from "node:child_process";
import path from "node:path";
import { lowerPriority } from "./backup-compress.js";

export class ArchiveError extends Error {
  constructor(
    message: string,
    readonly code: "missing" | "wrong_password" | "failed" | "timeout" | "incomplete" | "cancelled",
  ) {
    super(message);
    this.name = "ArchiveError";
  }
}

export interface SevenZipOptions {
  /** Caminho do 7zz (padrão: PAAS_7Z_BIN ou "7zz"). */
  bin?: string;
  /** Caminho do tar (padrão: "tar"); só a listagem de um .tar de dentro do .7z usa. */
  tarBin?: string;
  /** Prazo de cada operação (padrão 4 h). */
  timeoutMs?: number;
}

const WRONG_PASSWORD_RE = /Wrong password|Cannot open encrypted archive|Break signaled|Can not open encrypted archive/i;

/** Linha de aviso do resumo do 7-Zip: "<caminho> : errno=2 : No such file or directory". */
const WARNING_LINE_RE = /^(.+?) : errno=(\d+) : (.+)$/;

function warningReason(errno: number, text: string): string {
  if (errno === 2) return "não encontrado";
  if (errno === 13) return "sem permissão de leitura";
  return text.trim();
}

/**
 * Arquivos que o 7-Zip avisou não ter lido, com o caminho a partir da
 * entrada (/tmp/x/painel/users.json → painel/users.json): o motivo do backup
 * recusado diz o que faltou sem expor a pasta temporária.
 */
export function parseArchiveWarnings(output: string, inputs: string[]): string[] {
  const seen = new Set<string>();
  for (const line of output.split("\n")) {
    const m = WARNING_LINE_RE.exec(line.trim());
    if (!m) continue;
    const file = m[1]!;
    const input = inputs.find((i) => file === i || file.startsWith(i + "/"));
    const shown = input ? path.join(path.basename(input), path.relative(input, file)) : path.basename(file);
    seen.add(`${shown} (${warningReason(Number(m[2]), m[3]!)})`);
  }
  return [...seen];
}

/** Um arquivo (não pasta) dentro do .7z, com o tamanho que ele terá depois de extraído. */
export interface ArchiveEntry {
  path: string;
  size: number;
}

/** Saída de `7zz l -slt`: blocos "Chave = valor" separados por linha em branco. Pastas e blocos sem tamanho ficam de fora. */
export function parseArchiveListing(output: string): ArchiveEntry[] {
  const entries: ArchiveEntry[] = [];
  for (const block of output.split(/\r?\n\r?\n/)) {
    const fields = new Map<string, string>();
    for (const line of block.split(/\r?\n/)) {
      const at = line.indexOf(" = ");
      if (at > 0) fields.set(line.slice(0, at).trim(), line.slice(at + 3));
    }
    const file = fields.get("Path");
    const size = Number(fields.get("Size"));
    if (file !== undefined && fields.get("Folder") !== "+" && Number.isFinite(size) && fields.has("Size")) entries.push({ path: file, size });
  }
  return entries;
}

/**
 * Progresso do 7-Zip com `-bsp1` (progresso na saída padrão; documentação
 * oficial do switch -bs: https://7-zip.opensource.jp/chm/cmdline/switches/bs.htm,
 * `-bs{o|e|p}{0|1|2}`, "p" = informação de progresso, 1 = stdout). O `-bd`
 * DESLIGA o indicador: com `-bd -bsp1` a saída sai vazia (conferido no 7zz).
 *
 * Formato, conferido na saída real do 7zz 26.02 (pacote 7zip do Debian 12,
 * o mesmo da imagem do painel) e no código do 7-Zip (CPP/7zip/UI/Console/
 * PercentPrinter.cpp): cada leitura é reescrita no lugar da anterior, apagada
 * com backspaces (\b), sem quebra de linha. O texto de cada leitura é a
 * porcentagem alinhada em 4 colunas, o número de arquivos já processados, o
 * comando ("+" ao adicionar) e o arquivo: "  0M Scan  /t/", " 45% 3 + in/a.bin",
 * "100% 3 Header creation". A porcentagem é Concluído × 100 / Total, em bytes
 * de entrada; os bytes em si não são impressos.
 *
 * Tolerante: o que não é "<número>%" no começo do trecho é ignorado
 * (varredura, nome de arquivo, lixo), e um número acima de 100 também.
 */
export function parseSevenZipPercent(segment: string): number | null {
  const m = /^\s*(\d{1,3})%(?:\s|$)/.exec(segment);
  if (!m) return null;
  const n = Number(m[1]);
  return n <= 100 ? n : null;
}

/** Lê o progresso do 7-Zip em pedaços (um trecho pode chegar partido entre dois pedaços da saída). */
export class SevenZipProgressParser {
  private rest = "";

  /** Devolve a última porcentagem completa vista neste pedaço, ou null. */
  push(text: string): number | null {
    const parts = (this.rest + text).split(/[\b\r\n]+/);
    // O último trecho pode estar pela metade: espera o resto (limitado, para lixo sem separador não crescer).
    this.rest = (parts.pop() ?? "").slice(-256);
    let last: number | null = null;
    for (const part of parts) {
      const n = parseSevenZipPercent(part);
      if (n !== null) last = n;
    }
    return last;
  }
}

/** Etapa da criação do .7z: "packed" (LZMA2 nível 1) ou "stored" (os .zst, só guardados). */
export type ArchivePart = "packed" | "stored";

/** As chamadas do 7-Zip para criar um .7z com arquivos já comprimidos (`stored`) só guardados. */
export interface StoredPlan {
  /** Entradas da etapa comprimida (as de `inputs`, menos as que são elas mesmas um arquivo guardado). */
  packed: string[];
  /** Caminhos (dentro do .7z) que a etapa comprimida pula: entram na etapa dos guardados. */
  exclude: string[];
  /** Os guardados, agrupados pela pasta de onde o 7-Zip os lê, com o caminho que terão dentro do .7z. */
  groups: Array<{ cwd: string; files: string[] }>;
}

/**
 * Onde cada arquivo de `stored` entra: dentro de uma pasta de `inputs`, com o caminho que teria se viesse com ela
 * (/s/conteudo/bancos/db/app.sql.zst, com a entrada /s/conteudo/bancos → bancos/db/app.sql.zst, lido de /s/conteudo);
 * igual a uma entrada, ou fora de todas, pelo nome. Um nome com curinga do 7-Zip (* ou ?) é recusado: viraria um
 * padrão e pularia outros arquivos.
 */
export function storedPlan(inputs: string[], stored: string[]): StoredPlan {
  const packed = inputs.filter((i) => !stored.includes(i));
  const exclude: string[] = [];
  const groups = new Map<string, string[]>();
  for (const file of stored) {
    const parent = inputs.find((i) => i !== file && file.startsWith(i + "/"));
    const rel = parent ? path.posix.join(path.basename(parent), path.relative(parent, file).split(path.sep).join("/")) : path.basename(file);
    if (/[*?]/.test(rel)) throw new ArchiveError(`Nome de arquivo inválido para o 7-Zip: ${path.basename(file)}.`, "failed");
    if (parent) exclude.push(rel);
    const cwd = parent ? path.dirname(parent) : path.dirname(file);
    groups.set(cwd, [...(groups.get(cwd) ?? []), rel]);
  }
  return { packed, exclude, groups: [...groups].map(([cwd, files]) => ({ cwd, files })) };
}

/** Quanto da listagem do 7-Zip se guarda (um .7z com milhões de nomes não deve encher a memória). */
const LISTING_MAX_CHARS = 64 * 1024 * 1024;

export class SevenZip {
  private readonly bin: string;
  private readonly tarBin: string;
  private readonly timeoutMs: number;

  constructor(opts: SevenZipOptions = {}) {
    this.bin = opts.bin ?? process.env.PAAS_7Z_BIN ?? "7zz";
    this.tarBin = opts.tarBin ?? "tar";
    this.timeoutMs = opts.timeoutMs ?? 4 * 60 * 60_000;
  }

  /**
   * `inputs`: só na criação. O código 1 do 7-Zip ("aviso") quer dizer que
   * algum arquivo não foi lido ou sumiu — o .7z sai sem ele e o teste do
   * arquivo não percebe. Ao criar, isso é falha (código "incomplete"); um
   * backup sem parte dos arquivos nunca conta como completo nem apaga
   * cópias antigas pela retenção.
   */
  private run(
    args: string[],
    stdin: string,
    cwd?: string,
    inputs?: string[],
    onStdout?: (text: string) => void,
    signal?: AbortSignal,
    stdoutIsProgress = false,
  ): Promise<void> {
    return new Promise((resolve, reject) => {
      if (signal?.aborted) return reject(new ArchiveError("Interrompido.", "cancelled"));
      const child = spawn(this.bin, args, { cwd, stdio: ["pipe", "pipe", "pipe"] });
      // prioridade baixa (nice 10), como o zstd: compactar, testar e extrair cedem a CPU aos projetos
      lowerPriority(child);
      // cancelado (o teste de restauração): mata o 7-Zip na hora, para a fila andar
      let aborted = false;
      const onAbort = () => {
        aborted = true;
        child.kill("SIGKILL");
      };
      signal?.addEventListener("abort", onAbort, { once: true });
      let output = "";
      const keep = (chunk: Buffer) => {
        output = (output + chunk.toString("utf8")).slice(-4000);
      };
      if (onStdout) child.stdout.on("data", (chunk: Buffer) => onStdout(chunk.toString("utf8")));
      // Com o progresso na saída padrão (e -bso0), ela só tem as porcentagens: fica fora do texto que
      // guarda avisos e erros (que vêm pela saída de erro), para não empurrá-los para fora do limite.
      if (!stdoutIsProgress) child.stdout.on("data", keep);
      child.stderr.on("data", keep);
      let timedOut = false;
      const timer = setTimeout(() => {
        timedOut = true;
        child.kill("SIGKILL");
      }, this.timeoutMs);
      child.on("error", (err: NodeJS.ErrnoException) => {
        clearTimeout(timer);
        reject(
          err.code === "ENOENT"
            ? new ArchiveError("O 7-Zip não está instalado no container do painel. Atualize o painel (a imagem nova já traz o 7-Zip).", "missing")
            : new ArchiveError(`Não foi possível rodar o 7-Zip (${err.message}).`, "failed"),
        );
      });
      child.on("close", (code) => {
        clearTimeout(timer);
        signal?.removeEventListener("abort", onAbort);
        if (aborted) return reject(new ArchiveError("Interrompido.", "cancelled"));
        if (timedOut) return reject(new ArchiveError("O 7-Zip passou do prazo e foi interrompido.", "timeout"));
        if (code === 1 && inputs) {
          const files = parseArchiveWarnings(output, inputs);
          const list = files.length > 0 ? `: ${files.slice(0, 5).join(", ")}${files.length > 5 ? ` e mais ${files.length - 5}` : ""}` : "";
          return reject(
            new ArchiveError(
              `O 7-Zip não conseguiu ler ${files.length || "algum"} arquivo(s)${list}. O backup não foi concluído e as cópias anteriores foram mantidas.`,
              "incomplete",
            ),
          );
        }
        if (code === 0 || code === 1) return resolve();
        if (WRONG_PASSWORD_RE.test(output)) {
          return reject(new ArchiveError("A senha não abre este backup.", "wrong_password"));
        }
        const line = output
          .split("\n")
          .map((l) => l.trim())
          .filter((l) => /error|erro/i.test(l))
          .slice(-2)
          .join(" ");
        reject(new ArchiveError(`O 7-Zip falhou (código ${code})${line ? `: ${line}` : ""}.`, "failed"));
      });
      child.stdin.on("error", () => undefined);
      child.stdin.end(stdin);
    });
  }

  /** O 7zz existe e roda. */
  async available(): Promise<boolean> {
    try {
      await this.run(["i"], "");
      return true;
    } catch {
      return false;
    }
  }

  /**
   * Cria `archive` com os caminhos de `inputs` (cada um entra pelo nome, sem
   * o caminho de cima: /data/users.json → users.json; /tmp/x/bancos → bancos/…).
   *
   * Duas etapas (o 7-Zip 26 não comprime com zstd dentro do .7z; o fork
   * 7-Zip-zstd não é o do Debian):
   *  1. tudo, menos `stored`, com LZMA2 nível 1 (`-mx=1`: ~11 MB/s num SQL
   *     com dois núcleos; o `-mx=5` de antes ficava em ~0,5 MB/s);
   *  2. `stored` (os dumps que já saíram comprimidos pelo zstd) só guardados,
   *     sem comprimir de novo (`-mx=0`, método Copy), acrescentados ao mesmo
   *     .7z com o caminho que teriam na etapa 1 (bancos/<serviço>/<banco>.sql.zst).
   * Com senha, as duas etapas cifram e escondem os nomes (`-p -mhe=on`). Ao
   * ACRESCENTAR a um .7z cifrado, o 7zz lê a senha DUAS vezes pela entrada
   * padrão (uma para abrir o que já existe, outra para o que entra); com uma
   * linha só ele para com "Break signaled" (conferido no 7zz 26.02).
   *
   * `onProgress(percent, part)`: a porcentagem de CADA etapa (quem chama junta
   * as duas pelo peso em bytes). `signal`: interrompe na hora (o cancelamento).
   */
  async create(
    archive: string,
    inputs: string[],
    opts: { password?: string | null; cwd?: string; onProgress?: (percent: number, part: ArchivePart) => void; stored?: string[]; signal?: AbortSignal },
  ): Promise<void> {
    const pw = opts.password ?? null;
    const plan = storedPlan(inputs, opts.stored ?? []);
    let exists = false;
    if (plan.packed.length > 0) {
      const exclude = plan.exclude.map((rel) => `-x!${rel}`);
      await this.add(archive, ["-mx=1", ...exclude], plan.packed, pw, false, opts, "packed", inputs, opts.cwd);
      exists = true;
    }
    for (const group of plan.groups) {
      // "--": um nome que comece com "-" é só um nome
      await this.add(archive, ["-mx=0"], group.files, pw, exists, opts, "stored", opts.stored ?? [], group.cwd, true);
      exists = true;
    }
  }

  /** Uma chamada `7zz a` (cria ou acrescenta). */
  private async add(
    archive: string,
    method: string[],
    entries: string[],
    pw: string | null,
    append: boolean,
    opts: { onProgress?: (percent: number, part: ArchivePart) => void; signal?: AbortSignal },
    part: ArchivePart,
    inputs: string[],
    cwd: string | undefined,
    endOfSwitches = false,
  ): Promise<void> {
    const onProgress = opts.onProgress;
    // Com quem acompanhe: progresso na saída padrão (-bsp1, sem o -bd, que o desligaria). Sem: como antes.
    const progress = onProgress ? ["-bsp1"] : ["-bd", "-bsp0"];
    const args = ["a", "-t7z", ...method, ...progress, "-bso0", "-y", ...(pw ? ["-p", "-mhe=on"] : []), ...(endOfSwitches ? ["--"] : []), archive, ...entries];
    let onStdout: ((text: string) => void) | undefined;
    if (onProgress) {
      const parser = new SevenZipProgressParser();
      onStdout = (text) => {
        try {
          const percent = parser.push(text);
          if (percent !== null) onProgress(percent, part);
        } catch {
          /* a medição nunca derruba a compactação */
        }
      };
    }
    // acrescentar a um .7z cifrado: a senha do que já existe e a do que entra
    const stdin = pw ? (append ? `${pw}\n${pw}\n` : `${pw}\n`) : "";
    await this.run(args, stdin, cwd, inputs, onStdout, opts.signal, Boolean(onProgress));
  }

  /** Confere se o arquivo abre (e, cifrado, se a senha está certa). */
  async test(archive: string, password: string | null, signal?: AbortSignal): Promise<void> {
    await this.run(["t", "-bd", "-bsp0", ...(password ? [] : ["-p"]), archive], password ? `${password}\n` : "", undefined, undefined, undefined, signal);
  }

  /** Os arquivos do .7z com o tamanho que terão extraídos (para conferir o espaço ANTES de extrair). */
  async list(archive: string, password: string | null, signal?: AbortSignal): Promise<ArchiveEntry[]> {
    let text = "";
    await this.run(
      ["l", "-slt", "-ba", ...(password ? [] : ["-p"]), archive],
      password ? `${password}\n` : "",
      undefined,
      undefined,
      (chunk) => {
        if (text.length < LISTING_MAX_CHARS) text += chunk;
      },
      signal,
    );
    return parseArchiveListing(text);
  }

  /**
   * Lista o .tar `entry` de dentro do .7z SEM gravar nada no disco: o 7zz
   * extrai para a saída padrão (`x -so`, conferindo o CRC) e o `tar -t` lê dali.
   * Devolve quantas entradas o .tar tem; lança se o 7-Zip ou o tar falham.
   */
  listTar(archive: string, password: string | null, entry: string, signal?: AbortSignal): Promise<number> {
    return new Promise((resolve, reject) => {
      if (signal?.aborted) return reject(new ArchiveError("Interrompido.", "cancelled"));
      const zip = spawn(this.bin, ["x", "-so", "-bd", "-bsp0", ...(password ? [] : ["-p"]), archive, entry], { stdio: ["pipe", "pipe", "pipe"] });
      const tar = spawn(this.tarBin, ["-tf", "-"], { stdio: ["pipe", "pipe", "pipe"] });
      lowerPriority(zip);
      lowerPriority(tar);
      let entries = 0;
      let partial = "";
      let zipOut = "";
      let tarOut = "";
      const done = { zip: null as number | null, tar: null as number | null };
      let failed: ArchiveError | null = null;
      let timedOut = false;
      const timer = setTimeout(() => {
        timedOut = true;
        zip.kill("SIGKILL");
        tar.kill("SIGKILL");
      }, this.timeoutMs);
      let aborted = false;
      const onAbort = () => {
        aborted = true;
        zip.kill("SIGKILL");
        tar.kill("SIGKILL");
      };
      signal?.addEventListener("abort", onAbort, { once: true });
      const finish = () => {
        if (done.zip === null || done.tar === null) return;
        clearTimeout(timer);
        signal?.removeEventListener("abort", onAbort);
        if (aborted) return reject(new ArchiveError("Interrompido.", "cancelled"));
        if (failed) return reject(failed);
        if (timedOut) return reject(new ArchiveError("O 7-Zip passou do prazo e foi interrompido.", "timeout"));
        if (done.zip !== 0) {
          if (WRONG_PASSWORD_RE.test(zipOut)) return reject(new ArchiveError("A senha não abre este backup.", "wrong_password"));
          return reject(new ArchiveError(`O 7-Zip falhou (código ${done.zip}) ao ler ${entry}.`, "failed"));
        }
        if (done.tar !== 0) return reject(new ArchiveError(`O arquivo ${entry} não é um .tar legível${tarOut.trim() ? ` (${tarOut.trim().split("\n").at(-1)})` : ""}.`, "failed"));
        resolve(entries + (partial.trim() ? 1 : 0));
      };
      const onError = (err: NodeJS.ErrnoException) => {
        failed ??= new ArchiveError(`Não foi possível rodar ${err.code === "ENOENT" ? "o 7-Zip ou o tar" : "a listagem"} (${err.message}).`, err.code === "ENOENT" ? "missing" : "failed");
      };
      zip.on("error", (err) => {
        onError(err);
        done.zip ??= -1;
        tar.stdin.end();
        finish();
      });
      tar.on("error", (err) => {
        onError(err);
        done.tar ??= -1;
        zip.kill("SIGKILL");
        finish();
      });
      zip.stderr.on("data", (c: Buffer) => (zipOut = (zipOut + c.toString("utf8")).slice(-4000)));
      tar.stderr.on("data", (c: Buffer) => (tarOut = (tarOut + c.toString("utf8")).slice(-2000)));
      tar.stdout.on("data", (c: Buffer) => {
        const lines = (partial + c.toString("utf8")).split("\n");
        partial = lines.pop() ?? "";
        entries += lines.filter((l) => l.length > 0).length;
      });
      tar.stdin.on("error", () => undefined);
      zip.stdin.on("error", () => undefined);
      zip.stdout.pipe(tar.stdin);
      zip.on("close", (code) => {
        done.zip ??= code ?? -1;
        finish();
      });
      tar.on("close", (code) => {
        done.tar ??= code ?? -1;
        finish();
      });
      zip.stdin.end(password ? `${password}\n` : "");
    });
  }

  /** `only`: extrai só estes caminhos do arquivo (ex.: o manifesto e a pasta dos bancos). */
  async extract(archive: string, outDir: string, password: string | null, only?: string[], signal?: AbortSignal): Promise<void> {
    await this.run(
      ["x", "-bd", "-bsp0", "-bso0", "-y", "-aoa", `-o${outDir}`, ...(password ? [] : ["-p"]), archive, ...(only ?? [])],
      password ? `${password}\n` : "",
      undefined,
      undefined,
      undefined,
      signal,
    );
  }
}
