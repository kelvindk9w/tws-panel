/**
 * upgrade.ts — a parte sem Docker da troca do servidor de e-mail da v0.11 para a v0.15: decisões, mensagens da página
 * e os scripts que copiam a pasta do Stalwart antigo antes da troca.
 *
 * Os scripts rodam aqui de verdade (sh, find, awk, cp, df do sistema), com a pasta /copia trocada por uma pasta
 * temporária: é o mesmo texto que roda no helper do Docker (imagem Debian, GNU findutils/coreutils).
 */
import { execFile } from "node:child_process";
import { appendFile, chmod, mkdir, mkdtemp, readFile, readdir, rm, stat, utimes, writeFile } from "node:fs/promises";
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
  isLegacyStalwartConfig,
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

  it("reconhece o config.toml da v0.11 (dados em /opt/stalwart-mail/data); o da v0.15 e outros não", async () => {
    const fixture = await readFile(path.join(import.meta.dirname, "fixtures", "stalwart-v0.11-config.toml"), "utf8");
    expect(isLegacyStalwartConfig(fixture)).toBe(true);
    expect(isLegacyStalwartConfig('[store."rocksdb"]\n  path = "/opt/stalwart-mail/data/"\n')).toBe(true);
    expect(isLegacyStalwartConfig('[store."rocksdb"]\npath = "/opt/stalwart/data"\n')).toBe(false);
    // só a linha da pasta dos dados conta: citação em comentário ou em outra chave, não
    expect(isLegacyStalwartConfig('# path = "/opt/stalwart-mail/data"\nlog = "/opt/stalwart-mail/logs"\n')).toBe(false);
    expect(isLegacyStalwartConfig("")).toBe(false);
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
  it("medição: lê a cópia guardada antes, arquivos, bytes e espaço livre", () => {
    expect(parsePreflight("existente=0\narquivos=12\nbytes=3456\nlivre=999999\n")).toEqual({ existing: 0, files: 12, bytes: 3456, available: 999999 });
    expect(parsePreflight("existente=77\narquivos=1\nbytes=0\nlivre=0")).toMatchObject({ existing: 77 });
  });

  it("medição fora do formato nunca vira 'pode copiar'", () => {
    expect(parsePreflight("")).toBeNull();
    expect(parsePreflight("arquivos=1\nbytes=1\nlivre=1")).toBeNull();
    expect(parsePreflight("existente=0\narquivos=x\nbytes=1\nlivre=1")).toBeNull();
    expect(parsePreflight("existente=0\narquivos=1\nbytes=-5\nlivre=1")).toBeNull();
    expect(parsePreflight("existente=0\narquivos=1\nbytes=1")).toBeNull();
  });

  it("cópia: só vale com origem e cópia iguais; diz se a cópia de antes foi aproveitada", () => {
    expect(parseCopyResult("origem=10 2048\ncopia=10 2048\n")).toEqual({ files: 10, bytes: 2048, reused: false });
    expect(parseCopyResult("reaproveitada=1\norigem=10 2048\ncopia=10 2048\n")).toEqual({ files: 10, bytes: 2048, reused: true });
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

  it("cópia ou troca que falhou: só depois do intervalo (cada tentativa para o e-mail um momento)", () => {
    for (const state of ["copy_failed", "swap_failed"] as const) {
      expect(shouldAttemptUpgrade(rec(state), now + COPY_RETRY_MS - 1, false)).toBe(false);
      expect(shouldAttemptUpgrade(rec(state), now + COPY_RETRY_MS, false)).toBe(true);
      expect(shouldAttemptUpgrade(rec(state, "data estragada"), now, false)).toBe(true);
    }
  });

  it("troca interrompida (painel caiu no meio): sempre continua", () => {
    expect(shouldAttemptUpgrade(rec("in_progress"), now, false)).toBe(true);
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
    expect(upgradeStatusMessage(rec("swap_failed"))).toMatch(/troca do container falhou antes de remover o antigo.*Motivo: detalhe X.*voltou a rodar na versão anterior.*dados intactos/);
  });

  it("troca em andamento: avisa que está atualizando, que fica fora do ar um tempo e que continua sozinha", () => {
    const msg = upgradeStatusMessage(rec("in_progress", null))!;
    expect(msg).toMatch(/sendo atualizado.*fora do ar.*continua sozinho/);
    expect(msg).not.toContain("Motivo");
  });

  it("troca interrompida que não pode seguir (sem a cópia completa): diz que parou, por quê e como voltar a ter e-mail", () => {
    const msg = upgradeStatusMessage(rec("in_progress", "a cópia não está completa"))!;
    expect(msg).toMatch(/parou.*fora do ar.*Motivo: a cópia não está completa.*sem conversão.*passos 2 e 5/);
    expect(msg).not.toContain("continua sozinho");
  });

  it("dados restaurados de um backup da versão anterior: pede o Iniciar (ou diz que está convertendo), sem roteiro de volta", () => {
    const msg = upgradeStatusMessage({ ...rec("in_progress", null), restored: true })!;
    expect(msg).toMatch(/backup feito na versão anterior.*clique em Iniciar.*converte os dados.*índice de busca e cota.*termina sozinho/);
    expect(msg).not.toContain("roteiro");
    const failed = upgradeStatusMessage({ ...rec("start_failed", "o Stalwart não respondeu em 900 s"), restored: true })!;
    expect(failed).toMatch(/não respondeu.*backup da versão anterior.*Motivo: o Stalwart não respondeu em 900 s.*iniciar de novo.*restaure-o de novo/);
    expect(failed).not.toContain("vol_copia");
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

  it("medição: conta arquivos e bytes da origem e vê o espaço livre, sem cópia guardada", async () => {
    const out = await sh(PREFLIGHT_SCRIPT, copia, [origem]);
    expect(out.code).toBe(0);
    const m = parsePreflight(out.stdout)!;
    expect(m.existing).toBe(0);
    expect(m.bytes).toBe(5000 + 1 + 'path = "/opt/stalwart-mail/data"\n'.length);
    // ".", etc, data, data/sub e os 3 arquivos
    expect(m.files).toBe(7);
    expect(m.available).toBeGreaterThan(0);
  });

  const copy = () => sh(COPY_SCRIPT, copia, [origem, "stalwartlabs/mail-server:v0.11.8"]);

  it("copia tudo, confere e só no fim grava a marca (com a medição e a assinatura); a medição seguinte vê a cópia guardada", async () => {
    const out = await copy();
    expect(out.code).toBe(0);
    expect(parseCopyResult(out.stdout)).toEqual({ files: 7, bytes: expect.any(Number), reused: false });
    expect(await readFile(path.join(copia, BACKUP_DIR, "data", "sub", "MANIFEST"), "utf8")).toBe("x");
    expect((await stat(path.join(copia, BACKUP_DIR, "data", "000123.sst"))).size).toBe(5000);
    const marker = await readFile(path.join(copia, BACKUP_MARKER), "utf8");
    expect(marker).toContain("imagem=stalwartlabs/mail-server:v0.11.8");
    expect(marker).toMatch(/arquivos_bytes=7 \d+/);
    expect(marker).toMatch(/assinatura=[0-9a-f]{64}\n/);
    expect(await readdir(copia)).not.toContain(`${BACKUP_MARKER}.tmp`);
    const m = parsePreflight((await sh(PREFLIGHT_SCRIPT, copia, [origem])).stdout)!;
    expect(m.existing).toBe(m.bytes);
  });

  it("os dados vão para o disco (sync) ANTES de a marca ser gravada, e de novo depois", () => {
    const lines = COPY_SCRIPT.split("\n");
    const syncs = lines.flatMap((l, i) => (l.startsWith("sync") ? [i] : []));
    const marker = lines.findIndex((l) => l.startsWith("printf 'arquivos_bytes="));
    const rename = lines.findIndex((l) => l.startsWith(`mv /copia/${BACKUP_MARKER}.tmp`));
    const cp = lines.findIndex((l) => l.startsWith("cp -a"));
    expect(syncs).toHaveLength(2);
    expect(cp).toBeLessThan(syncs[0]!);
    expect(syncs[0]).toBeLessThan(marker);
    expect(marker).toBeLessThan(rename);
    expect(rename).toBeLessThan(syncs[1]!);
  });

  it("rodar de novo com os mesmos dados: aproveita a cópia guardada (não copia outra vez)", async () => {
    await copy();
    const before = await readFile(path.join(copia, BACKUP_MARKER), "utf8");
    const out = await copy();
    expect(out.code).toBe(0);
    expect(parseCopyResult(out.stdout)).toEqual({ files: 7, bytes: expect.any(Number), reused: true });
    expect(await readFile(path.join(copia, BACKUP_MARKER), "utf8")).toBe(before);
  });

  it("marca de outro momento (a versão anterior recebeu e-mail depois da cópia): apaga a cópia e copia de novo", async () => {
    await copy();
    // depois do roteiro de volta, a 0.11 grava mais dados
    await appendFile(path.join(origem, "data", "sub", "MANIFEST"), "mais");
    await writeFile(path.join(origem, "data", "000124.sst"), "novo");
    const out = await copy();
    expect(out.code).toBe(0);
    expect(out.stderr).toContain("não é igual aos dados de agora");
    expect(parseCopyResult(out.stdout)).toMatchObject({ files: 8, reused: false });
    expect(await readFile(path.join(copia, BACKUP_DIR, "data", "sub", "MANIFEST"), "utf8")).toBe("xmais");
    expect(await readFile(path.join(copia, BACKUP_DIR, "data", "000124.sst"), "utf8")).toBe("novo");
    expect(await readFile(path.join(copia, BACKUP_MARKER), "utf8")).toMatch(/arquivos_bytes=8 /);
  });

  it("mesmo número de arquivos e de bytes, mas outro conteúdo (outra data): a assinatura não bate e copia de novo", async () => {
    await copy();
    await writeFile(path.join(origem, "data", "sub", "MANIFEST"), "z");
    await utimes(path.join(origem, "data", "sub", "MANIFEST"), new Date("2030-01-01T00:00:00Z"), new Date("2030-01-01T00:00:00Z"));
    const out = await copy();
    expect(parseCopyResult(out.stdout)).toMatchObject({ files: 7, reused: false });
    expect(await readFile(path.join(copia, BACKUP_DIR, "data", "sub", "MANIFEST"), "utf8")).toBe("z");
  });

  it("marca certa mas pasta da cópia mexida (arquivo apagado ou a mais): copia de novo", async () => {
    await copy();
    await rm(path.join(copia, BACKUP_DIR, "data", "sub", "MANIFEST"));
    let out = await copy();
    expect(parseCopyResult(out.stdout)).toMatchObject({ reused: false });
    expect(await readFile(path.join(copia, BACKUP_DIR, "data", "sub", "MANIFEST"), "utf8")).toBe("x");
    await writeFile(path.join(copia, BACKUP_DIR, "data", "intruso"), "?");
    out = await copy();
    expect(parseCopyResult(out.stdout)).toMatchObject({ reused: false });
    expect(await readdir(path.join(copia, BACKUP_DIR, "data"))).not.toContain("intruso");
  });

  it("marca sem a pasta da cópia, ou marca antiga sem assinatura: copia de novo", async () => {
    await copy();
    await rm(path.join(copia, BACKUP_DIR), { recursive: true });
    let out = await copy();
    expect(parseCopyResult(out.stdout)).toMatchObject({ files: 7, reused: false });
    const marker = await readFile(path.join(copia, BACKUP_MARKER), "utf8");
    await writeFile(path.join(copia, BACKUP_MARKER), marker.replace(/assinatura=.*\n/, ""));
    out = await copy();
    expect(parseCopyResult(out.stdout)).toMatchObject({ reused: false });
    expect(await readFile(path.join(copia, BACKUP_MARKER), "utf8")).toMatch(/assinatura=/);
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

  it.skipIf(process.getuid?.() === 0)("falha na recópia de uma cópia guardada de outro momento apaga também a marca final antiga", async () => {
    await copy();
    await writeFile(path.join(origem, "data", "000124.sst"), "novo");
    await chmod(path.join(origem, "data", "000123.sst"), 0o000);
    const out = await copy();
    expect(out.code).toBe(3);
    // nenhuma marca pode sobrar apontando para uma cópia que não está lá
    expect(await readdir(copia)).toEqual([]);
  });

  it("origem inexistente: falha sem marca", async () => {
    const out = await sh(COPY_SCRIPT, copia, [path.join(root, "nao-existe"), "img"]);
    expect(out.code).toBe(3);
    expect(await readdir(copia)).not.toContain(BACKUP_MARKER);
  });
});
