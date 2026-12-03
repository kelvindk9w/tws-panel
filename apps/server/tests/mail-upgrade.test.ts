/**
 * Troca do servidor de e-mail da v0.11 para a versão fixada — lado do MailService: quando a troca roda (sincronização
 * depois da atualização do painel, ou ao clicar em Iniciar), o que fica guardado em mail.json (stalwartUpgrade), o aviso
 * da página, a reescrita dos nomes de exibição que a migração da v0.15 perde, as regras do filtro de spam e o reparo
 * de uma configuração restaurada de um backup da versão anterior.
 *
 * StalwartManager/StalwartClient FALSOS (sem Docker nem rede). A troca em si (cópia, bloqueios, recriação) tem testes
 * no @paas/mailer (server-upgrade.test.ts, upgrade.test.ts e o stalwart-upgrade.docker-real.test.ts).
 */
import { readFileSync } from "node:fs";
import { mkdir, mkdtemp, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { MAIL_DEFAULT_PORTS } from "@paas/core";
import type { ServerConfig } from "../src/config.js";
import { removeDir } from "./helpers/tmp.js";

const LEGACY = "stalwartlabs/mail-server:v0.11.8";

type Outcome =
  | { kind: "current" }
  | { kind: "missing" }
  | { kind: "upgraded"; from: string; backupVolume: string | null; copied: { files: number; bytes: number } | null }
  | { kind: "blocked"; reason: string; detail: string; backupVolume: string };

let needed: { image: string; legacy: boolean } | null | Error = null;
let outcome: Outcome | Error = { kind: "current" };
let running = true;
let readyError: Error | null = null;
let layout: boolean | null = true;
let applyError: Error | null = null;
const order: string[] = [];
const waits: Array<number | undefined> = [];
const managerCerts: unknown[] = [];
let startError: Error | null = null;
/** O que upgradeIfNeeded recebeu e o estado gravado em mail.json no momento da chamada (antes de parar qualquer coisa). */
const upgradeCalls: Array<{ startOld?: boolean; stored: unknown }> = [];
/** Retomada sem container: o container não existe e a cópia está (ou não) completa. */
let containerMissing: boolean | Error = false;
let backupOk = true;
/** O gerenciador deixa a versão anterior rodando num bloqueio pedido (startOld); false simula o `docker start` falhando. */
let oldStarts = true;
/** status() devolve a imagem configurada (a nova) mesmo com o container na antiga (contrato de antes da correção). */
let statusShowsConfigured = false;

let principals: Array<{ name: string; description?: string }> | Error = [];
const nameCalls: Array<{ email: string; name: string }> = [];
let failNameFor: string | null = null;
let spamError: Error | null = null;
let spamCalls = 0;
let reindexCalls = 0;
let reindexError: Error | null = null;
/** Segura o pedido de reconstrução do índice até ser solto (corrida com outra gravação do registro da troca). */
let reindexGate: { reached: () => void; release: Promise<void> } | null = null;
const quotaCalls: string[] = [];
let failQuotaFor: string | null = null;

vi.mock("@paas/mailer", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@paas/mailer")>();
  class FakeStalwartManager {
    readonly image = "stalwartlabs/stalwart:v0.15.5";
    constructor(opts: { certificates?: unknown[] }) {
      managerCerts.push(opts.certificates ?? []);
    }
    async upgradeNeeded() {
      order.push("upgradeNeeded");
      if (needed instanceof Error) throw needed;
      return needed;
    }
    async upgradeIfNeeded(opts: { startOld?: boolean } = {}) {
      order.push("upgradeIfNeeded");
      const disk = JSON.parse(readFileSync(path.join(dir, "mail", "mail.json"), "utf8")) as { stalwartUpgrade?: unknown };
      upgradeCalls.push({ ...opts, stored: disk.stalwartUpgrade });
      if (outcome instanceof Error) throw outcome;
      if (outcome.kind === "upgraded") needed = null;
      if (outcome.kind === "blocked" && opts.startOld && oldStarts) running = true;
      return outcome;
    }
    backupVolume() {
      return "paas_stalwart_data_copia_v0_11";
    }
    async containerImage() {
      order.push("containerImage");
      if (containerMissing instanceof Error) throw containerMissing;
      if (containerMissing) return null;
      if (needed instanceof Error) throw needed;
      // a antiga enquanto a troca não acontece
      return needed !== null ? needed.image : this.image;
    }
    async backupComplete() {
      order.push("backupComplete");
      return backupOk;
    }
    async configUsesCurrentLayout() {
      return layout;
    }
    async status() {
      // contrato do gerenciador: a imagem do container que existe (a antiga enquanto a troca não acontece). Com
      // statusShowsConfigured, o contrato de antes (sempre a configurada): a decisão do Iniciar não pode depender dele.
      const image = statusShowsConfigured || needed === null || needed instanceof Error ? this.image : needed.image;
      return { installed: true, running, version: "0.15.5", image, containerName: "paas-stalwart", hostname: "h", ports: MAIL_DEFAULT_PORTS, message: null };
    }
    async connectContainer() {
      order.push("connect");
    }
    async start() {
      order.push("start");
      if (startError) throw startError;
      // sem container, o start() o cria
      if (containerMissing === true) containerMissing = false;
      running = true;
    }
    async waitReady(timeoutMs?: number) {
      order.push("waitReady");
      waits.push(timeoutMs);
      if (readyError) throw readyError;
    }
    async resolveAdminAccess() {
      return { transient: "x" };
    }
    async applyTls() {
      order.push("applyTls");
      if (applyError) throw applyError;
      return "restarted";
    }
    async ensureMemoryLimit() {
      order.push("memory");
      return "unchanged";
    }
    async ensureAliases() {}
  }
  class FakeStalwartClient {
    async listPrincipals() {
      if (principals instanceof Error || typeof principals === "string") throw principals;
      return principals;
    }
    async setMailboxDisplayName(email: string, name: string) {
      if (email === failNameFor) throw new Error("caixa não encontrada");
      nameCalls.push({ email, name });
    }
    async updateSpamRules() {
      spamCalls += 1;
      if (spamError) throw spamError;
      return "2.0.5";
    }
    async listQueue() {
      return { items: [], total: 0 };
    }
    async reindexEmailSearch() {
      reindexCalls += 1;
      if (reindexGate) {
        reindexGate.reached();
        await reindexGate.release;
      }
      if (reindexError) throw reindexError;
    }
    async recalculateQuota(account: string) {
      if (account === failQuotaFor) throw new Error("conta não encontrada");
      quotaCalls.push(account);
    }
  }
  return { ...actual, StalwartManager: FakeStalwartManager, StalwartClient: FakeStalwartClient };
});

