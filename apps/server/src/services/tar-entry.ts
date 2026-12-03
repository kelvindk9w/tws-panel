/**
 * Lê UM arquivo de dentro de um .tar sem extrair o resto (nem gravar nada no disco). Serve para olhar o config.toml do
 * Stalwart que veio num backup do e-mail (email/stalwart-etc.tar, gerado pelo `docker cp`) antes de restaurá-lo.
 *
 * Formatos: ustar POSIX (com o prefixo do nome), GNU (nome longo em entrada 'L', tamanho em base 256) e pax (nome em
 * `path=` de uma entrada 'x'). Sem compressão. Só percorre os cabeçalhos e pula o conteúdo das outras entradas.
 */
import { open } from "node:fs/promises";

const BLOCK = 512;

/** Texto de um campo do cabeçalho (até o primeiro NUL). */
function field(header: Buffer, start: number, length: number): string {
  const raw = header.subarray(start, start + length);
  const end = raw.indexOf(0);
  return raw.subarray(0, end === -1 ? raw.length : end).toString("utf8");
}

/** Tamanho da entrada: octal em texto ou, com o primeiro bit ligado, binário big-endian (GNU, arquivos enormes). */
function entrySize(header: Buffer): number | null {
  const raw = header.subarray(124, 136);
  if ((raw[0]! & 0x80) !== 0) {
    let size = raw[0]! & 0x7f;
    for (let i = 1; i < raw.length; i++) size = size * 256 + raw[i]!;
    return size;
  }
  const text = field(header, 124, 12).trim();
  if (!/^[0-7]*$/.test(text)) return null;
  return text === "" ? 0 : parseInt(text, 8);
}

/** Soma de conferência do cabeçalho (o campo dela conta como espaços). */
function checksumOk(header: Buffer): boolean {
  const stored = field(header, 148, 8).trim();
  if (!/^[0-7]+$/.test(stored)) return false;
  let sum = 0;
  for (let i = 0; i < BLOCK; i++) sum += i >= 148 && i < 156 ? 0x20 : header[i]!;
  return sum === parseInt(stored, 8);
}

/** Cabeçalho ustar POSIX: marca "ustar\0" (257-262) e versão "00" (263-264). */
function isPosixUstar(header: Buffer): boolean {
  return header.subarray(257, 265).toString("latin1") === "ustar\0" + "00";
}

/** Valor de `path` nos registros pax ("<tamanho> chave=valor\n"). */
function paxPath(data: Buffer): string | null {
  let found: string | null = null;
  for (const record of data.toString("utf8").split("\n")) {
    const match = /^\d+ path=(.*)$/s.exec(record);
    if (match) found = match[1]!;
  }
  return found;
}

/** Nome sem "./" nem "/" no começo e sem "/" no fim. */
function normalize(name: string): string {
  return name.replace(/^(\.\/|\/)+/, "").replace(/\/+$/, "");
}

/**
 * Conteúdo da primeira entrada comum cujo nome `wanted` aceita, ou null (não achou, entrada maior que `maxBytes`,
 * cabeçalho inválido ou arquivo truncado). Erro de leitura do arquivo sobe.
 */
export async function readTarEntry(file: string, wanted: (name: string) => boolean, maxBytes = 1024 * 1024): Promise<Buffer | null> {
  const handle = await open(file, "r");
  try {
    const info = await handle.stat();
    if (!info.isFile()) throw new Error(`${file} não é um arquivo`);
    const total = info.size;
    const header = Buffer.alloc(BLOCK);
    let offset = 0;
    let longName: string | null = null;
    while (offset + BLOCK <= total) {
      await handle.read(header, 0, BLOCK, offset);
      // bloco zerado: fim do arquivo
      if (header.every((b) => b === 0)) return null;
      if (!checksumOk(header)) return null;
      const size = entrySize(header);
      if (size === null) return null;
      const type = String.fromCharCode(header[156]!);
      const dataAt = offset + BLOCK;
      offset = dataAt + Math.ceil(size / BLOCK) * BLOCK;
      if (dataAt + size > total) return null;
      const readData = async (): Promise<Buffer> => {
        const data = Buffer.alloc(size);
        await handle.read(data, 0, size, dataAt);
        return data;
      };
      // nome da PRÓXIMA entrada (GNU 'L' e pax 'x'); um nome enorme não é o que se procura
      if (type === "L" || type === "x") {
        if (size > 64 * 1024) {
          longName = null;
          continue;
        }
        const data = await readData();
        longName = type === "L" ? field(data, 0, data.length) : paxPath(data);
        continue;
      }
      if (type === "g") continue;
      // prefixo do nome só no ustar POSIX (marca "ustar\0" e versão "00"): no GNU antigo (marca "ustar  \0") esses
      // bytes guardam as datas de acesso e de mudança (tar GNU incremental), não parte do nome
      const prefix = isPosixUstar(header) ? field(header, 345, 155) : "";
      const ownName = prefix ? `${prefix}/${field(header, 0, 100)}` : field(header, 0, 100);
      const name = normalize(longName ?? ownName);
      longName = null;
      // só arquivo comum ('0' ou o NUL dos tar antigos)
      if (type !== "0" && type !== "\0") continue;
      if (!wanted(name)) continue;
      return size <= maxBytes ? readData() : null;
    }
    return null;
  } finally {
    await handle.close();
  }
}
