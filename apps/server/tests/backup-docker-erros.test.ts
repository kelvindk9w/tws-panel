/**
 * Lote 6 / M4 — disco cheio (ENOSPC) durante o dump de banco não derruba o painel.
 *
 * Antes: o stream de gravação do dump (e o de leitura do arquivo da restauração)
 * não tinham ouvinte de `error`; o primeiro ENOSPC/EIO/ENOENT virava exceção
 * não tratada e o processo do painel caía no meio do backup. Agora o comando
 * REJEITA com uma mensagem clara e o filho do docker é encerrado.
 *
 * O docker é um script de mentira no PATH; o disco cheio é o /dev/full real do
 * Linux (toda gravação falha com ENOSPC).
 */
import { chmod, mkdtemp, readFile, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { DockerCli } from "../src/services/backup-docker.js";
import { openDump } from "../src/services/backup-compress.js";
import { FAKE_ZSTD_HEADER, fakeZstdBytes, writeFakeZstd } from "./helpers/fake-zstd.js";
import { removeDir } from "./helpers/tmp.js";

let dir: string;
let pathAntes: string | undefined;

async function dockerDeMentira(corpo: string): Promise<DockerCli> {
  const bin = path.join(dir, "bin");
  const { mkdir } = await import("node:fs/promises");
  await mkdir(bin, { recursive: true });
  await writeFile(path.join(bin, "docker"), `#!/bin/sh\n${corpo}\n`);
  await chmod(path.join(bin, "docker"), 0o755);
  process.env.PATH = `${bin}:${pathAntes}`;
  return new DockerCli({ socketPath: "/var/run/docker.sock", helperImage: "alpine", timeoutMs: 20_000 });
}

beforeEach(async () => {
  dir = await mkdtemp(path.join(tmpdir(), "paas-backup-docker-"));
  pathAntes = process.env.PATH;
});
afterEach(async () => {
  process.env.PATH = pathAntes;
  await removeDir(dir);
});

describe("M4 — erro nos arquivos do dump e da restauração", () => {
  it("disco cheio ao gravar o dump: a promessa rejeita (sem derrubar o processo) e o docker é encerrado", async () => {
    // despeja 8 MB e depois fica vivo: se ninguém o encerrar, o teste estoura o prazo
    const cli = await dockerDeMentira("head -c 8388608 /dev/zero; sleep 30");
    await expect(cli.execToFile("c1", "pg_dump", [], "/dev/full")).rejects.toThrow(/sem espaço ao gravar o backup/);
  });

  it("copyOut com destino impossível de gravar também rejeita", async () => {
    const cli = await dockerDeMentira("head -c 1048576 /dev/zero");
    await expect(cli.copyOut("c1", "/dados", path.join(dir, "nao-existe", "saida.tar"))).rejects.toThrow(/gravar|ENOENT/i);
  });

  it("arquivo de entrada da restauração ilegível: rejeita em vez de derrubar o processo", async () => {
    const cli = await dockerDeMentira("cat > /dev/null");
    await expect(cli.execFromFile("c1", "psql", [], path.join(dir, "nao-existe.sql"))).rejects.toThrow(/ler|ENOENT/i);
  });

  it("restauração com prazo próprio (teste de restauração): passou do prazo, o comando é interrompido", async () => {
    const cli = await dockerDeMentira("cat > /dev/null; exec sleep 30");
    const entrada = path.join(dir, "entrada.sql");
    await writeFile(entrada, "select 1;");
    await expect(cli.execFromFile("c1", "psql", [], entrada, { timeoutMs: 200 })).rejects.toThrow(/passou do prazo/);
  });

  it("dump que termina bem continua funcionando", async () => {
    const cli = await dockerDeMentira("echo SELECT 1");
    const saida = path.join(dir, "dump.sql");
    await expect(cli.execToFile("c1", "pg_dump", [], saida)).resolves.toBeDefined();
  });
});

describe("bytes do dump e do docker cp (progresso do backup)", () => {
  it("dump: a soma dos pedaços contados é o tamanho do arquivo gravado", async () => {
    const cli = await dockerDeMentira("head -c 3000000 /dev/zero");
    const saida = path.join(dir, "dump.sql");
    let total = 0;
    await cli.execToFile("c1", "pg_dump", [], saida, { onBytes: (n) => (total += n) });
    expect(total).toBe(3_000_000);
    expect((await stat(saida)).size).toBe(3_000_000);
  });

  it("docker cp: conta os bytes do .tar", async () => {
    const cli = await dockerDeMentira("head -c 1234567 /dev/zero");
    const saida = path.join(dir, "volume.tar");
    let total = 0;
    await cli.copyOut("c1", "/dados", saida, { onBytes: (n) => (total += n) });
    expect(total).toBe(1_234_567);
  });

  it("erro em quem conta não derruba o dump nem corta o arquivo", async () => {
    const cli = await dockerDeMentira("head -c 2000000 /dev/zero");
    const saida = path.join(dir, "dump.sql");
    await cli.execToFile("c1", "pg_dump", [], saida, {
      onBytes: () => {
        throw new Error("medidor quebrado");
      },
    });
    expect((await stat(saida)).size).toBe(2_000_000);
  });
});


describe("dump comprimido no caminho (Docker → zstd → arquivo)", () => {
  let zstdAntes: string | undefined;
  beforeEach(() => {
    zstdAntes = process.env.PAAS_ZSTD_BIN;
  });
  afterEach(() => {
    if (zstdAntes === undefined) delete process.env.PAAS_ZSTD_BIN;
    else process.env.PAAS_ZSTD_BIN = zstdAntes;
  });

  it("o arquivo sai comprimido; o progresso e o rawBytes contam os bytes SEM compressão", async () => {
    process.env.PAAS_ZSTD_BIN = await writeFakeZstd(dir);
    const cli = await dockerDeMentira("head -c 3000000 /dev/zero");
    const saida = path.join(dir, "app.sql.zst");
    let total = 0;
    const r = await cli.execToFile("c1", "pg_dump", [], saida, { onBytes: (n) => (total += n), compress: "zstd" });
    expect(total).toBe(3_000_000);
    expect(r.rawBytes).toBe(3_000_000);
    const gravado = await readFile(saida);
    expect(gravado.subarray(0, FAKE_ZSTD_HEADER.length).toString()).toBe(FAKE_ZSTD_HEADER);
    expect(gravado.length).toBe(3_000_000 + FAKE_ZSTD_HEADER.length);
    expect((await stat(saida)).mode & 0o777).toBe(0o600);
  });

  it("sem compressão o dump fica como antes, e o rawBytes é o tamanho do arquivo", async () => {
    const cli = await dockerDeMentira("printf 'SELECT 1;'");
    const saida = path.join(dir, "dump.sql");
    const r = await cli.execToFile("c1", "pg_dump", [], saida);
    expect(r.rawBytes).toBe(9);
    expect(await readFile(saida, "utf8")).toBe("SELECT 1;");
  });

  it("zstd ausente: o dump falha dizendo para atualizar o painel, e o docker é encerrado", async () => {
    process.env.PAAS_ZSTD_BIN = path.join(dir, "nao-existe");
    // despeja e fica vivo: se o docker não for encerrado, o teste estoura o prazo
    const cli = await dockerDeMentira("head -c 8388608 /dev/zero; sleep 30");
    await expect(cli.execToFile("c1", "pg_dump", [], path.join(dir, "x.sql.zst"), { compress: "zstd" })).rejects.toThrow(/zstd não está instalado/);
  });

  it("zstd que falha no meio: o dump falha com o motivo dele", async () => {
    process.env.PAAS_ZSTD_BIN = await writeFakeZstd(dir, "fail-compress");
    const cli = await dockerDeMentira("head -c 8388608 /dev/zero; sleep 30");
    await expect(cli.execToFile("c1", "pg_dump", [], path.join(dir, "x.sql.zst"), { compress: "zstd" })).rejects.toThrow(/o zstd falhou \(código 1\)/);
  });

  it("disco cheio ao gravar o .zst: a mensagem de disco cheio", async () => {
    process.env.PAAS_ZSTD_BIN = await writeFakeZstd(dir);
    const cli = await dockerDeMentira("head -c 1000 /dev/zero");
    await expect(cli.execToFile("c1", "pg_dump", [], "/dev/full", { compress: "zstd" })).rejects.toThrow(/sem espaço ao gravar o backup/);
  });

  it("docker que nem roda: o compressor recebe o fim e o comando falha sem ficar pendurado", async () => {
    process.env.PAAS_ZSTD_BIN = await writeFakeZstd(dir);
    process.env.PATH = path.join(dir, "vazio");
    const cli = new DockerCli({ socketPath: "/var/run/docker.sock", helperImage: "alpine", timeoutMs: 20_000 });
    await expect(cli.execToFile("c1", "pg_dump", [], path.join(dir, "x.sql.zst"), { compress: "zstd" })).rejects.toThrow(/não foi possível rodar o docker/);
  });

  it("restauração com o dump aberto pelo zstd: o docker recebe os bytes originais", async () => {
    process.env.PAAS_ZSTD_BIN = await writeFakeZstd(dir);
    const recebido = path.join(dir, "recebido.sql");
    const cli = await dockerDeMentira(`cat > ${recebido}`);
    const zst = path.join(dir, "app.sql.zst");
    await writeFile(zst, fakeZstdBytes("CREATE TABLE a (id int);\n"));
    await cli.execFromFile("c1", "psql", [], openDump(zst, "zstd"));
    expect(await readFile(recebido, "utf8")).toBe("CREATE TABLE a (id int);\n");
  });

  it("zstd falhando no meio da restauração: o comando falha com o motivo do zstd (nunca termina como se o dump estivesse inteiro)", async () => {
    process.env.PAAS_ZSTD_BIN = await writeFakeZstd(dir, "fail-decompress-mid");
    const cli = await dockerDeMentira("cat > /dev/null; sleep 30");
    const zst = path.join(dir, "app.sql.zst");
    await writeFile(zst, fakeZstdBytes("x".repeat(100_000)));
    await expect(cli.execFromFile("c1", "psql", [], openDump(zst, "zstd"))).rejects.toThrow(/o zstd falhou \(código 1\).*premature end/);
  });

  it("o docker sai antes de ler tudo: o zstd que alimentava a entrada é encerrado", async () => {
    process.env.PAAS_ZSTD_BIN = await writeFakeZstd(dir, "hang");
    const cli = await dockerDeMentira("exit 0");
    const zst = path.join(dir, "app.sql.zst");
    await writeFile(zst, fakeZstdBytes("x"));
    const entrada = openDump(zst, "zstd");
    await cli.execFromFile("c1", "psql", [], entrada);
    await new Promise((r) => setTimeout(r, 50));
    expect(entrada.destroyed).toBe(true);
  });
});