const { MailService } = await import("../src/services/mail-service.js");

const NOW = Date.parse("2026-12-04T12:00:00.000Z");
let clock = NOW;
let dir = "";
let logs: Array<{ message: string; meta?: Record<string, unknown> }> = [];

const config = () =>
  ({ dataDir: dir, mailPorts: { ...MAIL_DEFAULT_PORTS }, mailHostname: null, publicIp: "203.0.113.10", publicIpv6: null, panelDomain: null }) as unknown as ServerConfig;
const make = (inContainer = false) =>
  new MailService(config(), {
    inContainer,
    log: (message, meta) => logs.push({ message, ...(meta ? { meta } : {}) }),
    readCertificate: async () => null,
    now: () => clock,
  });

const box = (email: string, extra: Record<string, unknown> = {}) => {
  const [localPart, domain] = email.split("@");
  return { id: email, localPart, domain, kind: "user", createdAt: "2026-10-01T00:00:00.000Z", password: "senha-guardada-1", ...extra };
};

async function seed(extra: Record<string, unknown> = {}) {
  await mkdir(path.join(dir, "mail"), { recursive: true });
  await writeFile(
    path.join(dir, "mail", "mail.json"),
    JSON.stringify({
      adminSecret: "s",
      hostname: null,
      domains: { "exemplo.com": { name: "exemplo.com", dkimSelector: "paas", dkimPublicKey: "x".repeat(120), dkimKeyBits: 2048, dmarcStage: "none", createdAt: "2026-10-01T00:00:00.000Z", dkimRestartPending: true } },
      mailboxes: {
        "contato@exemplo.com": box("contato@exemplo.com", { displayName: "Contato da Loja" }),
        "vendas@exemplo.com": box("vendas@exemplo.com"),
      },
      projects: {},
      ...extra,
    }),
  );
}

async function stored() {
  return JSON.parse(await readFile(path.join(dir, "mail", "mail.json"), "utf8")) as Record<string, unknown> & {
    stalwartUpgrade?: { state: string; at: string; detail: string | null; backupVolume: string | null; displayNames?: Record<string, string> };
    domains: Record<string, Record<string, unknown>>;
    tls?: unknown;
  };
}

const upgraded: Outcome = { kind: "upgraded", from: LEGACY, backupVolume: "paas_stalwart_data_copia_v0_11", copied: { files: 42, bytes: 1024 } };

beforeEach(async () => {
  dir = await mkdtemp(path.join(tmpdir(), "paas-mail-upgrade-"));
  needed = { image: LEGACY, legacy: true };
  outcome = upgraded;
  running = true;
  readyError = null;
  layout = true;
  applyError = null;
  order.length = 0;
  waits.length = 0;
  managerCerts.length = 0;
  startError = null;
  upgradeCalls.length = 0;
  containerMissing = false;
  backupOk = true;
  oldStarts = true;
  statusShowsConfigured = false;
  principals = [
    { name: "contato@exemplo.com", description: "Nome antigo no servidor" },
    { name: "vendas@exemplo.com", description: "Vendas" },
    { name: "semnome@exemplo.com" },
  ];
  nameCalls.length = 0;
  failNameFor = null;
  spamError = null;
  spamCalls = 0;
  reindexCalls = 0;
  reindexError = null;
  reindexGate = null;
  quotaCalls.length = 0;
  failQuotaFor = null;
  clock = NOW;
  logs = [];
});
afterEach(async () => {
  await removeDir(dir);
});

const messages = () => logs.map((l) => l.message);

describe("sincronização depois da atualização do painel", () => {
  it("troca, espera a migração, reaplica os nomes (vale o do painel) e as regras de spam, e marca como feita", async () => {
    await seed();
    await expect(make().syncTls()).resolves.toBe("restarted");
    expect(order).toEqual(["upgradeNeeded", "upgradeIfNeeded", "waitReady"]);
    // migração da v0.15 roda antes de abrir as portas: espera longa
    expect(waits).toEqual([15 * 60_000]);
    expect(nameCalls).toEqual([
      { email: "contato@exemplo.com", name: "Contato da Loja" },
      { email: "vendas@exemplo.com", name: "Vendas" },
    ]);
    expect(spamCalls).toBe(1);
    // índice de busca reconstruído (a migração não o leva) e cota recalculada de cada conta do servidor
    expect(reindexCalls).toBe(1);
    expect(quotaCalls).toEqual(["contato@exemplo.com", "vendas@exemplo.com", "semnome@exemplo.com"]);
    const disk = await stored();
    expect(disk.stalwartUpgrade).toEqual({ state: "done", at: new Date(NOW).toISOString(), detail: null, backupVolume: "paas_stalwart_data_copia_v0_11" });
    // o servidor novo já carregou todas as chaves DKIM e a configuração de agora
    expect(disk.domains["exemplo.com"]).not.toHaveProperty("dkimRestartPending");
    expect(disk.tls).toBeDefined();
    expect(messages().some((m) => m.includes("atualizando o servidor de e-mail") && m.includes("correções de segurança"))).toBe(true);
    expect(messages().some((m) => m.includes("cópia dos dados da versão anterior guardada no volume paas_stalwart_data_copia_v0_11 (42 arquivos)"))).toBe(true);
    expect(messages()).toContain("E-mail: servidor de e-mail atualizado e respondendo; a cópia dos dados da versão anterior fica no volume paas_stalwart_data_copia_v0_11.");
    // página sem aviso depois de terminar
    expect((await make().status()).message).toBeNull();
  });

  it("já na versão fixada: não troca nem lê nomes; a sincronização segue como antes", async () => {
    await seed();
    needed = null;
    await make().syncTls();
    expect(order).not.toContain("upgradeIfNeeded");
    expect(order).toContain("memory");
    expect(nameCalls).toEqual([]);
    expect((await stored()).stalwartUpgrade).toBeUndefined();
  });

  it("servidor nunca iniciado: nada", async () => {
    await seed({ adminSecret: null });
    await make().syncTls();
    expect(order).toEqual([]);
  });

  it("servidor parado de propósito: a sincronização não o liga; a troca fica para o Iniciar", async () => {
    await seed();
    running = false;
    await expect(make().syncTls()).resolves.toBe("none");
    expect(order).not.toContain("upgradeIfNeeded");
    expect((await stored()).stalwartUpgrade).toBeUndefined();
  });

  it("não deu para ler a versão: registra no log e confere de novo depois, sem gravar estado", async () => {
    await seed();
    needed = new Error("daemon fora");
    await expect(make().syncTls()).resolves.toBe("none");
    expect(logs).toContainEqual({
      message: "E-mail: não consegui conferir a versão do servidor de e-mail; confiro de novo na próxima sincronização",
      meta: { error: "daemon fora" },
    });
  });

  it("troca de uma imagem que não é a antiga: sem leitura de nomes", async () => {
    await seed();
    needed = { image: "stalwartlabs/stalwart:v0.15.4", legacy: false };
    outcome = { kind: "upgraded", from: "stalwartlabs/stalwart:v0.15.4", backupVolume: null, copied: null };
    await make().syncTls();
    expect(nameCalls).toEqual([{ email: "contato@exemplo.com", name: "Contato da Loja" }]);
    expect((await stored()).stalwartUpgrade).toMatchObject({ state: "done", backupVolume: null });
    expect(messages()).toContain("E-mail: servidor de e-mail atualizado e respondendo.");
  });

  it("container sumiu entre a conferência e a troca: nada a fazer", async () => {
    await seed();
    outcome = { kind: "missing" };
    await make().syncTls();
    expect((await stored()).stalwartUpgrade).toBeUndefined();
  });
});

