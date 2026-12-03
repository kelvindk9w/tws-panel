/**
 * StalwartManager.upgradeIfNeeded — a troca do container da v0.11 para a imagem fixada, com a cópia dos dados antes.
 * Sem Docker: `run` e a entrega de arquivos são dublês; o que se confere é a ORDEM do que o painel pede ao daemon
 * (nada é parado antes de a imagem nova estar no disco e o espaço medido; nada é removido sem a cópia conferida).
 * Com Docker real: stalwart-upgrade.docker-real.test.ts.
 */
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

beforeEach(() => {
  vi.stubEnv("PAAS_LOG_MAX_SIZE", "");
  vi.stubEnv("PAAS_LOG_MAX_FILE", "");
});
afterEach(() => {
  vi.unstubAllEnvs();
});

type Result = { code: number; stdout: string; stderr: string };
const ok = (stdout = ""): Result => ({ code: 0, stdout, stderr: "" });
const fail = (stderr: string, stdout = ""): Result => ({ code: 1, stdout, stderr });

const calls: string[][] = [];
let responder: (args: string[]) => Result;

vi.mock("../src/exec.js", () => ({
  run: vi.fn(async (_file: string, args: string[]) => {
    calls.push(args);
    return responder(args);
  }),
}));
vi.mock("../src/container-files.js", async (importOriginal) => {
  const real = await importOriginal<typeof import("../src/container-files.js")>();
  return {
    ...real,
    copyFilesToContainer: vi.fn(async (container: string, dest: string) => {
      calls.push(["<cp>", container, dest]);
      return ok();
    }),
  };
});

const { StalwartManager, STALWART_IMAGE, StalwartUpgradePendingError, stalwartBackupPaths } = await import("../src/server.js");
const { STALWART_LEGACY_IMAGE_REF } = await import("@paas/core");

const GiB = 1024 * 1024 * 1024;

interface World {
  image: string | null;
  running: boolean;
  imagePresent: boolean;
  pull: Result;
  inspectError?: string;
  preflight: Result;
  copy: Result;
  markerAfterCopy: boolean;
  stop: Result;
  rm: Result;
  volumeCreate: Result;
  networkCreate: Result;
  create: Result;
  backupVolumeExists: boolean;
  backupMarker: boolean;
}

let world: World;

const preflightOut = (o: { existente?: number; bytes?: number; livre?: number } = {}) =>
  ok(`existente=${o.existente ?? 0}\narquivos=42\nbytes=${o.bytes ?? 100 * 1024 * 1024}\nlivre=${o.livre ?? 50 * GiB}\n`);

const HELPER = "paas-stalwart-copia";
const isHelper = (a: string[]) => a[0] === "run" && a.includes("--volumes-from");
/** Remoção do container do servidor (não a do auxiliar da cópia). */
const isServerRm = (a: string[]) => a[0] === "rm" && a[a.length - 1] === "paas-stalwart";
const isHelperRm = (a: string[]) => a[0] === "rm" && a[a.length - 1] === HELPER;
const script = (a: string[]) => a[a.indexOf("-c") + 1] ?? "";

