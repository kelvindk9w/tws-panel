/**
 * backup-cancelar.test.ts — "Cancelar backup" em cada etapa, com Docker, 7-Zip, tar e armazenamento de mentira que
 * RECEBEM o sinal: cada passo pode ser segurado no meio (como um dump ou um envio longo) e só termina quando o
 * cancelamento o interrompe. O teste confere o resultado: a situação "cancelado", quem recebeu o sinal, o que ficou
 * na VPS e no armazenamento, a pasta temporária vazia, o e-mail religado, a fila andando, nenhum aviso de falha e a
 * auditoria. Sem Docker real e sem rede.
 */
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readFile, readdir, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { BACKUP_ROOT_FOLDER, backupCancellable, nextBackupProgress, type BackupRecord, type Project } from "@paas/core";
import { ArchiveError } from "../src/services/backup-archive.js";
import type { ContainerInspect } from "../src/services/backup-detect.js";
import { DATABASE_LIST_MARK } from "../src/services/backup-detect.js";
import type { BackupDocker, ProjectContainer } from "../src/services/backup-docker.js";
import { StorageError, type BackupStorage, type StoredObject } from "../src/services/backup-s3.js";
import { BackupService, projectTargetId, type Archiver, type BackupServiceOptions } from "../src/services/backup-service.js";
import type { NotificationEvent } from "../src/services/notification-service.js";
import { databaseListOutput } from "./helpers/database-list.js";
import { fakeZstdBytes } from "./helpers/fake-zstd.js";
import { removeDir } from "./helpers/tmp.js";

// ---------------------------------------------------------------------------
// Portão: segura um passo no meio até o cancelamento (ou até o teste soltar)
// ---------------------------------------------------------------------------

class Gate {
  /** Cada passo que passou por aqui, na ordem. */
  log: string[] = [];
  /** Passos interrompidos pelo sinal do cancelamento. */
  received: string[] = [];
  /** Passos segurados que NÃO receberam sinal (não deviam existir: o teste os confere). */
  unsignalled: string[] = [];
  private pred: ((op: string) => boolean) | null = null;
  private manual = false;
  private onReached: (op: string) => void = () => undefined;
  private release: () => void = () => undefined;
  reached: Promise<string> = new Promise(() => undefined);

  /** Segura o próximo passo que bater: "signal" = até o cancelamento; "manual" = até `free()`. */
  arm(pred: (op: string) => boolean, mode: "signal" | "manual" = "signal"): void {
    this.pred = pred;
    this.manual = mode === "manual";
    this.reached = new Promise((resolve) => (this.onReached = resolve));
  }

  free(): void {
    this.release();
  }

  async pass(op: string, signal?: AbortSignal): Promise<void> {
    this.log.push(op);
    if (!this.pred?.(op)) return;
    this.pred = null;
    if (this.manual) {
      const held = new Promise<void>((resolve) => (this.release = resolve));
      this.onReached(op);
      return held;
    }
    if (!signal) {
      this.unsignalled.push(op);
      this.onReached(op);
      return;
    }
    const held = new Promise<void>((_, reject) => {
      const stop = (): void => {
        this.received.push(op);
        reject(new Error(`${op}: interrompido`));
      };
      if (signal.aborted) stop();
      else signal.addEventListener("abort", stop, { once: true });
    });
    this.onReached(op);
    return held;
  }
}

let gate: Gate;

// ---------------------------------------------------------------------------
// Dublês
// ---------------------------------------------------------------------------

class SignalArchiver implements Archiver {
  async available() {
    return true;
  }
  async create(archive: string, inputs: string[], opts: { password?: string | null; signal?: AbortSignal }) {
    await gate.pass(`create ${opts.password ? "externo" : "local"}`, opts.signal);
    await writeFile(archive, JSON.stringify({ password: opts.password ?? null, inputs: inputs.map((i) => path.basename(i)) }));
  }
  async test(archive: string, password: string | null, signal?: AbortSignal) {
    await gate.pass("test", signal);
    const raw = JSON.parse(await readFile(archive, "utf8")) as { password: string | null };
    if (raw.password !== password) throw new ArchiveError("A senha não abre este backup.", "wrong_password");
  }
  async extract() {
    throw new Error("não usado aqui");
  }
  async list() {
    return [];
  }
  async listTar() {
    return 1;
  }
}

class SignalStorage implements BackupStorage {
  objects = new Map<string, Buffer>();
  removed: string[] = [];
  /** Grava o objeto ANTES de segurar o envio: o servidor completou, mas a resposta não chegou (corrida). */
  storeBeforeHold = false;
  async test() {}
  async upload(key: string, file: string, opts?: { onBytes?: (sent: number) => void; signal?: AbortSignal }) {
    const data = await readFile(file);
    if (this.storeBeforeHold) this.objects.set(key, data);
    await gate.pass(`upload ${key.split("/").pop()}`, opts?.signal);
    this.objects.set(key, data);
    opts?.onBytes?.(data.length);
  }
  async download(key: string, file: string, opts?: { signal?: AbortSignal }) {
    await gate.pass(`download ${key.split("/").pop()}`, opts?.signal);
    const obj = this.objects.get(key);
    if (!obj) throw new StorageError("Arquivo não encontrado no armazenamento.", "not_found");
    await writeFile(file, obj);
  }
  async list(prefix: string): Promise<StoredObject[]> {
    return [...this.objects.keys()]
      .filter((k) => k.startsWith(prefix) && !k.slice(prefix.length).includes("/"))
      .sort()
      .map((key) => ({ key, size: this.objects.get(key)!.length, lastModified: null }));
  }
  async listFolders() {
    return [];
  }
  async remove(key: string) {
    await gate.pass(`remove ${key.split("/").pop()}`);
    this.removed.push(key);
    this.objects.delete(key);
  }
  describe() {
    return "fake";
  }
}