describe("bloqueios: a versão anterior segue no ar e a página diz o motivo", () => {
  it("sem espaço: guarda o motivo, aplica só o teto de memória e mostra o aviso; tenta de novo na próxima", async () => {
    await seed();
    outcome = { kind: "blocked", reason: "no_space", detail: "a cópia precisa de 1.0 GiB livres", backupVolume: "v" };
    await expect(make().syncTls()).resolves.toBe("none");
    expect(order).toEqual(["upgradeNeeded", "upgradeIfNeeded", "memory"]);
    const disk = await stored();
    expect(disk.stalwartUpgrade).toMatchObject({ state: "no_space", detail: "a cópia precisa de 1.0 GiB livres" });
    // nomes lidos ficam guardados para depois
    expect(disk.stalwartUpgrade!.displayNames).toEqual({ "contato@exemplo.com": "Nome antigo no servidor", "vendas@exemplo.com": "Vendas" });
    expect((await make().status()).message).toMatch(/falta espaço em disco.*Libere espaço/);
    expect(messages().some((m) => m.includes("não foi feita agora (no_space)"))).toBe(true);

    order.length = 0;
    await make().syncTls();
    expect(order).toContain("upgradeIfNeeded");
  });

  it("cópia que falhou: a sincronização só tenta de novo depois de 6 horas", async () => {
    await seed();
    outcome = { kind: "blocked", reason: "copy_failed", detail: "a cópia falhou", backupVolume: "v" };
    await make().syncTls();
    order.length = 0;
    clock = NOW + 60 * 60 * 1000;
    await make().syncTls();
    expect(order).toEqual(["upgradeNeeded", "memory"]);
    clock = NOW + 6 * 60 * 60 * 1000;
    order.length = 0;
    await make().syncTls();
    expect(order).toContain("upgradeIfNeeded");
  });

  it("erro que não é Error (texto solto) chega ao log como texto", async () => {
    await seed();
    principals = "recusado" as never;
    await make().syncTls();
    expect(logs).toContainEqual({
      message: "E-mail: não consegui ler os nomes de exibição antes da atualização; uso os do cadastro do painel",
      meta: { error: "recusado" },
    });
  });

  it("não conseguiu ler os nomes antes: segue com os do painel", async () => {
    await seed();
    principals = new Error("401");
    await make().syncTls();
    expect(nameCalls).toEqual([{ email: "contato@exemplo.com", name: "Contato da Loja" }]);
    expect(messages()).toContain("E-mail: não consegui ler os nomes de exibição antes da atualização; uso os do cadastro do painel");
  });
});

describe("a versão nova não subiu", () => {
  it("erro depois de remover o container antigo: estado start_failed, aviso com o roteiro de volta, sem tentar sozinho", async () => {
    await seed();
    outcome = new Error("falha ao remover o container antigo paas-stalwart: busy");
    await expect(make().syncTls()).resolves.toBe("none");
    const disk = await stored();
    expect(disk.stalwartUpgrade).toMatchObject({ state: "start_failed", detail: "falha ao remover o container antigo paas-stalwart: busy" });
    const msg = (await make().status()).message!;
    expect(msg).toContain("não subiu");
    expect(msg).toContain("atualizar-servidor.json");

    // o antigo foi removido e o novo não nasceu: não há container de outra versão para trocar; nada tenta sozinho
    needed = null;
    running = false;
    order.length = 0;
    await make().syncTls();
    expect(order).not.toContain("upgradeIfNeeded");
    expect(order).not.toContain("start");
  });

  it("API não respondeu no prazo: start_failed com o motivo e a cópia; depois, quando responde, termina", async () => {
    await seed();
    readyError = new Error("o Stalwart não respondeu em 900 s");
    await make().syncTls();
    let disk = await stored();
    expect(disk.stalwartUpgrade).toMatchObject({ state: "start_failed", detail: "o Stalwart não respondeu em 900 s", backupVolume: "paas_stalwart_data_copia_v0_11" });
    expect(nameCalls).toEqual([]);
    expect(messages()).toContain("E-mail: o servidor de e-mail na versão nova não respondeu");

    // a migração terminou sozinha: a sincronização seguinte vê a API e reaplica o que faltava
    readyError = null;
    await make().syncTls();
    disk = await stored();
    expect(disk.stalwartUpgrade).toMatchObject({ state: "done", backupVolume: "paas_stalwart_data_copia_v0_11" });
    expect(nameCalls.map((c) => c.email)).toEqual(["contato@exemplo.com", "vendas@exemplo.com"]);
  });

  it("ainda sem resposta na sincronização seguinte: continua pendente", async () => {
    await seed({ stalwartUpgrade: { state: "start_failed", at: new Date(NOW).toISOString(), detail: "x", backupVolume: "v" } });
    needed = null;
    readyError = new Error("ainda migrando");
    await expect(make().syncTls()).resolves.toBe("none");
    expect((await stored()).stalwartUpgrade).toMatchObject({ state: "start_failed" });
    // não reinicia o servidor no meio da migração nem mexe no teto de memória
    expect(order).not.toContain("applyTls");
    expect(order).not.toContain("memory");
  });

  it("Iniciar depois de uma partida que falhou: espera a migração e termina a troca", async () => {
    await seed({ stalwartUpgrade: { state: "start_failed", at: new Date(NOW).toISOString(), detail: "x", backupVolume: "v", displayNames: { "outra@exemplo.com": "Outra" } } });
    needed = null;
    running = false;
    const status = await make().startServer();
    expect(order).toContain("start");
    expect(waits.at(-1)).toBe(15 * 60_000);
    expect(nameCalls).toContainEqual({ email: "outra@exemplo.com", name: "Outra" });
    expect(nameCalls).toContainEqual({ email: "contato@exemplo.com", name: "Contato da Loja" });
    expect((await stored()).stalwartUpgrade).toMatchObject({ state: "done", backupVolume: "v" });
    expect((await stored()).stalwartUpgrade).not.toHaveProperty("displayNames");
    expect(status.message).toBeNull();
  });
});