function daemon(args: string[]): Result {
  const [cmd] = args;
  if (cmd === "inspect" && args[2] === "{{.Config.Image}}") {
    if (world.inspectError) return fail(world.inspectError);
    return world.image ? ok(`${world.image}\n`) : fail("Error: No such object: paas-stalwart");
  }
  if (cmd === "inspect" && args[2] === "{{.State.Running}}") return ok(`${world.running}\n`);
  if (cmd === "inspect" && (args[2] ?? "").includes("Networks")) {
    return ok(JSON.stringify({ "paas-mail-admin": { Aliases: ["paas-stalwart"] }, "paas-mail": { Aliases: ["paas-stalwart"] }, "paas-mailweb": { Aliases: ["paas-stalwart"] } }));
  }
  if (cmd === "image" && args[1] === "inspect") return world.imagePresent ? ok("sha256:x\n") : fail("No such image");
  if (cmd === "pull") return world.pull;
  if (cmd === "volume" && args[1] === "create") return world.volumeCreate;
  if (cmd === "volume" && args[1] === "inspect") return world.backupVolumeExists ? ok("[]") : fail("no such volume");
  if (cmd === "run" && script(args) === "test -f /copia/COPIA-COMPLETA" && !isHelper(args)) return world.backupMarker ? ok() : fail("");
  if (cmd === "network" && args[1] === "inspect") return fail("No such network");
  if (cmd === "network" && args[1] === "create") return world.networkCreate;
  if (isHelper(args)) {
    const s = script(args);
    if (s.includes("arquivos=$(find")) return world.preflight;
    if (s.startsWith("set -u")) return world.copy;
    if (s.startsWith("test -f")) return world.markerAfterCopy ? ok() : fail("");
  }
  if (cmd === "stop") {
    if (world.stop.code === 0) world.running = false;
    return world.stop;
  }
  if (cmd === "start") {
    world.running = true;
    return ok();
  }
  if (isHelperRm(args)) return fail(`Error response from daemon: No such container: ${HELPER}`);
  if (cmd === "rm") {
    if (world.rm.code === 0) world.image = null;
    return world.rm;
  }
  if (cmd === "create") {
    if (world.create.code === 0) world.image = args[args.length - 1]!;
    return world.create;
  }
  return ok();
}

let dir: string;
let configDir: string;
const ports = { smtp: 25, submission: 587, submissions: 465, imap: 143, imaps: 993, http: 8080 };
const manager = () => new StalwartManager({ configDir, hostname: "mail.exemplo.com", adminSecret: "s3gredo", ports });

const helperCalls = () => calls.filter(isHelper);
const idx = (pred: (a: string[]) => boolean) => calls.findIndex(pred);

beforeEach(async () => {
  dir = await mkdtemp(path.join(tmpdir(), "paas-stalwart-upgrade-mgr-"));
  configDir = path.join(dir, "stalwart");
  calls.length = 0;
  world = {
    image: STALWART_LEGACY_IMAGE_REF,
    running: true,
    imagePresent: true,
    pull: ok(),
    preflight: preflightOut(),
    copy: ok("origem=42 104857600\ncopia=42 104857600\n"),
    markerAfterCopy: true,
    stop: ok(),
    rm: ok(),
    volumeCreate: ok("paas_stalwart_data_copia_v0_11\n"),
    networkCreate: ok(),
    create: ok(),
    backupVolumeExists: true,
    backupMarker: true,
  };
  responder = daemon;
});

afterEach(async () => {
  await rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
});

describe("upgradeNeeded", () => {
  it("container na imagem antiga: precisa, e é a troca com cópia", async () => {
    expect(await manager().upgradeNeeded()).toEqual({ image: STALWART_LEGACY_IMAGE_REF, legacy: true });
  });

  it("já na imagem fixada, ou sem container: não precisa", async () => {
    world.image = STALWART_IMAGE;
    expect(await manager().upgradeNeeded()).toBeNull();
    world.image = null;
    expect(await manager().upgradeNeeded()).toBeNull();
  });

  it("outra imagem que não a antiga: troca sem cópia", async () => {
    world.image = "stalwartlabs/stalwart:v0.15.4";
    expect(await manager().upgradeNeeded()).toEqual({ image: "stalwartlabs/stalwart:v0.15.4", legacy: false });
  });

  it("erro do Docker que não seja 'não existe' sobe (sem saber a versão, não decide)", async () => {
    world.inspectError = "Cannot connect to the Docker daemon";
    await expect(manager().upgradeNeeded()).rejects.toThrow(/falha ao ler a versão/);
  });
});