class SignalDocker implements BackupDocker {
  calls: string[] = [];
  /** O id do backup que cada dump recebeu (a marca TWS_BACKUP_JOB). */
  jobs: Array<string | undefined> = [];
  containers: ProjectContainer[] = [
    { id: "c-db", name: "paas-loja-db-1", service: "db", running: true },
    { id: "c-web", name: "paas-loja-web-1", service: "web", running: true },
  ];
  states: Record<string, { exists: boolean; running: boolean }> = {
    "paas-stalwart": { exists: true, running: true },
    "paas-webmail": { exists: true, running: true },
    "paas-caddy": { exists: true, running: true },
  };
  async projectContainers() {
    return this.containers;
  }
  async inspect(ids: string[]): Promise<ContainerInspect[]> {
    const all: Record<string, ContainerInspect> = {
      "c-db": {
        Name: "/paas-loja-db-1",
        Config: { Image: "postgres:16", Env: ["POSTGRES_USER=app", "POSTGRES_PASSWORD=x"], Labels: { "com.docker.compose.service": "db" } },
        Mounts: [{ Type: "volume", Name: "paas-loja_pg", Source: "/x", Destination: "/var/lib/postgresql/data" }],
        State: { Running: true },
      },
      "c-web": {
        Name: "/paas-loja-web-1",
        Config: { Image: "paas-loja-web", Env: [], Labels: { "com.docker.compose.service": "web" } },
        Mounts: [{ Type: "volume", Name: "paas-loja_uploads", Source: "/x", Destination: "/app/uploads" }],
        State: { Running: true },
      },
    };
    return ids.map((id) => all[id]!).filter(Boolean);
  }
  async diff() {
    return "";
  }
  async sizes(items: Array<{ id: string }>) {
    return { sizes: Object.fromEntries(items.map((i) => [i.id, 1000])), files: new Set<string>() };
  }
  async execToFile(container: string, script: string, args: string[], outFile: string, opts?: { compress?: string; signal?: AbortSignal; job?: string }) {
    const what = script.includes("globals-only") ? "papeis" : args.join(",") || "tudo";
    this.calls.push(`dump ${container} ${what}`);
    this.jobs.push(opts?.job);
    await gate.pass(`dump ${container} ${what}`, opts?.signal);
    const content = `dump ${container} ${what}`;
    await writeFile(outFile, opts?.compress ? fakeZstdBytes(content) : content);
    return { stderr: "", rawBytes: content.length };
  }
  async execCapture(container: string, script: string): Promise<string> {
    if (script.includes(DATABASE_LIST_MARK)) return databaseListOutput(["app"]);
    if (script.includes("SAVE")) {
      this.calls.push(`save ${container}`);
      return "OK\n";
    }
    return "";
  }
  async execFromFile() {
    return { stderr: "" };
  }
  async copyOut(container: string, p: string, outFile: string, opts?: { onBytes?: (n: number) => void; signal?: AbortSignal }) {
    this.calls.push(`copy ${container} ${p}`);
    await gate.pass(`copy ${container} ${p}`, opts?.signal);
    await writeFile(outFile, `tar ${container} ${p}`);
    opts?.onBytes?.(10);
  }
  async copyIn() {}
  async restorePath() {}
  async restoreVolume() {}
  async mergeVolume() {}
  async state(container: string) {
    return this.states[container] ?? { exists: false, running: false };
  }
  async stop(container: string) {
    this.calls.push(`stop ${container}`);
    // o stop não recebe o sinal: se segurado, só termina quando o teste soltar
    await gate.pass(`stop ${container}`);
  }
  async start(container: string) {
    this.calls.push(`start ${container}`);
  }
  async runSandbox() {
    throw new Error("não usado aqui");
  }
  async removeSandbox() {
    return true;
  }
  async listSandboxes() {
    return [];
  }
}

// ---------------------------------------------------------------------------
// Montagem
// ---------------------------------------------------------------------------

let dir: string;
let now: number;
let docker: SignalDocker;
let storage: SignalStorage;
let notices: NotificationEvent[];
let audits: Array<{ action: string; detail: string; actor?: string }>;
let projects: Project[];
let holdCalls: number;
let holdBusy: boolean;
let released: number;
let service: BackupService;

function project(partial: Partial<Project> = {}): Project {
  return {
    id: "p1",
    name: "Loja",
    slug: "loja",
    ingestMode: "git",
    source: "https://github.com/x/loja.git",
    branch: null,
    domain: "loja.example.com",
    websocket: false,
    detection: null,
    proxyService: null,
    proxyPort: null,
    createdAt: "2026-10-01T00:00:00Z",
    updatedAt: "2026-10-01T00:00:00Z",
    lastDeployAt: "2026-10-01T00:00:00Z",
    lastDeployStatus: "success",
    deployedBranch: null,
    deployedSource: null,
    ...partial,
  };
}

function build(overrides: Partial<BackupServiceOptions> = {}): BackupService {
  return new BackupService({
    dataDir: dir,
    projectsDir: path.join(dir, "projects"),
    docker,
    archiver: new SignalArchiver(),
    storage: () => storage,
    projects: {
      list: async () => projects,
      get: async (id) => projects.find((p) => p.id === id || p.slug === id) ?? null,
      srcDir: (p) => path.join(dir, "projects", p.slug, "src"),
      redeploy: async () => undefined,
      hold: async () => {
        holdCalls++;
        if (holdBusy) throw Object.assign(new Error("O projeto está em deploy."), { code: "deploy_in_progress" });
        return () => void released++;
      },
    },
    mail: {
      container: "paas-stalwart",
      volume: "paas_stalwart_data",
      dataPath: "/opt/stalwart/data",
      etcPath: "/opt/stalwart/etc",
      webmailContainer: "paas-webmail",
      webmailVolume: "paas_webmail_data",
      webmailPath: "/var/roundcube",
    },
    caddy: { container: "paas-caddy", volume: "paas_caddy_data", dataPath: "/data" },
    verifyLogin: async () => true,
    notify: (e) => notices.push(e),
    audit: { record: async (e) => void audits.push(e) },
    log: () => undefined,
    now: () => now,
    statfs: async () => ({ bavail: 50 * 1024 ** 3, bsize: 1, blocks: 100 * 1024 ** 3 }),
    readyDelayMs: 1,
    holdPollMs: 5,
    holdWaitMs: 60_000,
    restoreCheckDefaultEnabled: false,
    tar: {
      create: async (_parent, name, out, signal) => {
        await gate.pass(`tar ${name}`, signal);
        await writeFile(out, `codigo ${name}`);
      },
      extract: async () => undefined,
    },
    ...overrides,
  });
}

