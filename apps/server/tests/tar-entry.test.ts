/**
 * readTarEntry: lê um arquivo de dentro de um .tar (o etc/ do Stalwart que veio num backup do e-mail) sem extrair o
 * resto. Os .tar são montados aqui byte a byte (ustar, nome longo GNU, pax, tamanho em base 256) e também gerados pelo
 * `tar` do sistema.
 */
import { execFile } from "node:child_process";
import { mkdir, mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { readTarEntry } from "../src/services/tar-entry.js";
import { removeDir } from "./helpers/tmp.js";

const exec = promisify(execFile);

let dir = "";
beforeEach(async () => {
  dir = await mkdtemp(path.join(tmpdir(), "paas-tar-entry-"));
});
afterEach(async () => {
  await removeDir(dir);
});

interface Entry {
  name: string;
  data?: string | Buffer;
  type?: string;
  prefix?: string;
  /** Tamanho gravado no cabeçalho, se diferente do conteúdo (arquivo truncado, base 256). */
  size?: number;
  base256?: boolean;
  badChecksum?: boolean;
  badSize?: boolean;
  magic?: string;
  /** Versão do ustar (263-264); padrão "00" (POSIX). */
  version?: string;
}

function header(e: Entry, size: number): Buffer {
  const h = Buffer.alloc(512);
  h.write(e.name, 0, 100, "utf8");
  h.write("0000644\0", 100);
  h.write("0000000\0", 108);
  h.write("0000000\0", 116);
  if (e.badSize) h.write("12x45678901\0", 124);
  else if (e.base256) {
    h[124] = 0x80;
    let rest = size;
    for (let i = 135; i > 124; i--) {
      h[i] = rest % 256;
      rest = Math.floor(rest / 256);
    }
  } else h.write(size.toString(8).padStart(11, "0") + "\0", 124);
  h.write("00000000000\0", 136);
  h.write(e.type ?? "0", 156);
  h.write(e.magic ?? "ustar\0", 257);
  h.write(e.version ?? "00", 263);
  if (e.prefix) h.write(e.prefix, 345, 155, "utf8");
  h.fill(0x20, 148, 156);
  let sum = 0;
  for (const b of h) sum += b;
  h.write((e.badChecksum ? sum + 1 : sum).toString(8).padStart(6, "0") + "\0 ", 148);
  return h;
}

function tar(entries: Entry[], end = true): Buffer {
  const parts: Buffer[] = [];
  for (const e of entries) {
    const data = Buffer.isBuffer(e.data) ? e.data : Buffer.from(e.data ?? "");
    const size = e.size ?? data.length;
    parts.push(header(e, size), data, Buffer.alloc((512 - (data.length % 512)) % 512));
  }
  if (end) parts.push(Buffer.alloc(1024));
  return Buffer.concat(parts);
}

async function file(content: Buffer): Promise<string> {
  const f = path.join(dir, `t-${Math.random().toString(36).slice(2)}.tar`);
  await writeFile(f, content);
  return f;
}

const isConfig = (name: string) => name === "etc/config.toml";
const read = async (content: Buffer, max?: number) => (await readTarEntry(await file(content), isConfig, max))?.toString("utf8") ?? null;

describe("readTarEntry", () => {
  it("acha a entrada pedida depois de pastas e de outros arquivos, pulando o conteúdo deles", async () => {
    const content = tar([
      { name: "etc/", type: "5" },
      { name: "etc/certs/a.crt", data: "x".repeat(700) },
      { name: "etc/config.toml", data: 'path = "/opt/stalwart-mail/data"\n' },
    ]);
    expect(await read(content)).toBe('path = "/opt/stalwart-mail/data"\n');
  });

  it("nomes com ./ ou / no começo; tar antigo com tipo NUL; nome no prefixo do ustar", async () => {
    expect(await read(tar([{ name: "./etc/config.toml", data: "a" }]))).toBe("a");
    expect(await read(tar([{ name: "/etc/config.toml", data: "b", type: "\0" }]))).toBe("b");
    expect(await read(tar([{ name: "config.toml", prefix: "etc", data: "c" }]))).toBe("c");
    // sem a marca ustar o prefixo não vale (é outro campo nos formatos antigos)
    expect(await read(tar([{ name: "config.toml", prefix: "etc", data: "d", magic: "xxxxx\0" }]))).toBeNull();
  });

  it("GNU antigo (marca 'ustar  \\0'): os bytes do prefixo são as datas do tar incremental, não parte do nome", async () => {
    // atime e ctime em octal onde o POSIX guarda o prefixo; com eles no nome, a entrada não seria achada
    const gnu = { magic: "ustar ", version: " \0", prefix: "14650253517\0" + "14650253517\0" };
    expect(await read(tar([{ name: "etc/config.toml", data: "gnu antigo", ...gnu }]))).toBe("gnu antigo");
    // no GNU antigo esse campo nunca é parte do nome, nem quando parece um
    expect(await read(tar([{ name: "config.toml", data: "x", ...gnu, prefix: "etc" }]))).toBeNull();
    // marca ustar POSIX com outra versão: também não vale
    expect(await read(tar([{ name: "config.toml", prefix: "etc", data: "v", version: "01" }]))).toBeNull();
  });

  it("nome longo GNU ('L') e pax ('x' com path=) valem só para a entrada seguinte", async () => {
    expect(await read(tar([{ name: "././@LongLink", type: "L", data: "etc/config.toml\0" }, { name: "qualquer", data: "gnu" }]))).toBe("gnu");
    expect(
      await read(tar([{ name: "PaxHeaders/x", type: "x", data: "30 mtime=1700000000.123456789\n24 path=etc/config.toml\n" }, { name: "outro", data: "pax" }])),
    ).toBe("pax");
    // pax sem path: vale o nome do próprio cabeçalho; cabeçalho global ('g') é ignorado
    expect(await read(tar([{ name: "g", type: "g", data: "20 comment=nada\n" }, { name: "x", type: "x", data: "16 uid=1000\n" }, { name: "etc/config.toml", data: "ok" }]))).toBe("ok");
    // o nome longo não passa para a entrada depois da seguinte (aqui, uma pasta)
    expect(await read(tar([{ name: "L", type: "L", data: "etc/config.toml" }, { name: "primeira", type: "5" }, { name: "segunda", data: "2" }]))).toBeNull();
    // nome longo enorme é descartado (não é o que se procura)
    expect(await read(tar([{ name: "L", type: "L", data: "a".repeat(70 * 1024) }, { name: "etc/config.toml", data: "depois" }]))).toBe("depois");
  });

  it("só arquivo comum: link, pasta ou link simbólico com o nome procurado não contam", async () => {
    expect(await read(tar([{ name: "etc/config.toml", type: "2" }, { name: "etc/config.toml", type: "1" }]))).toBeNull();
  });

  it("tamanho em base 256 (GNU) é lido", async () => {
    expect(await read(tar([{ name: "etc/certs/x", data: "abc", base256: true }, { name: "etc/config.toml", data: "depois", base256: true }]))).toBe("depois");
  });

  it("não achou, maior que o limite, cabeçalho estragado ou arquivo cortado: null (sem lançar)", async () => {
    expect(await read(tar([{ name: "etc/outro.toml", data: "x" }]))).toBeNull();
    expect(await read(tar([{ name: "etc/config.toml", data: "x".repeat(100) }]), 10)).toBeNull();
    expect(await read(tar([{ name: "etc/config.toml", data: "x", badChecksum: true }]))).toBeNull();
    expect(await read(tar([{ name: "etc/config.toml", data: "x", badSize: true }]))).toBeNull();
    expect(await read(tar([{ name: "etc/config.toml", data: "x", size: 4096 }], false))).toBeNull();
    // arquivo vazio, menor que um bloco, e o fake dos testes (texto solto)
    expect(await read(Buffer.alloc(0))).toBeNull();
    expect(await read(Buffer.from("tar paas-stalwart /opt/stalwart/etc"))).toBeNull();
    // sem o bloco zerado do fim: termina no fim do arquivo
    expect(await read(tar([{ name: "etc/a", data: "x" }], false))).toBeNull();
  });

  it("arquivo inexistente ou pasta no lugar do arquivo: o erro sobe", async () => {
    await expect(readTarEntry(path.join(dir, "nao-existe.tar"), isConfig)).rejects.toThrow(/ENOENT/);
    await mkdir(path.join(dir, "pasta.tar"));
    await expect(readTarEntry(path.join(dir, "pasta.tar"), isConfig)).rejects.toThrow(/não é um arquivo/);
  });

  it("tar gerado pelo sistema (formatos gnu e pax), como o do docker cp", async () => {
    await mkdir(path.join(dir, "src", "etc", "certs"), { recursive: true });
    await writeFile(path.join(dir, "src", "etc", "certs", "mail.example.com.crt"), "c".repeat(2000));
    await writeFile(path.join(dir, "src", "etc", "config.toml"), '[store."rocksdb"]\npath = "/opt/stalwart-mail/data"\n');
    for (const format of ["gnu", "pax"]) {
      const out = path.join(dir, `${format}.tar`);
      await exec("tar", [`--format=${format}`, "-cf", out, "-C", path.join(dir, "src"), "etc"]);
      expect((await readTarEntry(out, isConfig))?.toString("utf8")).toContain("/opt/stalwart-mail/data");
    }
  });
});