describe("upgradeIfNeeded — caminho feliz", () => {
  it("baixa a imagem, mede, para, copia, confere a marca e só então recria o container na imagem nova", async () => {
    world.imagePresent = false;
    const out = await manager().upgradeIfNeeded();
    expect(out).toEqual({
      kind: "upgraded",
      from: STALWART_LEGACY_IMAGE_REF,
      backupVolume: "paas_stalwart_data_copia_v0_11",
      copied: { files: 42, bytes: 104857600, reused: false },
    });
    const pull = idx((a) => a[0] === "pull");
    const preflight = idx((a) => isHelper(a) && script(a).includes("arquivos=$(find"));
    const stop = idx((a) => a[0] === "stop");
    const copy = idx((a) => isHelper(a) && script(a).startsWith("set -u"));
    const check = idx((a) => isHelper(a) && script(a).startsWith("test -f"));
    const remove = idx(isServerRm);
    const create = idx((a) => a[0] === "create");
    expect(pull).toBeGreaterThan(-1);
    expect([pull, preflight, stop, copy, check, remove, create]).toEqual([...[pull, preflight, stop, copy, check, remove, create]].sort((x, y) => x - y));
    // volume da cópia com etiquetas do painel (a limpeza do Docker não o apaga)
    expect(calls.find((a) => a[0] === "volume")).toEqual(["volume", "create", "--label", "paas.managed=true", "--label", "paas.role=stalwart-backup", "paas_stalwart_data_copia_v0_11"]);
    // helper: imagem nova, sem rede, pasta antiga só para leitura, origem /opt/stalwart-mail
    for (const h of helperCalls()) {
      expect(h).toContain("--rm");
      // nome fixo: um auxiliar por vez; o que sobrou de uma tentativa interrompida é removido antes
      expect(h.slice(h.indexOf("--name"), h.indexOf("--name") + 2)).toEqual(["--name", HELPER]);
      expect(calls[calls.indexOf(h) - 1]).toEqual(["rm", "-f", HELPER]);
      expect(h.slice(h.indexOf("--network"), h.indexOf("--network") + 2)).toEqual(["--network", "none"]);
      expect(h).toContain("paas-stalwart:ro");
      expect(h).toContain("paas_stalwart_data_copia_v0_11:/copia");
      expect(h).toContain(STALWART_IMAGE);
    }
    const copyArgs = calls[copy]!;
    expect(copyArgs.slice(-3)).toEqual(["sh", "/opt/stalwart-mail", STALWART_LEGACY_IMAGE_REF]);
    // o novo: mesmo nome, volume de dados na pasta nova, imagem fixada
    const created = calls[create]!;
    expect(created).toContain("paas-stalwart");
    expect(created).toContain("paas_stalwart_data:/opt/stalwart/data");
    expect(created[created.length - 1]).toBe(STALWART_IMAGE);
    expect(calls.some((a) => a[0] === "<cp>" && a[2] === "/opt/stalwart")).toBe(true);
    expect(calls.filter((a) => a[0] === "start").length).toBe(1);
  });

  it("imagem nova já presente: não baixa de novo", async () => {
    await manager().upgradeIfNeeded();
    expect(calls.some((a) => a[0] === "pull")).toBe(false);
  });

  it("rodar de novo com uma cópia guardada antes: PARA o servidor e deixa o script conferir; igual aos dados de agora, aproveita", async () => {
    world.preflight = preflightOut({ existente: 100 * 1024 * 1024, livre: 512 * 1024 * 1024 });
    world.copy = ok("reaproveitada=1\norigem=42 104857600\ncopia=42 104857600\n");
    const out = await manager().upgradeIfNeeded();
    expect(out).toMatchObject({ kind: "upgraded", copied: { files: 42, reused: true }, backupVolume: "paas_stalwart_data_copia_v0_11" });
    // o servidor antigo nunca é removido rodando, nem com a cópia aproveitada
    const stop = idx((a) => a[0] === "stop");
    const copy = idx((a) => isHelper(a) && script(a).startsWith("set -u"));
    expect(stop).toBeGreaterThan(-1);
    expect(stop).toBeLessThan(copy);
    expect(copy).toBeLessThan(idx(isServerRm));
  });

  it("cópia guardada de outro momento: o script copia de novo (o painel não pula a cópia por causa da marca)", async () => {
    world.preflight = preflightOut({ existente: 90 * 1024 * 1024 });
    world.copy = ok("origem=42 104857600\ncopia=42 104857600\n");
    expect(await manager().upgradeIfNeeded()).toMatchObject({ kind: "upgraded", copied: { reused: false } });
    expect(helperCalls().some((a) => script(a).startsWith("set -u"))).toBe(true);
  });

  it("o espaço da cópia guardada antes conta como disponível (a recópia a apaga antes)", async () => {
    world.preflight = preflightOut({ bytes: 4 * GiB, livre: 1 * GiB, existente: 4 * GiB });
    expect(await manager().upgradeIfNeeded()).toMatchObject({ kind: "upgraded" });
  });

  it("depois de trocado, uma segunda chamada não faz nada", async () => {
    await manager().upgradeIfNeeded();
    calls.length = 0;
    expect(await manager().upgradeIfNeeded()).toEqual({ kind: "current" });
    expect(calls.map((a) => a[0])).toEqual(["inspect"]);
  });

  it("duas chamadas ao mesmo tempo: uma troca, a outra vê a versão nova", async () => {
    const [a, b] = await Promise.all([manager().upgradeIfNeeded(), manager().upgradeIfNeeded()]);
    expect([a.kind, b.kind].sort()).toEqual(["current", "upgraded"]);
    expect(calls.filter((c) => c[0] === "create").length).toBe(1);
  });

  it("sem container: nada a trocar (o start() cria já na versão nova)", async () => {
    world.image = null;
    expect(await manager().upgradeIfNeeded()).toEqual({ kind: "missing" });
    expect(calls.map((a) => a[0])).toEqual(["inspect"]);
  });

  it("de outra imagem que não a antiga: troca sem cópia", async () => {
    world.image = "stalwartlabs/stalwart:v0.15.4";
    expect(await manager().upgradeIfNeeded()).toMatchObject({ kind: "upgraded", backupVolume: null, copied: null });
    expect(helperCalls()).toEqual([]);
    expect(idx((a) => a[0] === "stop")).toBeLessThan(idx(isServerRm));
  });
});