beforeEach(async () => {
  dir = await mkdtemp(path.join(tmpdir(), "paas-backup-cancelar-"));
  now = new Date(2026, 9, 14, 10, 0).getTime();
  gate = new Gate();
  docker = new SignalDocker();
  storage = new SignalStorage();
  notices = [];
  audits = [];
  projects = [project()];
  holdCalls = 0;
  holdBusy = false;
  released = 0;
  await writeFile(path.join(dir, "users.json"), '{"users":[]}');
  service = build();
});

afterEach(async () => {
  gate.free();
  await service.idle();
  await service.flush();
  await removeDir(dir);
});

const DEST = {
  provider: "r2" as const,
  endpoint: "https://abc.r2.cloudflarestorage.com",
  region: "",
  bucket: "meus-backups",
  accessKeyId: "AKIAEXEMPLO1234",
  secretAccessKey: "chave-secreta-do-r2",
};
const PW = "cavalo-azul-janela-trigo-mesa-41";

async function connect(withPassword = true): Promise<void> {
  await service.setDestination(DEST, "admin");
  if (withPassword) await service.setPassword(PW, true, "admin");
}

const P1 = projectTargetId("p1");

async function localCopies(folder = "loja"): Promise<string[]> {
  const d = path.join(dir, "backups", folder);
  return existsSync(d) ? (await readdir(d)).sort() : [];
}

/** Cópias externas de uma pasta (o arquivinho da senha em _verificacao/ não conta). */
function remoteOf(folder: string): string[] {
  return [...storage.objects.keys()].filter((k) => k.startsWith(`${BACKUP_ROOT_FOLDER}/${folder}/`));
}

async function tempLeft(): Promise<string[]> {
  const d = path.join(dir, "backups", ".tmp");
  return existsSync(d) ? readdir(d) : [];
}

/** Começa o backup, espera ele chegar no passo segurado e devolve o registro. */
async function startAndReach(pred: (op: string) => boolean, target = P1): Promise<BackupRecord> {
  gate.arm(pred);
  gate.log = []; // só os passos deste backup (conectar o armazenamento e a senha também passam por aqui)
  const r = await service.runNow(target, "operador");
  // terminou sem passar pelo passo esperado: o erro mostra onde parou (em vez de esperar o prazo do teste)
  const first = await Promise.race([gate.reached.then(() => "reached"), service.idle().then(() => "idle")]);
  if (first === "idle") {
    const rec = await service.record(r.id);
    throw new Error(`o backup terminou sem chegar ao passo (${rec.status}: ${rec.error ?? ""}; passos: ${gate.log.join(" | ")})`);
  }
  return r;
}

/** Cancela, espera a fila esvaziar e devolve o registro final. */
async function cancelAndFinish(id: string): Promise<{ answer: BackupRecord; done: BackupRecord }> {
  // a resposta exatamente como o serviço a devolve à rota: tem de ser uma foto do pedido, que não muda depois
  // (sem copiar aqui: uma cópia no teste esconderia o registro vivo sendo devolvido)
  const answer = await service.cancel(id, "operador");
  await service.idle();
  return { answer, done: await service.record(id) };
}

/** O resultado comum de todo cancelamento: sem alerta de falha, auditado, sem progresso nem etapa e sem temporários. */
async function expectCleanCancel(done: BackupRecord): Promise<void> {
  expect(done.status).toBe("cancelled");
  expect(done.error).toBeNull();
  expect(done.finishedAt).not.toBeNull();
  expect(done.progress).toBeUndefined();
  expect(done.stage).toBeUndefined();
  expect(notices.filter((n) => n.kind === "backup_failed")).toEqual([]);
  expect(audits.filter((a) => a.action === "backups.cancel")).toHaveLength(1);
  expect(audits.find((a) => a.action === "backups.cancel")!.actor).toBe("operador");
  expect(await tempLeft()).toEqual([]);
  expect(gate.unsignalled).toEqual([]);
  expect(done.steps.at(-1)?.label).toMatch(/^Cancelado por operador: /);
}

// ---------------------------------------------------------------------------
// Testes
// ---------------------------------------------------------------------------

describe("cancelar na fila", () => {
  it("o backup na fila sai dela (nada feito); o que está rodando segue e termina", async () => {
    gate.arm((op) => op.startsWith("dump c-db app"), "manual");
    const running = await service.runNow(P1, "operador");
    await gate.reached;
    const queued = await service.runNow("panel", "operador");
    expect(queued.status).toBe("queued");
    expect(backupCancellable(queued)).toBe(true);
    const answer = await service.cancel(queued.id, "operador");
    expect(answer).toMatchObject({ status: "cancelled", cancel: { stage: "queued", by: "operador", localKept: false } });
    expect(answer.finishedAt).not.toBeNull();
    expect((await service.status()).queued).toEqual([]);
    // o que rodava não foi tocado: segue e termina bem
    gate.free();
    await service.idle();
    expect((await service.record(running.id)).status).toBe("success");
    // nada do painel foi feito
    expect(await localCopies("_painel")).toEqual([]);
    expect(gate.log.some((op) => op.includes("paas-caddy"))).toBe(false);
    expect(notices.filter((n) => n.kind === "backup_failed")).toEqual([]);
    expect(audits.filter((a) => a.action === "backups.cancel").map((a) => a.detail)).toEqual(["Backup de Painel cancelado na fila."]);
  });

  it("cancelado na fila, o próximo da fila começa e termina (a fila anda)", async () => {
    gate.arm((op) => op.startsWith("dump c-db app"), "manual");
    const first = await service.runNow(P1, "operador");
    await gate.reached;
    const panel = await service.runNow("panel", "operador");
    const email = await service.runNow("email", "operador");
    await service.cancel(panel.id, "operador");
    gate.free();
    await service.idle();
    expect((await service.record(first.id)).status).toBe("success");
    expect((await service.record(panel.id)).status).toBe("cancelled");
    expect((await service.record(email.id)).status).toBe("success");
    expect(await localCopies("_email")).toHaveLength(1);
  });
});

