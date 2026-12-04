/**
 * zstd de mentira para os testes (a máquina de desenvolvimento e o CI podem não ter o zstd; os testes nunca dependem
 * dele). Um script do Node no lugar do binário, com os mesmos argumentos que o painel usa:
 *  - `-q -3 -c`: lê a entrada padrão e escreve FAKE_ZSTD_HEADER + os bytes, como estão;
 *  - `-q -d -c -- <arquivo>`: confere o cabeçalho e escreve o resto; sem ele, "unsupported format" e código 1, como
 *    o zstd de verdade faz com um .sql puro;
 *  - `-q -t -- <arquivo>`: só confere o cabeçalho (código 0 ou 1, sem escrever nada).
 * `mode` simula as falhas: "fail-compress" (sai com 1 depois de ler um pouco), "fail-decompress-mid" (escreve metade e
 * sai com 1, como um .zst cortado), "hang" (não sai nunca, para o prazo e o cancelamento), "killed" (morto por um
 * sinal de fora, como o OOM killer).
 * Cada chamada fica registrada (uma linha por chamada, os argumentos separados por espaço) em `<script>.log`.
 */
import { chmod, writeFile } from "node:fs/promises";
import path from "node:path";

export const FAKE_ZSTD_HEADER = "FAKEZSTD\n";

export type FakeZstdMode = "ok" | "fail-compress" | "fail-decompress-mid" | "hang" | "killed";

/** Grava o zstd de mentira em `dir` e devolve o caminho dele. */
export async function writeFakeZstd(dir: string, mode: FakeZstdMode = "ok", name = "zstd"): Promise<string> {
  const file = path.join(dir, name);
  const script = `#!${process.execPath}
const fs = require("node:fs");
const HEADER = Buffer.from(${JSON.stringify(FAKE_ZSTD_HEADER)});
const mode = ${JSON.stringify(mode)};
const args = process.argv.slice(2);
fs.appendFileSync(${JSON.stringify(`${file}.log`)}, args.join(" ") + "\\n");
if (mode === "hang") setInterval(() => undefined, 1000);
else if (mode === "killed") process.kill(process.pid, "SIGKILL");
else if (args.includes("-t")) {
  // conferir: só o cabeçalho (o modo "fail-decompress-mid" passa aqui, como um arquivo que só falha ao ler no meio)
  const src = args[args.length - 1];
  let data;
  try {
    data = fs.readFileSync(src);
  } catch {
    process.stderr.write("zstd: can't stat " + src + " : No such file or directory -- ignored \\n");
    process.exit(1);
  }
  if (!data.subarray(0, HEADER.length).equals(HEADER)) {
    process.stderr.write("zstd: " + src + ": unsupported format \\n");
    process.exit(1);
  }
  process.exit(0);
} else if (args.includes("-d")) {
  const src = args[args.length - 1];
  let data;
  try {
    data = fs.readFileSync(src);
  } catch {
    process.stderr.write("zstd: can't stat " + src + " : No such file or directory -- ignored \\n");
    process.exit(1);
  }
  if (!data.subarray(0, HEADER.length).equals(HEADER)) {
    process.stderr.write("zstd: " + src + ": unsupported format \\n");
    process.exit(1);
  }
  const body = data.subarray(HEADER.length);
  if (mode === "fail-decompress-mid") {
    process.stdout.write(body.subarray(0, Math.floor(body.length / 2)), () => {
      process.stderr.write(src + " : Read error (39) : premature end \\n");
      process.exit(1);
    });
  } else process.stdout.write(body);
} else {
  const chunks = [];
  process.stdin.on("data", (c) => {
    if (mode === "fail-compress") {
      process.stderr.write("zstd: error 70 : Write error : cannot write block : Broken pipe \\n");
      process.exit(1);
    }
    chunks.push(c);
  });
  process.stdin.on("end", () => process.stdout.write(Buffer.concat([HEADER, ...chunks])));
}
`;
  await writeFile(file, script);
  await chmod(file, 0o755);
  return file;
}

/** O que o zstd de mentira escreve ao comprimir `text`. */
export function fakeZstdBytes(text: string | Buffer): Buffer {
  return Buffer.concat([Buffer.from(FAKE_ZSTD_HEADER), Buffer.isBuffer(text) ? text : Buffer.from(text)]);
}