describe("upgradeIfNeeded — bloqueios: o servidor antigo continua como estava", () => {
  const untouched = () => {
    expect(calls.some((a) => isServerRm(a) || a[0] === "create")).toBe(false);
    expect(world.image).toBe(STALWART_LEGACY_IMAGE_REF);
  };

  it("não deu para ler a versão", async () => {
    world.inspectError = "permission denied";
    expect(await manager().upgradeIfNeeded()).toMatchObject({ kind: "blocked", reason: "inspect_failed" });
    untouched();
  });

  it("sem internet para baixar a imagem nova: nada é parado", async () => {
    world.imagePresent = false;
    world.pull = fail("dial tcp: lookup registry-1.docker.io: no such host");
    const out = await manager().upgradeIfNeeded();
    expect(out).toMatchObject({ kind: "blocked", reason: "pull_failed" });
    expect((out as { detail: string }).detail).toContain("no such host");
    expect(calls.some((a) => a[0] === "stop")).toBe(false);
    untouched();
  });

  it("disco sem espaço para a cópia (com folga): não para o servidor", async () => {
    world.preflight = preflightOut({ bytes: 4 * GiB, livre: 4 * GiB });
    const out = await manager().upgradeIfNeeded();
    expect(out).toMatchObject({ kind: "blocked", reason: "no_space" });
    expect((out as { detail: string }).detail).toMatch(/precisa de 4\.4 GiB livres.*há 4\.0 GiB/);
    expect(calls.some((a) => a[0] === "stop")).toBe(false);
    untouched();
  });

  it("medição com resposta estranha ou erro: não copia", async () => {
    world.preflight = ok("lixo");
    expect(await manager().upgradeIfNeeded()).toMatchObject({ kind: "blocked", reason: "copy_failed", detail: expect.stringContaining("resposta inesperada") });
    world.preflight = fail("sh: find: not found");
    expect(await manager().upgradeIfNeeded()).toMatchObject({ kind: "blocked", reason: "copy_failed", detail: expect.stringContaining("find: not found") });
    expect(calls.some((a) => a[0] === "stop")).toBe(false);
    untouched();
  });

  it("não deu para criar o volume da cópia", async () => {
    world.volumeCreate = fail("no space left on device");
    expect(await manager().upgradeIfNeeded()).toMatchObject({ kind: "blocked", reason: "copy_failed" });
    untouched();
  });

  it("não deu para parar o servidor antigo", async () => {
    world.stop = fail("timeout");
    expect(await manager().upgradeIfNeeded()).toMatchObject({ kind: "blocked", reason: "copy_failed", detail: expect.stringContaining("parar") });
    untouched();
  });

  it("cópia falhou no meio (disco encheu): o servidor antigo volta a rodar e o motivo chega à página", async () => {
    world.copy = { code: 3, stdout: "", stderr: "cp: error writing: No space left on device\na cópia falhou (disco cheio ou erro de leitura)\n" };
    const out = await manager().upgradeIfNeeded();
    expect(out).toMatchObject({ kind: "blocked", reason: "copy_failed", detail: "a cópia falhou (disco cheio ou erro de leitura)" });
    expect(world.running).toBe(true);
    expect(calls.filter((a) => a[0] === "start")).toEqual([["start", "paas-stalwart"]]);
    untouched();
  });

  it("cópia que não confere com a origem: não troca", async () => {
    world.copy = ok("origem=42 100\ncopia=41 100\n");
    expect(await manager().upgradeIfNeeded()).toMatchObject({ kind: "blocked", reason: "copy_failed" });
    expect(world.running).toBe(true);
    untouched();
  });

  it("marca ausente depois da cópia: não troca", async () => {
    world.markerAfterCopy = false;
    expect(await manager().upgradeIfNeeded()).toMatchObject({ kind: "blocked", reason: "copy_failed" });
    untouched();
  });

  it("servidor que estava parado continua parado depois de uma cópia que falhou", async () => {
    world.running = false;
    world.copy = { code: 3, stdout: "", stderr: "" };
    expect(await manager().upgradeIfNeeded()).toMatchObject({ kind: "blocked", reason: "copy_failed", detail: "resposta inesperada" });
    expect(calls.some((a) => a[0] === "start")).toBe(false);
  });

  describe("servidor parado + Iniciar (ou troca interrompida, startOld): em QUALQUER bloqueio a versão anterior fica rodando", () => {
    const blocks: Array<[string, () => void]> = [
      ["não deu para ler a versão", () => void (world.inspectError = "permission denied")],
      ["sem internet para baixar a imagem nova", () => {
        world.imagePresent = false;
        world.pull = fail("no such host");
      }],
      ["medição que falhou", () => void (world.preflight = fail("find: not found"))],
      ["sem espaço", () => void (world.preflight = preflightOut({ bytes: 4 * GiB, livre: 1 * GiB }))],
      ["não deu para criar o volume da cópia", () => void (world.volumeCreate = fail("no space left on device"))],
      ["não deu para parar", () => void (world.stop = fail("timeout"))],
      ["cópia que falhou", () => void (world.copy = { code: 3, stdout: "", stderr: "a cópia falhou (disco cheio ou erro de leitura)\n" })],
      ["marca ausente depois da cópia", () => void (world.markerAfterCopy = false)],
      ["remoção do antigo que falhou", () => void (world.rm = fail("busy"))],
      ["rede que não deu para criar", () => void (world.networkCreate = fail("pool overlaps"))],
    ];
    for (const [name, arrange] of blocks) {
      it(name, async () => {
        world.running = false;
        arrange();
        expect(await manager().upgradeIfNeeded({ startOld: true })).toMatchObject({ kind: "blocked" });
        expect(calls.at(-1)).toEqual(["start", "paas-stalwart"]);
        expect(world.running).toBe(true);
        expect(calls.some((a) => isServerRm(a) && world.rm.code === 0)).toBe(false);
        expect(calls.some((a) => a[0] === "create")).toBe(false);
      });
    }

    it("sem startOld, o servidor parado de propósito continua parado (ex.: sem internet)", async () => {
      world.running = false;
      world.imagePresent = false;
      world.pull = fail("no such host");
      expect(await manager().upgradeIfNeeded()).toMatchObject({ kind: "blocked", reason: "pull_failed" });
      expect(calls.some((a) => a[0] === "start")).toBe(false);
    });

    it("servidor rodando e sem internet: continua rodando (o start só confirma)", async () => {
      world.imagePresent = false;
      world.pull = fail("no such host");
      await manager().upgradeIfNeeded();
      expect(world.running).toBe(true);
    });
  });

  it("auxiliar da cópia que estourou o prazo ou falhou é removido (não segue copiando junto com a próxima tentativa)", async () => {
    world.copy = { code: 143, stdout: "", stderr: "" };
    await manager().upgradeIfNeeded();
    const copy = idx((a) => isHelper(a) && script(a).startsWith("set -u"));
    expect(calls[copy + 1]).toEqual(["rm", "-f", HELPER]);
  });
});