describe("cancelar em cada etapa", () => {
  it("esperando o deploy: para de esperar, a reserva do projeto nunca é feita e nada é copiado", async () => {
    holdBusy = true;
    const r = await service.runNow(P1, "operador");
    // espera a primeira tentativa de reserva virar "esperando o deploy" (prazo folgado: não depende da velocidade da máquina)
    await vi.waitFor(async () => expect((await service.record(r.id)).stage).toBe("waiting_deploy"), { timeout: 10_000, interval: 5 });
    const { answer, done } = await cancelAndFinish(r.id);
    expect(answer.cancel).toMatchObject({ stage: "waiting_deploy" });
    await expectCleanCancel(done);
    expect(released).toBe(0);
    expect(docker.calls).toEqual([]);
    expect(await localCopies()).toEqual([]);
  });

  it("conferências: para entre um passo e outro (a reserva do projeto é solta)", async () => {
    // o statfs da conferência de espaço fica segurado até o teste soltar (não recebe sinal: é um passo curto)
    let freeSpace: () => void = () => undefined;
    const reachedSpace = new Promise<void>((reach) => {
      service = build({
        statfs: async () => {
          reach();
          await new Promise<void>((res) => (freeSpace = res));
          return { bavail: 50 * 1024 ** 3, bsize: 1, blocks: 100 * 1024 ** 3 };
        },
      });
    });
    const r = await service.runNow(P1, "operador");
    await reachedSpace;
    expect((await service.record(r.id)).stage).toBe("checks");
    const answer = await service.cancel(r.id, "operador");
    freeSpace();
    await service.idle();
    const done = await service.record(r.id);
    expect(answer.cancel).toMatchObject({ stage: "checks" });
    await expectCleanCancel(done);
    expect(released).toBe(1);
    expect(docker.calls).toEqual([]);
    expect(await localCopies()).toEqual([]);
  });

  it("dump: o dump recebe o sinal e a marca do backup; o banco não é tocado; nada novo na VPS; a pasta temporária some", async () => {
    await connect();
    const r = await startAndReach((op) => op.startsWith("dump c-db app"));
    expect((await service.record(r.id)).stage).toBe("dump");
    const { answer, done } = await cancelAndFinish(r.id);
    expect(answer).toMatchObject({ status: "running", cancel: { stage: "dump", localKept: false } });
    expect(backupCancellable(answer)).toBe(false);
    await expectCleanCancel(done);
    expect(gate.received).toEqual(["dump c-db app"]);
    // os dumps rodaram marcados com o id do backup (o "Cancelar" encerra o processo dentro do container por ela)
    expect(docker.jobs.every((j) => j === r.id)).toBe(true);
    expect(docker.jobs.length).toBeGreaterThan(0);
    // nada depois do dump: nem cópia de volume, nem .7z, nem envio
    expect(gate.log.some((op) => op.startsWith("copy") || op.startsWith("create") || op.startsWith("upload"))).toBe(false);
    expect(await localCopies()).toEqual([]);
    expect(remoteOf("loja")).toEqual([]);
    expect(done.local).toBe(false);
    expect(released).toBe(1);
    expect(done.steps.at(-1)!.label).toBe("Cancelado por operador: nada novo foi gravado; as cópias anteriores continuam");
    expect(done.steps.some((s) => s.status === "skipped" && s.label === "Copiar os bancos de dados")).toBe(true);
  });

  it("dump dos papéis do Postgres: interrompido vira cancelamento, não o aviso 'papéis não copiados'", async () => {
    const r = await startAndReach((op) => op === "dump c-db papeis");
    const { done } = await cancelAndFinish(r.id);
    await expectCleanCancel(done);
    expect(done.warnings).toEqual([]);
    expect(gate.received).toEqual(["dump c-db papeis"]);
  });

  it("dump de banco achado só pelos sinais (não pela imagem): interrompido vira cancelamento, não 'serviço ficou fora'", async () => {
    // a imagem não diz que é banco; as variáveis e a pasta de dados dizem (um dump que falha aqui vira só aviso)
    const inspect = docker.inspect.bind(docker);
    docker.inspect = async (ids) => (await inspect(ids)).map((c) => (c.Name === "/paas-loja-db-1" ? { ...c, Config: { ...c.Config, Image: "minha-imagem" } } : c));
    const r = await startAndReach((op) => op.startsWith("dump c-db"));
    const { done } = await cancelAndFinish(r.id);
    await expectCleanCancel(done);
    expect(done.warnings).toEqual([]);
    expect(notices).toEqual([]);
  });

  it("Redis: o SAVE termina (não recebe o sinal); a cópia do /data é interrompida", async () => {
    docker.containers = [{ id: "c-redis", name: "paas-loja-redis-1", service: "redis", running: true }];
    docker.inspect = async () => [
      {
        Name: "/paas-loja-redis-1",
        Config: { Image: "redis:7", Env: [], Labels: { "com.docker.compose.service": "redis" } },
        Mounts: [{ Type: "volume", Name: "paas-loja_redis", Source: "/x", Destination: "/data" }],
        State: { Running: true },
      },
    ];
    await service.updateTarget(P1, { choices: { "db:redis": true } }, "admin");
    const r = await startAndReach((op) => op === "copy c-redis /data");
    expect((await service.record(r.id)).stage).toBe("dump");
    const { done } = await cancelAndFinish(r.id);
    await expectCleanCancel(done);
    expect(docker.calls).toEqual(["save c-redis", "copy c-redis /data"]);
    expect(gate.received).toEqual(["copy c-redis /data"]);
  });

  it("volumes: o docker cp recebe o sinal; nada novo na VPS", async () => {
    const r = await startAndReach((op) => op === "copy c-web /app/uploads");
    expect((await service.record(r.id)).stage).toBe("files");
    const { answer, done } = await cancelAndFinish(r.id);
    expect(answer.cancel!.stage).toBe("files");
    await expectCleanCancel(done);
    expect(gate.received).toEqual(["copy c-web /app/uploads"]);
    expect(await localCopies()).toEqual([]);
  });

  it("pastas adicionadas: o docker cp recebe o sinal", async () => {
    await service.updateTarget(P1, { choices: { "web:/app/uploads": false }, extraFolders: [{ service: "web", path: "/app/notas" }] }, "admin");
    const r = await startAndReach((op) => op === "copy c-web /app/notas");
    const { done } = await cancelAndFinish(r.id);
    await expectCleanCancel(done);
    expect(gate.received).toEqual(["copy c-web /app/notas"]);
  });

  it("código (projeto que não vem do GitHub): o tar recebe o sinal", async () => {
    projects = [project({ ingestMode: "upload", source: "/x" })];
    await mkdir(path.join(dir, "projects", "loja", "src"), { recursive: true });
    const r = await startAndReach((op) => op === "tar src");
    expect((await service.record(r.id)).stage).toBe("files");
    const { done } = await cancelAndFinish(r.id);
    await expectCleanCancel(done);
    expect(gate.received).toEqual(["tar src"]);
  });

  it("e-mail parado: a cópia é interrompida e o servidor de e-mail é religado (a religação não recebe o sinal)", async () => {
    const r = await startAndReach((op) => op === "copy paas-stalwart /opt/stalwart/data", "email");
    expect((await service.record(r.id)).stage).toBe("email_stopped");
    const { answer, done } = await cancelAndFinish(r.id);
    expect(answer.cancel!.stage).toBe("email_stopped");
    await expectCleanCancel(done);
    expect(docker.calls).toEqual(["stop paas-stalwart", "copy paas-stalwart /opt/stalwart/data", "start paas-stalwart"]);
    expect(await localCopies("_email")).toEqual([]);
  });

  it("e-mail parando: o stop termina, a cópia nem começa e o servidor é religado", async () => {
    gate.arm((op) => op === "stop paas-stalwart", "manual");
    const r = await service.runNow("email", "operador");
    await gate.reached;
    await service.cancel(r.id, "operador");
    gate.free();
    await service.idle();
    await expectCleanCancel(await service.record(r.id));
    expect(docker.calls).toEqual(["stop paas-stalwart", "start paas-stalwart"]);
  });

  it("webmail (depois de religar o e-mail): a cópia recebe o sinal", async () => {
    const r = await startAndReach((op) => op === "copy paas-webmail /var/roundcube", "email");
    expect((await service.record(r.id)).stage).toBe("files");
    const { done } = await cancelAndFinish(r.id);
    await expectCleanCancel(done);
    expect(docker.calls).toContain("start paas-stalwart");
  });

  it("painel: a cópia do diretório de dados para no próximo arquivo", async () => {
    for (let i = 0; i < 20; i++) await writeFile(path.join(dir, `arquivo-${i}.json`), "{}");
    let id = "";
    let asked = false;
    service = build({
      progress: {
        intervalMs: 0,
        compute: (meter, sample) => {
          // o primeiro arquivo copiado: pede o cancelamento (a cópia segue até ver o sinal)
          if (!asked && id && sample.phase === "dump" && sample.bytesDone > 0) {
            asked = true;
            void service.cancel(id, "operador");
          }
          return nextBackupProgress(meter, sample);
        },
      },
    });
    id = (await service.runNow("panel", "operador")).id;
    await service.idle();
    const done = await service.record(id);
    await expectCleanCancel(done);
    expect(done.cancel!.stage).toBe("files");
    expect(await localCopies("_painel")).toEqual([]);
  });

  it("painel: os certificados do Caddy interrompidos viram cancelamento, não aviso", async () => {
    await connect();
    const r = await startAndReach((op) => op === "copy paas-caddy /data", "panel");
    const { done } = await cancelAndFinish(r.id);
    await expectCleanCancel(done);
    expect(done.warnings).toEqual([]);
  });

  it("local.7z: o 7-Zip recebe o sinal; nada novo em backups/ e as cópias antigas ficam intactas", async () => {
    const old = path.join(dir, "backups", "loja", "2026-10-13_03-00.7z");
    await mkdir(path.dirname(old), { recursive: true });
    await writeFile(old, "copia antiga");
    const r = await startAndReach((op) => op === "create local");
    expect((await service.record(r.id)).stage).toBe("compress_local");
    const { answer, done } = await cancelAndFinish(r.id);
    expect(answer.cancel).toMatchObject({ stage: "compress_local", localKept: false });
    await expectCleanCancel(done);
    expect(gate.received).toEqual(["create local"]);
    expect(await localCopies()).toEqual(["2026-10-13_03-00.7z"]);
    expect(await readFile(old, "utf8")).toBe("copia antiga");
    expect(done.local).toBe(false);
    expect(done.fileName).toBeNull();
  });

  it("externo.7z: o 7-Zip recebe o sinal e o arquivo some; a cópia da VPS fica", async () => {
    await connect();
    const r = await startAndReach((op) => op === "create externo");
    expect((await service.record(r.id)).stage).toBe("compress_remote");
    const { answer, done } = await cancelAndFinish(r.id);
    expect(answer.cancel).toMatchObject({ stage: "compress_remote", localKept: true });
    await expectCleanCancel(done);
    expect(done).toMatchObject({ local: true, remote: "cancelled", remoteDetail: "A cópia externa foi cancelada; a cópia da VPS foi salva." });
    expect(done.cancel!.localKept).toBe(true);
    expect(done.steps.at(-1)!.label).toBe("Cancelado por operador: a cópia da VPS foi salva; a externa foi cancelada");
    expect(await localCopies()).toEqual([done.fileName]);
    expect(remoteOf("loja")).toEqual([]);
    expect(gate.log).not.toContain(`upload ${done.fileName}`);
    // a cópia da VPS é um backup completo de verdade: conta como último sucesso
    const status = await service.status();
    expect(status.targets.find((t) => t.id === P1)!.lastSuccessAt).not.toBeNull();
    expect(status.targets.find((t) => t.id === P1)!.lastRemoteVerifiedAt).toBeNull();
    // e a "última cópia externa falhou" do roteiro não aparece
    expect((await service.facts()).lastFailure).toBeNull();
  });

  it("envio: interrompido; nada fica no armazenamento", async () => {
    await connect(false);
    await service.setEncryption(false, "admin");
    const r = await startAndReach((op) => op.startsWith("upload "));
    expect((await service.record(r.id)).stage).toBe("upload");
    const { done } = await cancelAndFinish(r.id);
    await expectCleanCancel(done);
    expect(done.remote).toBe("cancelled");
    expect(remoteOf("loja")).toEqual([]);
    expect(storage.removed).toEqual([]);
    expect(await localCopies()).toEqual([done.fileName]);
  });

  it("envio: o objeto que ficou completo por corrida (nome que não existia antes) é apagado", async () => {
    await connect();
    storage.storeBeforeHold = true;
    const r = await startAndReach((op) => op.startsWith("upload "));
    const { done } = await cancelAndFinish(r.id);
    await expectCleanCancel(done);
    expect(storage.removed).toEqual([`${BACKUP_ROOT_FOLDER}/loja/${done.fileName}`]);
    expect(remoteOf("loja")).toEqual([]);
  });

  it("conferência externa: o download recebe o sinal; o objeto externo fica como 'enviado, não conferido' e a retenção externa não roda", async () => {
    await connect();
    const old = `${BACKUP_ROOT_FOLDER}/loja/2026-10-01_03-00.7z`;
    storage.objects.set(old, Buffer.from("antigo"));
    await service.updateTarget(P1, { remoteKeep: 1 }, "admin");
    const r = await startAndReach((op) => op.startsWith("download "));
    expect((await service.record(r.id)).stage).toBe("remote_verify");
    const { answer, done } = await cancelAndFinish(r.id);
    expect(answer.cancel).toMatchObject({ stage: "remote_verify", localKept: true });
    await expectCleanCancel(done);
    expect(done.remote).toBe("uploaded");
    expect(done.remoteDetail).toMatch(/enviada, mas não foi conferida/);
    expect(done.steps.at(-1)!.label).toBe("Cancelado por operador: a cópia da VPS foi salva; a externa foi enviada, mas não foi conferida");
    const key = `${BACKUP_ROOT_FOLDER}/loja/${done.fileName}`;
    expect(storage.objects.has(key)).toBe(true);
    expect(storage.objects.has(old)).toBe(true);
    expect(storage.removed).toEqual([]);
    // o ponto de restauração mostra a cópia externa, sem conferência
    const point = (await service.points(P1)).find((p) => p.fileName === done.fileName)!;
    expect(point.remote).toBe(true);
  });

  it("conferência externa: o 7-Zip do teste do arquivo baixado recebe o sinal", async () => {
    await connect();
    const r = await startAndReach((op) => op === "test");
    const { done } = await cancelAndFinish(r.id);
    await expectCleanCancel(done);
    expect(gate.received).toEqual(["test"]);
    expect(done.remote).toBe("uploaded");
  });

  it("apagar externos antigos: ponto sem volta, o cancelamento é recusado (409) e o backup termina bem", async () => {
    await connect();
    const old = `${BACKUP_ROOT_FOLDER}/loja/2026-10-01_03-00.7z`;
    storage.objects.set(old, Buffer.from("antigo"));
    await service.updateTarget(P1, { remoteKeep: 1 }, "admin");
    gate.arm((op) => op.startsWith("remove "), "manual");
    const r = await service.runNow(P1, "operador");
    await gate.reached;
    const now1 = await service.record(r.id);
    expect(now1.stage).toBe("remote_cleanup");
    expect(backupCancellable(now1)).toBe(false);
    await expect(service.cancel(r.id, "operador")).rejects.toMatchObject({ statusCode: 409, code: "cancel_too_late" });
    gate.free();
    await service.idle();
    const done = await service.record(r.id);
    expect(done.status).toBe("success");
    expect(done.cancel).toBeUndefined();
    expect(storage.objects.has(old)).toBe(false);
    expect(audits.filter((a) => a.action === "backups.cancel")).toEqual([]);
  });

  it("pedido entre a conferência e a retenção: para antes de apagar os antigos; as duas cópias ficam", async () => {
    await connect();
    const old = `${BACKUP_ROOT_FOLDER}/loja/2026-10-01_03-00.7z`;
    storage.objects.set(old, Buffer.from("antigo"));
    await service.updateTarget(P1, { remoteKeep: 1 }, "admin");
    // o teste do arquivo baixado é segurado à mão (sem sinal): o pedido chega e o passo termina mesmo assim
    service = build({
      archiver: Object.assign(new SignalArchiver(), {
        test: async () => {
          await gate.pass("test-manual");
        },
      }),
    });
    gate.arm((op) => op === "test-manual", "manual");
    const r = await service.runNow(P1, "operador");
    await gate.reached;
    await service.cancel(r.id, "operador");
    gate.free();
    await service.idle();
    const done = await service.record(r.id);
    expect(done.status).toBe("cancelled");
    expect(done.remote).toBe("verified");
    expect(done.steps.at(-1)!.label).toMatch(/a cópia da VPS e a externa foram salvas e conferidas/);
    expect(storage.objects.has(old)).toBe(true);
    expect(storage.removed).toEqual([]);
  });
});