describe("painel que caiu no meio da troca: a sincronização seguinte retoma ou religa a versão anterior", () => {
  const inProgress = (extra: Record<string, unknown> = {}) => ({
    stalwartUpgrade: {
      state: "in_progress",
      at: new Date(NOW - 60_000).toISOString(),
      detail: null,
      backupVolume: null,
      displayNames: { "outra@exemplo.com": "Outra" },
      ...extra,
    },
  });

  it("o estado 'em andamento', com os nomes lidos, é gravado ANTES de parar o servidor antigo", async () => {
    await seed();
    await make().syncTls();
    expect(upgradeCalls).toEqual([
      {
        startOld: false,
        stored: {
          state: "in_progress",
          at: new Date(NOW).toISOString(),
          detail: null,
          backupVolume: "paas_stalwart_data_copia_v0_11",
          displayNames: { "contato@exemplo.com": "Nome antigo no servidor", "vendas@exemplo.com": "Vendas" },
        },
      },
    ]);
  });

  it("durante a troca a página avisa que está atualizando (e não que falhou)", async () => {
    await seed(inProgress());
    const msg = (await make().status()).message!;
    expect(msg).toContain("sendo atualizado");
    expect(msg).toContain("continua sozinho");
    expect(msg).not.toContain("não subiu");
  });

  it("caiu antes de parar (servidor antigo rodando): a sincronização retoma a troca e termina", async () => {
    await seed(inProgress());
    await expect(make().syncTls()).resolves.toBe("restarted");
    expect(upgradeCalls[0]!.startOld).toBe(true);
    expect(messages().some((m) => m.includes("continuando a atualização interrompida"))).toBe(true);
    // nomes guardados antes e os lidos agora
    expect(nameCalls).toContainEqual({ email: "outra@exemplo.com", name: "Outra" });
    expect((await stored()).stalwartUpgrade).toMatchObject({ state: "done", backupVolume: "paas_stalwart_data_copia_v0_11" });
  });

  it("caiu durante a cópia (servidor antigo parado por ela): a sincronização retoma mesmo com ele parado, sem ler nomes", async () => {
    await seed(inProgress());
    running = false;
    principals = new Error("não deveria ler: servidor parado");
    await expect(make().syncTls()).resolves.toBe("restarted");
    expect(upgradeCalls[0]!.startOld).toBe(true);
    expect(nameCalls).toContainEqual({ email: "outra@exemplo.com", name: "Outra" });
    expect(messages()).not.toContain("E-mail: não consegui ler os nomes de exibição antes da atualização; uso os do cadastro do painel");
    expect((await stored()).stalwartUpgrade).toMatchObject({ state: "done" });
  });

  it("caiu durante a cópia e a cópia não dá para refazer: o motivo fica guardado (o gerenciador religa a versão anterior)", async () => {
    await seed(inProgress());
    running = false;
    outcome = { kind: "blocked", reason: "no_space", detail: "a cópia precisa de 2.0 GiB livres", backupVolume: "v" };
    await expect(make().syncTls()).resolves.toBe("none");
    expect(upgradeCalls[0]!.startOld).toBe(true);
    const disk = await stored();
    expect(disk.stalwartUpgrade).toMatchObject({ state: "no_space", displayNames: { "outra@exemplo.com": "Outra" } });
    expect((await make().status()).message).toContain("continua na versão anterior");
  });

  it("caiu entre a cópia e a remoção do antigo, e a troca falha de novo: swap_failed, sem start_failed, nova tentativa em 6 h", async () => {
    await seed(inProgress());
    running = false;
    outcome = { kind: "blocked", reason: "swap_failed", detail: "não deu para remover o container antigo paas-stalwart: busy", backupVolume: "v" };
    await make().syncTls();
    expect((await stored()).stalwartUpgrade).toMatchObject({ state: "swap_failed", detail: expect.stringContaining("busy") });
    const msg = (await make().status()).message!;
    expect(msg).toContain("voltou a rodar na versão anterior");
    expect(msg).not.toContain("não subiu");

    // o gerenciador religou a versão anterior
    running = true;
    order.length = 0;
    clock = NOW + 60 * 60 * 1000;
    await make().syncTls();
    expect(order).not.toContain("upgradeIfNeeded");
    clock = NOW + 6 * 60 * 60 * 1000;
    await make().syncTls();
    expect(order).toContain("upgradeIfNeeded");
  });

  it("caiu entre a remoção do antigo e a criação do novo (sem container): liga a versão nova e termina a troca", async () => {
    await seed(inProgress({ backupVolume: "paas_stalwart_data_copia_v0_11" }));
    needed = null;
    running = false;
    containerMissing = true;
    await expect(make().syncTls()).resolves.toBe("restarted");
    // sem container: confere a cópia completa antes de criar a versão nova
    expect(order).toEqual(["upgradeNeeded", "containerImage", "backupComplete", "start", "waitReady"]);
    expect(waits).toEqual([15 * 60_000]);
    expect(nameCalls).toContainEqual({ email: "outra@exemplo.com", name: "Outra" });
    expect(reindexCalls).toBe(1);
    expect((await stored()).stalwartUpgrade).toMatchObject({ state: "done", backupVolume: "paas_stalwart_data_copia_v0_11" });
    expect(messages().some((m) => m.includes("continuando a atualização interrompida") && m.includes("ligando a versão nova"))).toBe(true);
  });

  it("caiu depois de criar o novo, antes de terminar: espera a migração e termina (nomes, índice, cota)", async () => {
    await seed(inProgress({ backupVolume: "paas_stalwart_data_copia_v0_11" }));
    needed = null;
    await expect(make(true).syncTls()).resolves.toBe("restarted");
    // o container existe (na versão nova): não precisa conferir a cópia
    expect(order.slice(order.indexOf("upgradeNeeded"))).toEqual(["upgradeNeeded", "containerImage", "start", "connect", "waitReady"]);
    expect(quotaCalls.length).toBeGreaterThan(0);
    expect((await stored()).stalwartUpgrade).toMatchObject({ state: "done" });
  });

  it("ao retomar, a versão nova não sobe ou não responde: start_failed com os nomes guardados", async () => {
    await seed(inProgress());
    needed = null;
    startError = new Error("port is already allocated");
    await expect(make().syncTls()).resolves.toBe("none");
    expect((await stored()).stalwartUpgrade).toMatchObject({
      state: "start_failed",
      detail: "port is already allocated",
      displayNames: { "outra@exemplo.com": "Outra" },
    });
    expect(messages()).toContain("E-mail: a versão nova do servidor de e-mail não subiu ao continuar a atualização");

    await seed(inProgress());
    startError = null;
    readyError = new Error("o Stalwart não respondeu em 900 s");
    await make().syncTls();
    expect((await stored()).stalwartUpgrade).toMatchObject({ state: "start_failed", detail: "o Stalwart não respondeu em 900 s" });
  });

  it("retomada sem container e sem a cópia completa: não cria a versão nova; guarda o motivo e a página explica", async () => {
    await seed(inProgress({ backupVolume: "paas_stalwart_data_copia_v0_11" }));
    needed = null;
    running = false;
    containerMissing = true;
    backupOk = false;
    await expect(make().syncTls()).resolves.toBe("none");
    expect(order).not.toContain("start");
    const disk = await stored();
    expect(disk.stalwartUpgrade).toMatchObject({ state: "in_progress", detail: expect.stringContaining("não está completa") });
    expect((await make().status()).message).toMatch(/parou.*sem conversão.*passos 2 e 5/);
    expect(messages().some((m) => m.includes("não crio a versão nova"))).toBe(true);

    // de novo na sincronização seguinte: mesmo motivo, sem regravar
    order.length = 0;
    await make().syncTls();
    expect(order).toContain("backupComplete");
    expect(order).not.toContain("start");
  });

  it("retomada sem container e com a cópia completa: cria a versão nova; sem cópia (troca sem a imagem antiga), nem confere", async () => {
    await seed(inProgress({ backupVolume: "paas_stalwart_data_copia_v0_11" }));
    needed = null;
    running = false;
    containerMissing = true;
    await expect(make().syncTls()).resolves.toBe("restarted");
    expect(order).toContain("backupComplete");
    expect(order).toContain("start");

    order.length = 0;
    await seed(inProgress({ backupVolume: null }));
    running = false;
    await make().syncTls();
    expect(order).not.toContain("backupComplete");
    expect(order).toContain("start");
  });

  it("retomada: não deu para conferir o container: confere de novo depois, sem criar nada", async () => {
    await seed(inProgress({ backupVolume: "paas_stalwart_data_copia_v0_11" }));
    needed = null;
    running = false;
    containerMissing = new Error("daemon fora");
    await expect(make().syncTls()).resolves.toBe("none");
    expect(order).not.toContain("start");
    expect((await stored()).stalwartUpgrade).toMatchObject({ state: "in_progress", detail: null });
  });

  it("Iniciar com a troca interrompida: retoma e sobe", async () => {
    await seed(inProgress());
    running = false;
    const status = await make().startServer();
    expect(upgradeCalls[0]!.startOld).toBe(true);
    expect(status.message).toBeNull();
    expect((await stored()).stalwartUpgrade).toMatchObject({ state: "done" });
  });

  it("depois do roteiro de volta (container de novo na v0.11 com o registro da troca anterior): a sincronização tenta de novo", async () => {
    for (const state of ["start_failed", "done"]) {
      await seed({ stalwartUpgrade: { state, at: new Date(NOW).toISOString(), detail: "x", backupVolume: "v", displayNames: { "velha@exemplo.com": "Velha" } } });
      upgradeCalls.length = 0;
      await make().syncTls();
      expect(upgradeCalls).toHaveLength(1);
      // os nomes daquela troca não valem para esta: só os lidos agora
      expect((upgradeCalls[0]!.stored as { displayNames: Record<string, string> }).displayNames).not.toHaveProperty("velha@exemplo.com");
      expect((await stored()).stalwartUpgrade).toMatchObject({ state: "done" });
      needed = { image: LEGACY, legacy: true };
    }
  });

  it("container trocado por fora entre a conferência e a troca: volta o estado de antes, sem 'em andamento' preso", async () => {
    await seed({ stalwartUpgrade: { state: "no_space", at: new Date(NOW).toISOString(), detail: "x", backupVolume: "v" } });
    outcome = { kind: "current" };
    await make().syncTls();
    expect((await stored()).stalwartUpgrade).toMatchObject({ state: "no_space" });
  });
});