describe("upgradeIfNeeded — falha na troca do container", () => {
  it("não deu para remover o container antigo: swap_failed, o antigo volta a rodar e nada é criado", async () => {
    world.rm = fail("device or resource busy");
    const out = await manager().upgradeIfNeeded();
    expect(out).toMatchObject({ kind: "blocked", reason: "swap_failed", detail: expect.stringContaining("device or resource busy"), backupVolume: "paas_stalwart_data_copia_v0_11" });
    expect(world.running).toBe(true);
    expect(idx(isServerRm)).toBeLessThan(idx((a) => a[0] === "start"));
    expect(calls.some((a) => a[0] === "create")).toBe(false);
  });

  it("não deu para criar a rede ou gravar a configuração: swap_failed antes de remover o antigo, que volta a rodar", async () => {
    world.networkCreate = fail("pool overlaps");
    expect(await manager().upgradeIfNeeded()).toMatchObject({ kind: "blocked", reason: "swap_failed", detail: expect.stringContaining("pool overlaps") });
    expect(calls.some(isServerRm)).toBe(false);
    expect(world.running).toBe(true);

    calls.length = 0;
    world.networkCreate = ok();
    configDir = path.join(dir, "arquivo-no-lugar-da-pasta");
    await writeFile(configDir, "x");
    expect(await manager().upgradeIfNeeded()).toMatchObject({ kind: "blocked", reason: "swap_failed" });
    expect(calls.some(isServerRm)).toBe(false);
    expect(world.image).toBe(STALWART_LEGACY_IMAGE_REF);
  });

  it("servidor que estava parado (e sem troca interrompida) continua parado depois de uma troca que falhou", async () => {
    world.running = false;
    world.rm = fail("busy");
    expect(await manager().upgradeIfNeeded()).toMatchObject({ kind: "blocked", reason: "swap_failed" });
    expect(calls.some((a) => a[0] === "start")).toBe(false);
  });

  it("depois de remover o antigo, a criação do novo falhou: sobe como erro (quem chama registra a partida como falha)", async () => {
    world.create = fail("port is already allocated");
    await expect(manager().upgradeIfNeeded()).rejects.toThrow(/falha ao criar paas-stalwart/);
  });

  it("de outra imagem que não a antiga, a troca que falha também religa a anterior", async () => {
    world.image = "stalwartlabs/stalwart:v0.15.4";
    world.rm = fail("busy");
    expect(await manager().upgradeIfNeeded()).toMatchObject({ kind: "blocked", reason: "swap_failed" });
    expect(world.running).toBe(true);
  });
});