describe("depois de cancelar", () => {
  it("a fila anda: o próximo backup começa e termina; não sobra pasta temporária", async () => {
    const r = await startAndReach((op) => op.startsWith("dump c-db app"));
    const next = await service.runNow("panel", "operador");
    const { done } = await cancelAndFinish(r.id);
    expect(done.status).toBe("cancelled");
    expect((await service.record(next.id)).status).toBe("success");
    expect(await localCopies("_painel")).toHaveLength(1);
    expect(await tempLeft()).toEqual([]);
  });

  it("agendado e cancelado: a agenda não roda de novo na hora (o horário já foi marcado)", async () => {
    // os itens nascem com o horário de hoje já atendido: o próximo é o das 03:00 de amanhã
    await service.status();
    await service.tick();
    now = new Date(2026, 9, 15, 3, 0).getTime();
    gate.arm((op) => op.startsWith("dump c-db app"));
    await service.tick();
    expect(await Promise.race([gate.reached.then(() => "reached"), service.idle().then(() => `idle: ${gate.log.join(" | ")}`)])).toBe("reached");
    const st = await service.status();
    const running = st.running!;
    expect(running).toMatchObject({ target: P1, trigger: "schedule" });
    await service.cancel(running.id, "operador");
    await service.idle();
    const before = (await service.status()).history.length;
    now += 60_000;
    await service.tick();
    await service.idle();
    const after = await service.status();
    expect(after.history.length).toBe(before);
    expect(after.history.find((h) => h.id === running.id)!.status).toBe("cancelled");
    expect(notices.filter((n) => n.kind === "backup_failed")).toEqual([]);
  });

  it("à mão e cancelado: não solta a pausa da agenda nem enfileira o teste de restauração", async () => {
    service = build({ restoreCheckDefaultEnabled: true });
    await connect();
    const r = await startAndReach((op) => op === "create externo");
    const { done } = await cancelAndFinish(r.id);
    expect(done.status).toBe("cancelled");
    expect(done.local).toBe(true);
    // nenhum teste de restauração entrou na fila depois do cancelado
    expect((await service.status()).history.some((h) => h.operation === "restore_check")).toBe(false);
  });

  it("o histórico gravado em disco traz o cancelado, sem a etapa nem o progresso", async () => {
    const r = await startAndReach((op) => op.startsWith("dump c-db app"));
    await cancelAndFinish(r.id);
    await service.flush();
    const saved = JSON.parse(await readFile(path.join(dir, "backups-history.json"), "utf8")) as { entries: BackupRecord[] };
    const entry = saved.entries.find((e) => e.id === r.id)!;
    expect(entry).toMatchObject({ status: "cancelled", cancel: { by: "operador", stage: "dump", localKept: false } });
    expect("stage" in entry).toBe(false);
    expect("progress" in entry).toBe(false);
  });

  it("o painel reinicia antes de o dump parar: o pedido já está no disco e a subida fecha o registro como cancelado", async () => {
    // o dump segurado NÃO para com o sinal (como um pg_dump que demora a sair): o primeiro serviço fica no meio
    gate.arm((op) => op.startsWith("dump c-db app"), "manual");
    const first = service;
    const r = await first.runNow(P1, "operador");
    await gate.reached;
    const answer = await first.cancel(r.id, "operador");
    expect(answer.status).toBe("running");
    // outro serviço lê o MESMO disco, como o painel depois de reiniciar (o primeiro nem terminou)
    service = build();
    const after = await service.record(r.id);
    expect(after).toMatchObject({ status: "cancelled", error: null, cancel: { by: "operador", stage: "dump", localKept: false } });
    expect(after.stage).toBeUndefined();
    expect(after.steps.at(-1)?.label).toBe("Cancelado por operador: nada novo foi gravado; as cópias anteriores continuam");
    expect(notices.filter((n) => n.kind === "backup_failed")).toEqual([]);
    // deixa o primeiro terminar (ele para no próximo ponto seguro) antes de apagar a pasta
    gate.free();
    await first.idle();
    await first.flush();
  });

  it("subida com o cancelamento pedido e a cópia da VPS salva depois do pedido: a nota diz que ela ficou", async () => {
    const base = { target: P1, targetName: "Loja", operation: "backup", trigger: "manual", status: "running", queuedAt: "x", startedAt: "x", finishedAt: null, sizeBytes: null, remoteEncrypted: false, remoteDetail: null, warnings: [], error: null };
    const entries = [
      // pedido na compactação (local ainda false); depois a cópia da VPS foi salva e o envio começou
      { ...base, id: "cccccccccccc", fileName: "loja-2026-10-14-1000.7z", local: true, remote: "uploading", steps: [{ label: "Enviar", status: "running" }], stage: "upload", cancel: { at: "x", by: "operador", stage: "compress_local", localKept: false } },
    ];
    await writeFile(path.join(dir, "backups-history.json"), JSON.stringify({ entries }));
    service = build();
    const rec = await service.record("cccccccccccc");
    expect(rec).toMatchObject({ status: "cancelled", remote: "cancelled", cancel: { stage: "compress_local", localKept: true } });
    expect(rec.steps[0]!.status).toBe("skipped");
    expect(rec.steps.at(-1)?.label).toBe("Cancelado por operador: a cópia da VPS foi salva; a externa foi cancelada");
  });

  it("o painel reiniciou com o cancelamento já pedido: o registro fica cancelado (não 'falhou')", async () => {
    const entries = [
      { id: "aaaaaaaaaaaa", target: P1, targetName: "Loja", operation: "backup", trigger: "manual", status: "running", queuedAt: "x", startedAt: "x", finishedAt: null, fileName: null, sizeBytes: null, local: false, remote: "none", remoteEncrypted: false, remoteDetail: null, steps: [], warnings: [], error: null, stage: "dump", cancel: { at: "x", by: "operador", stage: "dump", localKept: false } },
      { id: "bbbbbbbbbbbb", target: P1, targetName: "Loja", operation: "backup", trigger: "manual", status: "running", queuedAt: "x", startedAt: "x", finishedAt: null, fileName: null, sizeBytes: null, local: false, remote: "none", remoteEncrypted: false, remoteDetail: null, steps: [], warnings: [], error: null, stage: "dump" },
    ];
    await writeFile(path.join(dir, "backups-history.json"), JSON.stringify({ entries }));
    service = build();
    expect(await service.record("aaaaaaaaaaaa")).toMatchObject({ status: "cancelled", error: null });
    expect(await service.record("bbbbbbbbbbbb")).toMatchObject({ status: "failed" });
    expect((await service.record("aaaaaaaaaaaa")).stage).toBeUndefined();
  });
});

