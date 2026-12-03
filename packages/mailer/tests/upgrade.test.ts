/**
 * upgrade.ts — a parte sem Docker da troca do servidor de e-mail da v0.11 para a v0.15: decisões, mensagens da página
 * e os scripts que copiam a pasta do Stalwart antigo antes da troca.
 *
 * Os scripts rodam aqui de verdade (sh, find, awk, cp, df do sistema), com a pasta /copia trocada por uma pasta
 * temporária: é o mesmo texto que roda no helper do Docker (imagem Debian, GNU findutils/coreutils).
 */
import { execFile } from "node:child_process";
import { chmod, mkdir, mkdtemp, readFile, readdir, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  BACKUP_DIR,
  BACKUP_MARKER,
  COPY_RETRY_MS,
  COPY_SCRIPT,
  PREFLIGHT_SCRIPT,
  backupVolumeName,
  formatBytes,
  isLegacyStalwartImage,
  parseCopyResult,
  parsePreflight,
  shouldAttemptUpgrade,
  spaceNeeded,
  upgradeStatusMessage,
  type StalwartUpgradeRecord,
} from "../src/upgrade.js";

const exec = promisify(execFile);
const MiB = 1024 * 1024;

describe("nomes e imagens", () => {
  it("o volume da cópia é derivado do volume de dados", () => {
    expect(backupVolumeName("paas_stalwart_data")).toBe("paas_stalwart_data_copia_v0_11");
  });

  it("reconhece a imagem antiga com tag, digest ou prefixo docker.io; a nova e outras não", () => {
    expect(isLegacyStalwartImage("stalwartlabs/mail-server:v0.11.8@sha256:abc")).toBe(true);
    expect(isLegacyStalwartImage("docker.io/stalwartlabs/mail-server:v0.11.8")).toBe(true);
    expect(isLegacyStalwartImage("stalwartlabs/mail-server")).toBe(true);
    expect(isLegacyStalwartImage("stalwartlabs/stalwart:v0.15.5@sha256:abc")).toBe(false);
    expect(isLegacyStalwartImage("registry.local:5000/stalwartlabs/mail-server:v0.11.8")).toBe(false);
    expect(isLegacyStalwartImage("")).toBe(false);
  });

  it("folga: 10% dos dados, no mínimo 256 MiB", () => {
    expect(spaceNeeded(0)).toBe(256 * MiB);
    expect(spaceNeeded(100 * MiB)).toBe(356 * MiB);
    expect(spaceNeeded(10_000 * MiB)).toBe(11_000 * MiB);
  });

  it("formata bytes em MiB ou GiB", () => {
    expect(formatBytes(0)).toBe("0.0 MiB");
    expect(formatBytes(1.5 * MiB)).toBe("1.5 MiB");
    expect(formatBytes(2048 * MiB)).toBe("2.0 GiB");
  });
});

describe("leitura da saída dos scripts", () => {
  it("medição: lê marca, arquivos, bytes e espaço livre", () => {
    expect(parsePreflight("marca=0\narquivos=12\nbytes=3456\nlivre=999999\n")).toEqual({ marker: false, files: 12, bytes: 3456, available: 999999 });
    expect(parsePreflight("marca=1\narquivos=1\nbytes=0\nlivre=0")).toMatchObject({ marker: true });
  });

  it("medição fora do formato nunca vira 'pode copiar'", () => {
    expect(parsePreflight("")).toBeNull();
    expect(parsePreflight("marca=2\narquivos=1\nbytes=1\nlivre=1")).toBeNull();
    expect(parsePreflight("marca=0\narquivos=x\nbytes=1\nlivre=1")).toBeNull();
    expect(parsePreflight("marca=0\narquivos=1\nbytes=-5\nlivre=1")).toBeNull();
    expect(parsePreflight("marca=0\narquivos=1\nbytes=1")).toBeNull();
  });

  it("cópia: só vale com origem e cópia iguais", () => {
    expect(parseCopyResult("origem=10 2048\ncopia=10 2048\n")).toEqual({ files: 10, bytes: 2048 });
    expect(parseCopyResult("origem=10 2048\ncopia=9 2048\n")).toBeNull();
    expect(parseCopyResult("origem=10 2048\n")).toBeNull();
    expect(parseCopyResult("copia=10 2048\n")).toBeNull();
    expect(parseCopyResult("origem=abc\ncopia=abc\n")).toBeNull();
  });
});