describe("nada grava a configuração nova num container de outra versão", () => {
  it("start() e applyTls() recusam enquanto a troca não acontece", async () => {
    await expect(manager().start()).rejects.toBeInstanceOf(StalwartUpgradePendingError);
    await expect(manager().applyTls({ restart: true })).rejects.toThrow(/outra versão|atualiza/i);
    expect(calls.some((a) => a[0] === "<cp>" || a[0] === "rm" || a[0] === "restart")).toBe(false);
  });
});

describe("configUsesCurrentLayout — config.toml restaurado de um backup da versão anterior", () => {
  const withConfig = (content: Result) => {
    responder = (a) => (a[0] === "exec" ? content : daemon(a));
  };

  it("config da versão atual (dados em /opt/stalwart/data): true", async () => {
    world.image = STALWART_IMAGE;
    withConfig(ok('[store.rocksdb]\npath = "/opt/stalwart/data"\n'));
    expect(await manager().configUsesCurrentLayout()).toBe(true);
    expect(calls.find((a) => a[0] === "exec")).toEqual(["exec", "paas-stalwart", "cat", "/opt/stalwart/etc/config.toml"]);
  });

  it("config da v0.11 (dados em /opt/stalwart-mail/data): false", async () => {
    world.image = STALWART_IMAGE;
    withConfig(ok('path = "/opt/stalwart-mail/data"\n'));
    expect(await manager().configUsesCurrentLayout()).toBe(false);
  });

  it("não dá para saber: container de outra imagem, ausente, parado ou Docker com erro", async () => {
    withConfig(ok('path = "/opt/stalwart/data"\n'));
    expect(await manager().configUsesCurrentLayout()).toBeNull();
    world.image = null;
    expect(await manager().configUsesCurrentLayout()).toBeNull();
    world.image = STALWART_IMAGE;
    withConfig(fail("container is not running"));
    expect(await manager().configUsesCurrentLayout()).toBeNull();
    world.inspectError = "daemon fora";
    expect(await manager().configUsesCurrentLayout()).toBeNull();
  });
});