describe("a resposta do cancelamento", () => {
  /** Disco lento, como no CI: cada gravação do registro espera `ms` antes de ir ao disco. */
  function slowDisk(ms: number): void {
    const s = service as unknown as { writeJson: (file: string, data: unknown) => Promise<void> };
    const write = s.writeJson.bind(service);
    s.writeJson = async (file, data) => {
      await new Promise((res) => setTimeout(res, ms));
      return write(file, data);
    };
  }

  it("com o disco lento, o backup para enquanto o pedido é gravado: a resposta ainda é 'rodando' com o pedido", async () => {
    slowDisk(20);
    await connect();
    const r = await startAndReach((op) => op.startsWith("dump c-db app"));
    const answer = await service.cancel(r.id, "operador");
    // o backup parou durante a gravação do pedido (o dump recebe o sinal na hora; a gravação leva 20 ms)
    expect((await service.record(r.id)).status).toBe("cancelled");
    // a resposta é a do momento do pedido, como o contrato da rota diz ("rodando" + cancel; o fim chega pelo GET)
    expect(answer).toMatchObject({ status: "running", cancel: { stage: "dump", by: "operador", localKept: false } });
    expect(answer.finishedAt).toBeNull();
    expect(answer.stage).toBe("dump");
    expect(backupCancellable(answer)).toBe(false);
  });

  it("é uma cópia: o registro em memória termina como 'cancelado' e a resposta já entregue não muda", async () => {
    const r = await startAndReach((op) => op.startsWith("dump c-db app"));
    const answer = await service.cancel(r.id, "operador");
    const steps = answer.steps.length;
    await service.idle();
    const done = await service.record(r.id);
    expect(done.status).toBe("cancelled");
    expect(done.steps.length).toBeGreaterThan(steps);
    expect(answer.status).toBe("running");
    expect(answer.steps).toHaveLength(steps);
    expect(answer.finishedAt).toBeNull();
  });

  it("o segundo pedido (o mesmo backup ainda parando) também devolve uma cópia", async () => {
    gate.arm((op) => op === "stop paas-stalwart", "manual");
    const r = await service.runNow("email", "operador");
    await gate.reached;
    await service.cancel(r.id, "operador");
    const second = await service.cancel(r.id, "outra-pessoa");
    gate.free();
    await service.idle();
    expect((await service.record(r.id)).status).toBe("cancelled");
    expect(second.status).toBe("running");
    expect(second.cancel).toMatchObject({ stage: "email_stopped", by: "operador" });
  });
});