describe("Iniciar o servidor", () => {
  it("container antigo: troca antes de subir (mesmo depois de uma falha) e segue normalmente", async () => {
    await seed({ stalwartUpgrade: { state: "copy_failed", at: new Date(NOW).toISOString(), detail: "x", backupVolume: "v" } });
    await make().startServer();
    expect(order.indexOf("upgradeIfNeeded")).toBeGreaterThan(-1);
    expect(order.indexOf("upgradeIfNeeded")).toBeLessThan(order.indexOf("start"));
    expect((await stored()).stalwartUpgrade).toMatchObject({ state: "done" });
  });

  describe("servidor parado + Iniciar + troca bloqueada: a versão anterior fica rodando e a resposta diz isso", () => {
    const blocks = [
      ["pull_failed", "não deu para baixar a imagem nova: no such host"],
      ["inspect_failed", "permission denied"],
      ["no_space", "a cópia precisa de 4.4 GiB livres"],
      ["copy_failed", "a cópia falhou (disco cheio ou erro de leitura)"],
      ["swap_failed", "não deu para remover o container antigo paas-stalwart: busy"],
    ] as const;
    for (const [reason, detail] of blocks) {
      it(reason, async () => {
        await seed();
        running = false;
        // a decisão vem da imagem do container, não da que o status() mostra
        statusShowsConfigured = true;
        outcome = { kind: "blocked", reason, detail, backupVolume: "v" };
        const status = await make().startServer();
        // pedido do Iniciar: num bloqueio, o gerenciador deixa a versão anterior rodando
        expect(upgradeCalls[0]!.startOld).toBe(true);
        expect(running).toBe(true);
        expect(status.running).toBe(true);
        expect(status.message).toMatch(/^O servidor de e-mail está ligado na versão anterior; a atualização para a versão nova segue pendente\./);
        expect(status.message).toContain(`Motivo: ${detail}`);
        // nada de configuração nova no container antigo; só o teto de memória
        expect(order).not.toContain("start");
        expect(order).toContain("memory");
        expect((await stored()).stalwartUpgrade).toMatchObject({ state: reason });
      });
    }

    it("troca feita e versão nova rodando que não respondeu no prazo: não diz 'versão anterior'; é o aviso de start_failed", async () => {
      await seed();
      outcome = upgraded;
      // a versão nova está no ar (migrando), mas a API não responde no prazo
      running = true;
      readyError = new Error("o Stalwart não respondeu em 900 s");
      const err = await make().startServer().then(
        () => null,
        (e: unknown) => e as { statusCode: number; code: string; message: string },
      );
      expect(err).toMatchObject({ statusCode: 409, code: "mail_upgrade_pending" });
      expect(err!.message).not.toMatch(/ligado na versão anterior/);
      expect(err!.message).toContain("não subiu");
      expect(err!.message).toContain("o Stalwart não respondeu em 900 s");
      expect((await stored()).stalwartUpgrade).toMatchObject({ state: "start_failed" });
    });

    it("a página mostra a imagem da versão anterior enquanto ela está no ar", async () => {
      await seed();
      running = false;
      outcome = { kind: "blocked", reason: "no_space", detail: "falta espaço", backupVolume: "v" };
      const status = await make().startServer();
      expect(status.image).toBe(LEGACY);
      expect((await make().status()).image).toBe(LEGACY);
    });

    it("bloqueou e depois não deu para ler a imagem do container: 409 com o motivo, sem dizer 'versão anterior'", async () => {
      await seed();
      running = false;
      outcome = { kind: "blocked", reason: "pull_failed", detail: "sem internet", backupVolume: "v" };
      containerMissing = new Error("daemon fora");
      const err = await make().startServer().then(
        () => null,
        (e: unknown) => e as { statusCode: number; code: string; message: string },
      );
      expect(err).toMatchObject({ statusCode: 409, code: "mail_upgrade_pending" });
      expect(err!.message).toContain("sem internet");
      expect(err!.message).not.toMatch(/ligado na versão anterior/);
    });

    it("a versão anterior não voltou a rodar: 409 com o motivo", async () => {
      await seed();
      running = false;
      oldStarts = false;
      outcome = { kind: "blocked", reason: "pull_failed", detail: "sem internet", backupVolume: "v" };
      await expect(make().startServer()).rejects.toMatchObject({ statusCode: 409, code: "mail_upgrade_pending", message: expect.stringContaining("sem internet") });
      expect(order).not.toContain("start");
    });
  });

  it("não deu para ler a versão e o servidor está parado: 409 com aviso genérico, sem subir nada", async () => {
    await seed();
    running = false;
    needed = new Error("daemon fora");
    await expect(make().startServer()).rejects.toMatchObject({
      statusCode: 409,
      code: "mail_upgrade_pending",
      message: "A atualização do servidor de e-mail ainda não terminou; tente de novo em instantes.",
    });
    expect(order).not.toContain("start");
  });

  it("painel em container: liga o painel à rede da administração do servidor novo antes de esperar a API", async () => {
    await seed();
    await make(true).startServer();
    const upgrade = order.indexOf("upgradeIfNeeded");
    expect(order.slice(upgrade, upgrade + 3)).toEqual(["upgradeIfNeeded", "connect", "waitReady"]);
  });

  it("instalação nova (sem container): nada a trocar", async () => {
    await seed();
    needed = null;
    running = false;
    await make().startServer();
    expect(order).not.toContain("upgradeIfNeeded");
    expect(order).toContain("start");
    expect(waits.at(-1)).toBeUndefined();
  });
});