describe("stalwartBackupPaths — pastas que o backup do e-mail lê no container que existe agora", () => {
  it("troca pendente (container ainda na imagem antiga): /opt/stalwart-mail", async () => {
    expect(await stalwartBackupPaths("paas-stalwart")).toEqual({ dataPath: "/opt/stalwart-mail/data", etcPath: "/opt/stalwart-mail/etc" });
    expect(calls).toEqual([["inspect", "-f", "{{.Config.Image}}", "paas-stalwart"]]);
  });

  it("versão nova, container ausente ou Docker com erro: as pastas desta versão", async () => {
    const current = { dataPath: "/opt/stalwart/data", etcPath: "/opt/stalwart/etc" };
    world.image = STALWART_IMAGE;
    expect(await stalwartBackupPaths("paas-stalwart")).toEqual(current);
    world.image = null;
    expect(await stalwartBackupPaths("paas-stalwart")).toEqual(current);
    world.inspectError = "daemon fora";
    expect(await stalwartBackupPaths("paas-stalwart")).toEqual(current);
  });
});

describe("backupComplete — a cópia do Stalwart antigo está completa? (retomada sem container)", () => {
  it("volume com a marca: sim; sem a marca: não", async () => {
    expect(await manager().backupComplete()).toBe(true);
    const check = calls.find((a) => a[0] === "run")!;
    expect(check).toEqual(expect.arrayContaining(["--network", "none", "paas_stalwart_data_copia_v0_11:/copia:ro", STALWART_IMAGE]));
    world.backupMarker = false;
    expect(await manager().backupComplete()).toBe(false);
  });

  it("volume que não existe: não, e não roda nada (o docker run criaria o volume vazio)", async () => {
    world.backupVolumeExists = false;
    expect(await manager().backupComplete()).toBe(false);
    expect(calls.some((a) => a[0] === "run")).toBe(false);
  });

  it("nome do volume da cópia derivado do volume de dados", () => {
    expect(manager().backupVolume()).toBe("paas_stalwart_data_copia_v0_11");
    expect(new StalwartManager({ configDir, hostname: "h", adminSecret: "s", ports, dataVolume: "outro_data" }).backupVolume()).toBe("outro_data_copia_v0_11");
  });
});
