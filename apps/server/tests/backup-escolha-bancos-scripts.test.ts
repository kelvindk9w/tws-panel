/**
 * backup-escolha-bancos-scripts.test.ts — os scripts de shell da escolha de bancos, rodados de verdade num `sh`
 * com dublês de psql, pg_dump, mysql e mysqldump no PATH (sem Docker, sem banco). Garante que o nome de um banco
 * (dado que vem do servidor) chega ao programa como UM argumento, entre aspas, sem virar opção nem conexão, e que a
 * leitura da lista não perde nenhum banco em silêncio.
 */
import { spawnSync } from "node:child_process";
import { chmod, mkdir, mkdtemp, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { DATABASE_LIST_MARK, databaseListScript, dumpPlan, parseDatabaseList } from "../src/services/backup-detect.js";
import { databaseListOutput } from "./helpers/database-list.js";
import { removeDir } from "./helpers/tmp.js";

let dir: string;
let bin: string;
let log: string;

beforeEach(async () => {
  dir = await mkdtemp(path.join(tmpdir(), "paas-escolha-bancos-"));
  bin = path.join(dir, "bin");
  log = path.join(dir, "argv.log");
  await mkdir(bin);
});

afterEach(async () => {
  await removeDir(dir);
});

/** Dublê que grava cada argumento numa linha própria (separados por um marcador) e imprime `stdout`. */
async function fake(tool: string, stdout = ""): Promise<void> {
  const file = path.join(bin, tool);
  await writeFile(
    file,
    `#!/bin/sh
printf '%s\\n' "== ${tool}" >> "${log}"
for a in "$@"; do printf '[%s]\\n' "$a" >> "${log}"; done
cat >/dev/null 2>&1 || true
printf '%s' '${stdout.replace(/'/g, "'\\''")}'
`,
  );
  await chmod(file, 0o755);
}

function run(script: string, args: string[] = [], env: Record<string, string> = {}) {
  return spawnSync("sh", ["-c", script, "sh", ...args], { encoding: "utf8", input: "", env: { PATH: `${bin}:/usr/bin:/bin`, ...env } });
}

/** Os argumentos de cada chamada, na ordem. */
async function calls(): Promise<Array<{ tool: string; args: string[] }>> {
  const text = await readFile(log, "utf8").catch(() => "");
  const out: Array<{ tool: string; args: string[] }> = [];
  // um argumento pode ter quebra de linha: junta as linhas até fechar o colchete
  let open: string | null = null;
  for (const line of text.split("\n")) {
    if (open !== null) {
      open += `\n${line}`;
      if (line.endsWith("]")) {
        out.at(-1)!.args.push(open.slice(1, -1));
        open = null;
      }
      continue;
    }
    if (line.startsWith("== ")) out.push({ tool: line.slice(3), args: [] });
    else if (line.startsWith("[") && line.endsWith("]") && line.length >= 2) out.at(-1)!.args.push(line.slice(1, -1));
    else if (line.startsWith("[")) open = line;
  }
  return out;
}

describe("PostgreSQL: listar os bancos", () => {
  it("com 'sizes' mede o tamanho; deixa de fora template0/template1, os que não aceitam conexão e os temporários", async () => {
    await fake("psql", databaseListOutput([{ name: "app", size: 117440512 }, { name: "dados publicos", size: 11811160064 }]));
    const r = run(databaseListScript("postgres"), ["sizes"], { POSTGRES_USER: "app", POSTGRES_PASSWORD: "x" });
    expect(r.status).toBe(0);
    expect(parseDatabaseList(r.stdout)).toEqual([
      { name: "app", sizeBytes: 117440512 },
      { name: "dados publicos", sizeBytes: 11811160064 },
    ]);
    const [psql] = await calls();
    const sql = psql!.args[psql!.args.indexOf("-c") + 1]!;
    expect(sql).toContain("encode(convert_to(datname, getdatabaseencoding()), 'hex')");
    expect(sql).toContain("pg_database_size(datname)");
    expect(sql).toContain("has_database_privilege(datname, 'CONNECT')");
    expect(sql).toContain("not datistemplate and datallowconn and datname not in ('template0', 'template1')");
    expect(sql).toContain("datname !~ '^tws_(new|old)_[0-9a-f]{12}$'");
    expect(psql!.args.slice(0, 4)).toEqual(["-U", "app", "-d", "template1"]);
  });

  it("sem 'sizes' (hora do backup) não mede nada", async () => {
    await fake("psql", "");
    run(databaseListScript("postgres"));
    const [psql] = await calls();
    expect(psql!.args.join(" ")).not.toContain("pg_database_size");
    expect(databaseListScript("postgres")).toContain(DATABASE_LIST_MARK);
  });
});

describe("PostgreSQL: o nome do banco vai ao pg_dump como conninfo entre aspas", () => {
  it.each([
    ["app", "dbname='app'"],
    ["host=evil.example.com dbname=app", "dbname='host=evil.example.com dbname=app'"],
    ["postgresql://evil.example.com/app", "dbname='postgresql://evil.example.com/app'"],
    ["-h evil.example.com", "dbname='-h evil.example.com'"],
    ["a'b", "dbname='a\\'b'"],
    ["a\\b", "dbname='a\\\\b'"],
    ["linha\nfinal\n", "dbname='linha\nfinal\n'"],
    ["$(id) `id`", "dbname='$(id) `id`'"],
  ])("%j", async (name, conninfo) => {
    await fake("pg_dump");
    const r = run(dumpPlan("postgres").find((s) => s.id === "db")!.script, [name], { POSTGRES_USER: "app" });
    expect(r.status).toBe(0);
    const [dump] = await calls();
    expect(dump!.args).toEqual(["-U", "app", "-d", conninfo, "--clean", "--if-exists"]);
  });
});

describe("MySQL/MariaDB", () => {
  it("lista com o tamanho e sem os bancos de sistema", async () => {
    await fake("mysql", databaseListOutput([{ name: "loja", size: 2048 }]).replace(" ", "\t"));
    const r = run(databaseListScript("mysql"), ["sizes"], { MYSQL_ROOT_PASSWORD: "x" });
    expect(r.status).toBe(0);
    expect(parseDatabaseList(r.stdout)).toEqual([{ name: "loja", sizeBytes: 2048 }]);
    const [mysql] = await calls();
    const sql = mysql!.args[mysql!.args.indexOf("-e") + 1]!;
    expect(sql).toContain("HEX(s.SCHEMA_NAME)");
    expect(sql).toContain("NOT IN ('information_schema', 'performance_schema', 'mysql', 'sys')");
    expect(sql).toContain("SUM(t.DATA_LENGTH + t.INDEX_LENGTH)");
    run(databaseListScript("mariadb"));
    const second = (await calls())[1]!;
    expect(second.args.join(" ")).not.toContain("SUM(");
  });

  it("o dump recebe os nomes depois de '--': um nome que começa com '-' não vira opção", async () => {
    await fake("mysqldump");
    const nomes = ["loja", "--result-file=/tmp/x", "a b", "x'; DROP DATABASE loja; --"];
    const r = run(dumpPlan("mysql").find((s) => s.id === "all")!.script, nomes, { MYSQL_ROOT_PASSWORD: "x" });
    expect(r.status).toBe(0);
    const [dump] = await calls();
    const i = dump!.args.indexOf("--databases");
    expect(dump!.args.slice(i)).toEqual(["--databases", "--", ...nomes]);
    expect(dump!.args).toContain("--add-drop-database");
  });

  it("MariaDB usa o mariadb-dump do mesmo jeito; sem nenhum banco, sai com 'nenhum banco para copiar'", async () => {
    await fake("mariadb-dump");
    const script = dumpPlan("mariadb").find((s) => s.id === "all")!.script;
    expect(run(script, ["loja"], { MARIADB_ROOT_PASSWORD: "x" }).status).toBe(0);
    expect((await calls())[0]).toMatchObject({ tool: "mariadb-dump", args: expect.arrayContaining(["--", "loja"]) });
    const vazio = run(script, [], { MARIADB_ROOT_PASSWORD: "x" });
    expect(vazio.status).toBe(3);
    expect(vazio.stderr).toMatch(/nenhum banco para copiar/);
  });
});

describe("parseDatabaseList", () => {
  it("decodifica o hexadecimal (qualquer caractere), lê o tamanho e ignora repetidos e linhas vazias", () => {
    const out = databaseListOutput([{ name: "app", size: 10 }, "a b\nc", "café"]) + "\n" + databaseListOutput(["app"]);
    expect(parseDatabaseList(out)).toEqual([
      { name: "app", sizeBytes: 10 },
      { name: "a b\nc", sizeBytes: null },
      { name: "café", sizeBytes: null },
    ]);
    expect(parseDatabaseList("")).toEqual([]);
    // tamanho estranho vira desconhecido, não erro
    expect(parseDatabaseList("617070 -1\n")).toEqual([{ name: "app", sizeBytes: null }]);
    expect(parseDatabaseList("617070 99999999999999999999\n")).toEqual([{ name: "app", sizeBytes: null }]);
  });

  it.each([["isto não é hexadecimal"], ["61707"], ["617070 10 extra"], ["610062 1"], ["zz"]])("linha fora do formato %j é erro (nunca pulada)", (line) => {
    expect(() => parseDatabaseList(`617070 1\n${line}\n`)).toThrow(/resposta inesperada/);
  });
});