describe("quando tentar a troca", () => {
  const at = "2026-12-01T00:00:00.000Z";
  const now = Date.parse(at);
  const rec = (state: StalwartUpgradeRecord["state"], when = at): StalwartUpgradeRecord => ({ state, at: when, detail: null, backupVolume: null });

  it("sem registro ou com pedido de quem clicou em Iniciar: tenta", () => {
    expect(shouldAttemptUpgrade(null, now, false)).toBe(true);
    expect(shouldAttemptUpgrade(undefined, now, false)).toBe(true);
    expect(shouldAttemptUpgrade(rec("start_failed"), now, true)).toBe(true);
    expect(shouldAttemptUpgrade(rec("copy_failed"), now, true)).toBe(true);
  });

  it("partida que falhou: a sincronização não tenta sozinha", () => {
    expect(shouldAttemptUpgrade(rec("start_failed"), now + 10 * COPY_RETRY_MS, false)).toBe(false);
  });

  it("cópia que falhou: só depois do intervalo (cada tentativa para o e-mail um momento)", () => {
    expect(shouldAttemptUpgrade(rec("copy_failed"), now + COPY_RETRY_MS - 1, false)).toBe(false);
    expect(shouldAttemptUpgrade(rec("copy_failed"), now + COPY_RETRY_MS, false)).toBe(true);
    expect(shouldAttemptUpgrade(rec("copy_failed", "data estragada"), now, false)).toBe(true);
  });

  it("falta de espaço ou de imagem não param o e-mail: confere de novo a cada sincronização", () => {
    for (const state of ["no_space", "pull_failed", "inspect_failed", "done"] as const) {
      expect(shouldAttemptUpgrade(rec(state), now, false)).toBe(true);
    }
  });
});

describe("aviso na página E-mail", () => {
  const rec = (state: StalwartUpgradeRecord["state"], detail: string | null = "detalhe X"): StalwartUpgradeRecord => ({
    state,
    at: "2026-12-01T00:00:00.000Z",
    detail,
    backupVolume: state === "start_failed" ? "vol_copia" : null,
  });

  it("nada a avisar sem registro ou depois de terminar", () => {
    expect(upgradeStatusMessage(null)).toBeNull();
    expect(upgradeStatusMessage(undefined)).toBeNull();
    expect(upgradeStatusMessage(rec("done"))).toBeNull();
  });

  it("bloqueios dizem que a versão anterior segue no ar, o motivo e o que fazer", () => {
    expect(upgradeStatusMessage(rec("no_space"))).toMatch(/espaço em disco.*Motivo: detalhe X.*versão anterior.*Libere espaço/);
    expect(upgradeStatusMessage(rec("pull_failed"))).toMatch(/não deu para preparar a versão nova.*versão anterior/);
    expect(upgradeStatusMessage(rec("inspect_failed", null))).not.toContain("Motivo");
    expect(upgradeStatusMessage(rec("copy_failed"))).toMatch(/cópia dos dados.*falhou.*dados intactos.*pare e inicie/);
  });

  it("partida que falhou aponta a cópia e o roteiro de volta", () => {
    const msg = upgradeStatusMessage(rec("start_failed"))!;
    expect(msg).toContain("vol_copia");
    expect(msg).toContain("comoFuncionaSistema/email/atualizar-servidor.json");
    expect(upgradeStatusMessage({ ...rec("start_failed"), backupVolume: null })).toContain("volume da cópia");
  });
});

/** Roda o script trocando /copia por uma pasta local (o resto é o texto que vai para o helper). */
async function sh(script: string, copia: string, args: string[]): Promise<{ code: number; stdout: string; stderr: string }> {
  try {
    const { stdout, stderr } = await exec("sh", ["-c", script.replaceAll("/copia", copia), "sh", ...args]);
    return { code: 0, stdout, stderr };
  } catch (err) {
    const e = err as { code?: number; stdout?: string; stderr?: string };
    return { code: e.code ?? 1, stdout: e.stdout ?? "", stderr: e.stderr ?? "" };
  }
}