describe("falhas depois da troca não desfazem nada", () => {
  it("nome que não deu para regravar e regras de spam que não baixaram: vão para o log, a troca fica feita", async () => {
    await seed();
    failNameFor = "vendas@exemplo.com";
    spamError = new Error("Failed to update spam filter rules");
    await make().syncTls();
    expect((await stored()).stalwartUpgrade).toMatchObject({ state: "done" });
    expect(logs).toContainEqual({
      message: "E-mail: não consegui regravar o nome de exibição de vendas@exemplo.com depois da atualização",
      meta: { error: "caixa não encontrada" },
    });
    expect(logs).toContainEqual({
      message: "E-mail: não consegui atualizar as regras do filtro de spam depois da atualização",
      meta: { error: "Failed to update spam filter rules" },
    });
    expect(messages().some((m) => m.includes("(1 nome(s) de exibição para conferir)"))).toBe(true);
  });

  it("reindexação recusada e cota de uma conta que não recalculou: vão para o log, as outras contas seguem", async () => {
    await seed();
    reindexError = new Error("403");
    failQuotaFor = "contato@exemplo.com";
    await make().syncTls();
    expect((await stored()).stalwartUpgrade).toMatchObject({ state: "done", maintenancePending: ["reindex", "quota"] });
    expect(quotaCalls).toEqual(["vendas@exemplo.com", "semnome@exemplo.com"]);
    expect(logs).toContainEqual({
      message: "E-mail: não consegui pedir a reconstrução do índice de busca depois da atualização; tento de novo na próxima sincronização",
      meta: { error: "403" },
    });
    expect(logs).toContainEqual({
      message: "E-mail: não consegui recalcular a cota de contato@exemplo.com depois da atualização",
      meta: { error: "conta não encontrada" },
    });
    // a página não mostra aviso (a troca está feita); a sincronização seguinte tenta de novo o que faltou
    expect((await make().status()).message).toBeNull();

    // ainda falhando: continua pendente (só o que falhou)
    reindexError = null;
    quotaCalls.length = 0;
    reindexCalls = 0;
    await make().syncTls();
    expect(reindexCalls).toBe(1);
    expect((await stored()).stalwartUpgrade).toMatchObject({ state: "done", maintenancePending: ["quota"] });

    // resolvido: o pendente some
    failQuotaFor = null;
    reindexCalls = 0;
    quotaCalls.length = 0;
    await make().syncTls();
    expect(reindexCalls).toBe(0);
    expect(quotaCalls).toEqual(["contato@exemplo.com", "vendas@exemplo.com", "semnome@exemplo.com"]);
    expect((await stored()).stalwartUpgrade).not.toHaveProperty("maintenancePending");
    expect(messages()).toContain("E-mail: índice de busca e cota das contas em dia depois da atualização do servidor de e-mail.");
  });

  it("troca feita sem pendência: a sincronização não pede índice nem cota de novo", async () => {
    await seed({ stalwartUpgrade: { state: "done", at: new Date(NOW).toISOString(), detail: null, backupVolume: "v" } });
    needed = null;
    await make().syncTls();
    expect(reindexCalls).toBe(0);
    expect(quotaCalls).toEqual([]);
  });

  it("não deu para listar as contas depois da troca: sem recálculo de cota, a troca fica feita", async () => {
    await seed();
    needed = { image: "stalwartlabs/stalwart:v0.15.4", legacy: false };
    outcome = { kind: "upgraded", from: "stalwartlabs/stalwart:v0.15.4", backupVolume: null, copied: null };
    principals = new Error("502");
    await make().syncTls();
    expect((await stored()).stalwartUpgrade).toMatchObject({ state: "done" });
    expect(quotaCalls).toEqual([]);
    expect(logs).toContainEqual({
      message: "E-mail: não consegui listar as contas para recalcular a cota depois da atualização",
      meta: { error: "502" },
    });
  });
});