describe("pedidos que não cancelam nada", () => {
  it("backup que já terminou: 409 com a situação, nada muda", async () => {
    const r = await service.runNow("panel", "operador");
    await service.idle();
    const before = await service.record(r.id);
    expect(before.status).toBe("success");
    await expect(service.cancel(r.id, "operador")).rejects.toMatchObject({ statusCode: 409, code: "backup_not_running", message: expect.stringMatching(/já terminou \(concluído\)/) });
    expect(await service.record(r.id)).toEqual(before);
    expect(audits.filter((a) => a.action === "backups.cancel")).toEqual([]);
  });

  it("cancelado de novo: 409 'já terminou (cancelado)'", async () => {
    const r = await startAndReach((op) => op.startsWith("dump c-db app"));
    await cancelAndFinish(r.id);
    await expect(service.cancel(r.id, "operador")).rejects.toMatchObject({ statusCode: 409, message: expect.stringMatching(/cancelado/) });
  });

  it("falhou: 409 'já terminou (falhou)'", async () => {
    docker.execToFile = async () => {
      throw new Error("pg_dump: conexão recusada");
    };
    const r = await service.runNow(P1, "operador");
    await service.idle();
    await expect(service.cancel(r.id, "operador")).rejects.toMatchObject({ statusCode: 409, message: expect.stringMatching(/falhou/) });
  });

  it("dois pedidos para o mesmo backup rodando: o segundo devolve o mesmo, sem auditar de novo", async () => {
    // segurado num passo que NÃO recebe o sinal (parar o e-mail): o backup continua rodando entre os dois pedidos,
    // por mais lenta que seja a máquina (segurado no dump, ele podia parar antes do segundo pedido e virar 409)
    gate.arm((op) => op === "stop paas-stalwart", "manual");
    const r = await service.runNow("email", "operador");
    await gate.reached;
    const first = await service.cancel(r.id, "operador");
    const second = await service.cancel(r.id, "outra-pessoa");
    expect(second).toMatchObject({ status: "running", cancel: first.cancel });
    expect(second.cancel).toEqual(first.cancel);
    gate.free();
    await service.idle();
    expect((await service.record(r.id)).status).toBe("cancelled");
    expect(audits.filter((a) => a.action === "backups.cancel")).toHaveLength(1);
  });

  it("restauração, conferência e teste de restauração: 409 not_cancellable", async () => {
    await service.runNow("panel", "operador");
    await service.idle();
    const file = (await localCopies("_painel"))[0]!;
    gate.arm((op) => op === "test", "manual");
    const verify = await service.verify("panel", { fileName: file, where: "local" }, "operador");
    await gate.reached;
    await expect(service.cancel(verify.id, "operador")).rejects.toMatchObject({ statusCode: 409, code: "not_cancellable" });
    gate.free();
  });

  it("registro inexistente ou fora do alcance: 404 igual", async () => {
    await expect(service.cancel("nao-existe", "operador")).rejects.toMatchObject({ statusCode: 404, code: "not_found" });
    const r = await service.runNow("panel", "operador");
    await expect(service.cancel(r.id, "token-x", () => false)).rejects.toMatchObject({ statusCode: 404, code: "not_found" });
    await service.idle();
    expect((await service.record(r.id)).status).toBe("success");
  });
});

describe("backupCancellable (core)", () => {
  const base = { operation: "backup" as const, stage: null, cancel: null };
  it("na fila e rodando, sim; terminado, outra operação, já pedido ou no ponto sem volta, não", () => {
    expect(backupCancellable({ ...base, status: "queued" })).toBe(true);
    expect(backupCancellable({ ...base, status: "running", stage: "dump" })).toBe(true);
    expect(backupCancellable({ ...base, status: "running", stage: "remote_cleanup" })).toBe(false);
    for (const status of ["success", "warning", "failed", "cancelled"] as const) expect(backupCancellable({ ...base, status })).toBe(false);
    expect(backupCancellable({ ...base, operation: "restore", status: "running" })).toBe(false);
    expect(backupCancellable({ ...base, status: "running", cancel: { at: "x", by: "y", stage: "dump", localKept: false } })).toBe(false);
  });
});