describe("scripts de cópia (rodando de verdade)", () => {
  let root: string;
  let origem: string;
  let copia: string;

  beforeEach(async () => {
    root = await mkdtemp(path.join(tmpdir(), "paas-stalwart-upgrade-"));
    origem = path.join(root, "stalwart-mail");
    copia = path.join(root, "copia");
    await mkdir(path.join(origem, "etc"), { recursive: true });
    await mkdir(path.join(origem, "data", "sub"), { recursive: true });
    await mkdir(copia);
    await writeFile(path.join(origem, "etc", "config.toml"), 'path = "/opt/stalwart-mail/data"\n');
    await writeFile(path.join(origem, "data", "000123.sst"), Buffer.alloc(5000, 1));
    await writeFile(path.join(origem, "data", "sub", "MANIFEST"), "x");
  });

  afterEach(async () => {
    await chmod(path.join(origem, "data", "000123.sst"), 0o644).catch(() => undefined);
    await rm(root, { recursive: true, force: true });
  });

  it("medição: conta arquivos e bytes da origem e vê o espaço livre, sem marca", async () => {
    const out = await sh(PREFLIGHT_SCRIPT, copia, [origem]);
    expect(out.code).toBe(0);
    const m = parsePreflight(out.stdout)!;
    expect(m.marker).toBe(false);
    expect(m.bytes).toBe(5000 + 1 + 'path = "/opt/stalwart-mail/data"\n'.length);
    // ".", etc, data, data/sub e os 3 arquivos
    expect(m.files).toBe(7);
    expect(m.available).toBeGreaterThan(0);
  });

  it("copia tudo, confere e só no fim grava a marca; a medição seguinte vê a marca", async () => {
    const out = await sh(COPY_SCRIPT, copia, [origem, "stalwartlabs/mail-server:v0.11.8"]);
    expect(out.code).toBe(0);
    expect(parseCopyResult(out.stdout)).toEqual({ files: 7, bytes: expect.any(Number) });
    expect(await readFile(path.join(copia, BACKUP_DIR, "data", "sub", "MANIFEST"), "utf8")).toBe("x");
    expect((await stat(path.join(copia, BACKUP_DIR, "data", "000123.sst"))).size).toBe(5000);
    const marker = await readFile(path.join(copia, BACKUP_MARKER), "utf8");
    expect(marker).toContain("imagem=stalwartlabs/mail-server:v0.11.8");
    expect(marker).toMatch(/arquivos_bytes=7 \d+/);
    expect(await readdir(copia)).not.toContain(`${BACKUP_MARKER}.tmp`);
    expect(parsePreflight((await sh(PREFLIGHT_SCRIPT, copia, [origem])).stdout)!.marker).toBe(true);
  });

  it("cópia parcial de uma tentativa interrompida é apagada e refeita do zero", async () => {
    await mkdir(path.join(copia, BACKUP_DIR, "data"), { recursive: true });
    await writeFile(path.join(copia, BACKUP_DIR, "data", "lixo-de-antes"), "y");
    await writeFile(path.join(copia, `${BACKUP_MARKER}.tmp`), "pela metade");
    const out = await sh(COPY_SCRIPT, copia, [origem, "img"]);
    expect(out.code).toBe(0);
    expect(await readdir(path.join(copia, BACKUP_DIR, "data"))).not.toContain("lixo-de-antes");
    expect(parseCopyResult(out.stdout)!.files).toBe(7);
  });

  it.skipIf(process.getuid?.() === 0)("falha no meio (arquivo ilegível) apaga a cópia parcial, não grava a marca e sai com erro", async () => {
    await chmod(path.join(origem, "data", "000123.sst"), 0o000);
    const out = await sh(COPY_SCRIPT, copia, [origem, "img"]);
    expect(out.code).toBe(3);
    expect(out.stderr).toContain("a cópia falhou");
    expect(await readdir(copia)).toEqual([]);
  });

  it("origem inexistente: falha sem marca", async () => {
    const out = await sh(COPY_SCRIPT, copia, [path.join(root, "nao-existe"), "img"]);
    expect(out.code).toBe(3);
    expect(await readdir(copia)).not.toContain(BACKUP_MARKER);
  });
});