describe("reparo da senha: configuração restaurada de um backup da versão anterior", () => {
  it("config.toml com a pasta antiga dentro do container: regrava, reinicia uma vez, espera a migração dos dados e termina a troca", async () => {
    await seed();
    needed = null;
    layout = false;
    await expect(make().repairAdminAuth()).resolves.toBe("ok");
    expect(order.filter((o) => o === "applyTls")).toHaveLength(1);
    expect(messages().some((m) => m.includes("é de outra versão (backup antigo restaurado)"))).toBe(true);
    // os dados que voltaram com esse etc/ são da v0.11: a partida migra e o painel espera o prazo longo
    // (a primeira espera, de 30 s, é a do reparo antes de conferir a configuração)
    expect(waits).toEqual([30_000, 15 * 60_000]);
    expect(nameCalls).toEqual([{ email: "contato@exemplo.com", name: "Contato da Loja" }]);
    expect(spamCalls).toBe(1);
    expect(reindexCalls).toBe(1);
    expect(quotaCalls).toEqual(["contato@exemplo.com", "vendas@exemplo.com", "semnome@exemplo.com"]);
    expect((await stored()).stalwartUpgrade).toEqual({ state: "done", at: new Date(NOW).toISOString(), detail: null, backupVolume: null });
  });

  it("o reinício pedido falhou: erro limpo de reparo incompleto (sem o stderr do Docker) e a conversão segue pendente", async () => {
    await seed({ adminSecret: "segredo-de-admin-1" });
    needed = null;
    layout = false;
    applyError = new Error('docker: secret = "segredo-de-admin-1" ...');
    const err = await make().repairAdminAuth().then(
      () => null,
      (e: unknown) => e as { code: string; message: string },
    );
    expect(err).toMatchObject({ code: "mail_auth_repair_incomplete" });
    expect(err!.message).not.toContain("segredo-de-admin-1");
    expect((await stored()).stalwartUpgrade).toMatchObject({ state: "start_failed", restored: true, backupVolume: null });
  });

  it("migração que passa do prazo: reparo incompleto; o registro já estava marcado e não é refeito", async () => {
    await seed({ adminSecret: "segredo-de-admin-2", stalwartUpgrade: { state: "in_progress", at: "2026-12-01T00:00:00.000Z", detail: null, backupVolume: null, restored: true } });
    needed = null;
    layout = false;
    readyError = new Error("o Stalwart não respondeu em 900 s");
    await expect(make().repairAdminAuth()).rejects.toMatchObject({ code: "mail_auth_repair_incomplete", message: expect.stringContaining("900 s") });
    expect(messages().filter((m) => m.includes("dados restaurados de um backup feito na versão anterior"))).toEqual([]);
  });

  it("config da versão atual ou sem como saber: não reinicia por isso", async () => {
    await seed();
    needed = null;
    for (const value of [true, null]) {
      layout = value;
      order.length = 0;
      await make().repairAdminAuth();
      expect(order).not.toContain("applyTls");
    }
  });
});

describe("dados da v0.11 restaurados de um backup (servidor já na versão nova ou sem container)", () => {
  const restoredRecord = { state: "in_progress", at: new Date(NOW).toISOString(), detail: null, backupVolume: null, restored: true };

  it("sem container: registra a conversão; a sincronização não cria o servidor; o Iniciar cria, espera a migração e termina", async () => {
    await seed();
    needed = null;
    containerMissing = true;
    running = false;
    const svc = make();
    await expect(svc.markRestoredLegacyData()).resolves.toBe("marked");
    expect((await stored()).stalwartUpgrade).toEqual(restoredRecord);
    expect((await svc.status()).message).toMatch(/backup feito na versão anterior.*clique em Iniciar/);

    // a sincronização (1 min depois da subida, de hora em hora) não liga nada: o guia manda iniciar no passo certo
    await expect(make().syncTls()).resolves.toBe("none");
    expect(order).not.toContain("start");
    expect((await stored()).stalwartUpgrade).toEqual(restoredRecord);

    // Iniciar: cria a versão nova, espera a migração com o prazo longo e roda o fim da troca
    order.length = 0;
    const status = await make().startServer();
    expect(order.slice(0, 4)).toEqual(["upgradeNeeded", "containerImage", "start", "waitReady"]);
    expect(waits[0]).toBe(15 * 60_000);
    // nomes do cadastro do painel (não houve servidor antigo para ler)
    expect(nameCalls).toEqual([{ email: "contato@exemplo.com", name: "Contato da Loja" }]);
    expect(spamCalls).toBe(1);
    expect(reindexCalls).toBe(1);
    expect(quotaCalls).toEqual(["contato@exemplo.com", "vendas@exemplo.com", "semnome@exemplo.com"]);
    expect((await stored()).stalwartUpgrade).toEqual({ state: "done", at: new Date(NOW).toISOString(), detail: null, backupVolume: null });
    expect(status.message).toBeNull();
    expect(messages()).toContain("E-mail: convertendo para a versão nova os dados restaurados de um backup da versão anterior do servidor de e-mail.");
    expect(messages().some((m) => m.includes("(dados restaurados de um backup da versão anterior convertidos)"))).toBe(true);
  });

  it("painel caiu durante a migração (servidor novo rodando): a sincronização espera o prazo longo e termina", async () => {
    await seed({ stalwartUpgrade: restoredRecord });
    needed = null;
    running = true;
    await expect(make().syncTls()).resolves.toBe("restarted");
    expect(order).not.toContain("applyTls");
    expect(waits).toEqual([15 * 60_000]);
    expect(reindexCalls).toBe(1);
    expect((await stored()).stalwartUpgrade).toMatchObject({ state: "done" });
  });

  it("com o container da versão nova: registra com ele parado (a sincronização não o liga) e termina depois que a restauração o religa", async () => {
    await seed();
    needed = null;
    running = false;
    const svc = make();
    await expect(svc.markRestoredLegacyData()).resolves.toBe("marked");
    // durante a restauração o servidor está parado: a sincronização não mexe
    await make().syncTls();
    expect(order).not.toContain("start");
    expect(order).not.toContain("waitReady");

    // a restauração religou o servidor (com a configuração de agora: o etc/ da v0.11 não foi posto de volta)
    running = true;
    order.length = 0;
    await expect(svc.finishRestoredLegacyData()).resolves.toBe("upgraded");
    expect(order).not.toContain("applyTls");
    expect(waits).toEqual([15 * 60_000]);
    expect(reindexCalls).toBe(1);
    expect((await stored()).stalwartUpgrade).toMatchObject({ state: "done" });
    // nada mais a fazer
    await expect(svc.finishRestoredLegacyData()).resolves.toBe("none");
  });

  it("servidor parado depois da restauração e Iniciar: liga, espera a migração e termina", async () => {
    await seed({ stalwartUpgrade: restoredRecord });
    needed = null;
    running = false;
    await make().startServer();
    expect(waits[0]).toBe(15 * 60_000);
    expect((await stored()).stalwartUpgrade).toMatchObject({ state: "done" });
  });

  it("a versão nova não respondeu no prazo: start_failed sem roteiro de volta; o Iniciar seguinte termina", async () => {
    await seed({ stalwartUpgrade: restoredRecord });
    needed = null;
    running = true;
    readyError = new Error("o Stalwart não respondeu em 900 s");
    await expect(make().finishRestoredLegacyData()).resolves.toBe("pending");
    expect((await stored()).stalwartUpgrade).toMatchObject({ state: "start_failed", restored: true, backupVolume: null, detail: "o Stalwart não respondeu em 900 s" });
    const message = (await make().status()).message!;
    expect(message).toMatch(/convertia os dados restaurados.*900 s.*iniciar de novo/);
    expect(message).not.toContain("roteiro");

    readyError = null;
    waits.length = 0;
    await make().startServer();
    expect(waits).toContain(15 * 60_000);
    expect((await stored()).stalwartUpgrade).toMatchObject({ state: "done" });
  });

  /** Segura o índice de busca: devolve quando a sincronização chegou nele e a função que o solta. */
  const holdReindex = () => {
    let reached!: () => void;
    let release!: () => void;
    const arrived = new Promise<void>((r) => (reached = r));
    reindexGate = { reached, release: new Promise<void>((r) => (release = r)) };
    return { arrived, release: () => release() };
  };

  describe("registro gravado na mesma fila da sincronização: nada grava por cima da conversão pendente", () => {
    const cases = [
      ["repetindo o índice e a cota pendentes", { state: "done", at: "2026-12-01T00:00:00.000Z", detail: null, backupVolume: "v", maintenancePending: ["reindex", "quota"] }],
      ["terminando uma partida que falhou", { state: "start_failed", at: "2026-12-01T00:00:00.000Z", detail: "não respondeu", backupVolume: "v" }],
    ] as const;
    for (const [label, record] of cases) {
      it(`restauração no meio da sincronização ${label}: a conversão fica registrada e roda depois`, async () => {
        await seed({ stalwartUpgrade: record });
        needed = null;
        running = true;
        const svc = make();
        const hold = holdReindex();
        const sync = svc.syncTls();
        await hold.arrived;
        // a restauração registra a conversão enquanto a sincronização ainda grava o registro dela
        const marking = svc.markRestoredLegacyData();
        hold.release();
        await sync;
        await expect(marking).resolves.toBe("marked");
        expect((await stored()).stalwartUpgrade).toEqual(restoredRecord);
        // a restauração religa o servidor e roda o fim da troca (antes, achava que não havia nada a converter)
        reindexGate = null;
        reindexCalls = 0;
        await expect(svc.finishRestoredLegacyData()).resolves.toBe("upgraded");
        expect(reindexCalls).toBe(1);
        expect((await stored()).stalwartUpgrade).toMatchObject({ state: "done" });
      });
    }

    it("conversão já registrada: registrar de novo não mexe no registro", async () => {
      const earlier = { ...restoredRecord, at: "2026-12-01T00:00:00.000Z" };
      await seed({ stalwartUpgrade: earlier });
      needed = null;
      await expect(make().markRestoredLegacyData()).resolves.toBe("marked");
      expect((await stored()).stalwartUpgrade).toEqual(earlier);
    });
  });

  it("não deu para conferir o container: confere de novo depois, sem ligar nada", async () => {
    await seed({ stalwartUpgrade: restoredRecord });
    needed = null;
    containerMissing = new Error("daemon fora");
    await expect(make().finishRestoredLegacyData()).resolves.toBe("pending");
    expect(order).not.toContain("start");
    expect((await stored()).stalwartUpgrade).toEqual(restoredRecord);
  });

  it("container ainda na v0.11 (troca pendente): não registra nada; a troca normal, com a cópia antes, cuida dos dados", async () => {
    await seed();
    await expect(make().markRestoredLegacyData()).resolves.toBe("legacy_container");
    expect((await stored()).stalwartUpgrade).toBeUndefined();
  });

  it("sem dar para ler a imagem do container: registra (o servidor que subir será o da versão nova)", async () => {
    await seed();
    needed = new Error("daemon fora");
    await expect(make().markRestoredLegacyData()).resolves.toBe("marked");
    expect((await stored()).stalwartUpgrade).toEqual(restoredRecord);
  });
});
