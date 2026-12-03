/**
 * Teto de memória do Stalwart — lado do MailService.
 *
 * Falhas de "memória sem limite" no Stalwart (CVE-2025-61600, IMAP) deixavam um cliente sem login consumir a RAM da VPS
 * inteira. O container novo já nasce com o teto (StalwartManager.start); o que já existe ganha o teto por `docker
 * update`, sem reiniciar: ao iniciar o servidor e na sincronização periódica (instalação existente: 1 min depois da
 * atualização do painel). Falha nunca derruba quem chamou; os avisos saem uma vez.
 */
import { mkdir, mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { MAIL_DEFAULT_PORTS } from "@paas/core";
import type { ServerConfig } from "../src/config.js";
import { removeDir } from "./helpers/tmp.js";

let running = true;
let outcome: string | Error = "unchanged";
/** Algo que não é Error lançado pelo gerenciador (defensivo). */
let thrownRaw: unknown = undefined;
const ensured: Array<Record<string, unknown>> = [];
const order: string[] = [];

vi.mock("@paas/mailer", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@paas/mailer")>();
  class FakeStalwartManager {
    // já na versão fixada (a troca da v0.11 tem testes próprios: mail-upgrade.test.ts)
    async upgradeNeeded() {
      return null;
    }
    async configUsesCurrentLayout() {
      return true;
    }
    constructor(private readonly opts: Record<string, unknown>) {}
    async status() {
      return { installed: true, running, version: "0.11.8", image: "x", containerName: "paas-stalwart", hostname: "h", ports: MAIL_DEFAULT_PORTS, message: null };
    }
    async connectContainer() {
      order.push("connect");
    }
    async start() {
      order.push("start");
    }
    async waitReady() {
      order.push("waitReady");
    }
    async resolveAdminAccess() {
      return { transient: "x" };
    }
    async applyTls() {
      return "reloaded";
    }
    async ensureMemoryLimit() {
      ensured.push(this.opts);
      order.push("memory");
      if (thrownRaw !== undefined) throw thrownRaw;
      if (outcome instanceof Error) throw outcome;
      return outcome;
    }
  }
  return { ...actual, StalwartManager: FakeStalwartManager };
});

const { MailService } = await import("../src/services/mail-service.js");

let dir = "";
let logs: Array<{ message: string; meta?: Record<string, unknown> }> = [];

function config(mailMemory?: { limitMb: number | null; warning?: string }): ServerConfig {
  return {
    dataDir: dir,
    mailPorts: { ...MAIL_DEFAULT_PORTS },
    mailHostname: null,
    publicIp: "203.0.113.10",
    publicIpv6: null,
    panelDomain: null,
    ...(mailMemory ? { mailMemory } : {}),
  } as unknown as ServerConfig;
}
const make = (mailMemory?: { limitMb: number | null; warning?: string }) =>
  new MailService(config(mailMemory), {
    inContainer: false,
    log: (message, meta) => logs.push({ message, ...(meta ? { meta } : {}) }),
    readCertificate: async () => null,
  });

async function seed(extra: Record<string, unknown> = {}) {
  await mkdir(path.join(dir, "mail"), { recursive: true });
  await writeFile(path.join(dir, "mail", "mail.json"), JSON.stringify({ adminSecret: "s", hostname: null, domains: {}, mailboxes: {}, projects: {}, ...extra }));
}

beforeEach(async () => {
  dir = await mkdtemp(path.join(tmpdir(), "paas-mail-memory-"));
  running = true;
  outcome = "unchanged";
  thrownRaw = undefined;
  ensured.length = 0;
  order.length = 0;
  logs = [];
});
afterEach(async () => {
  await removeDir(dir);
});

const messages = () => logs.map((l) => l.message);

describe("MailService — teto de memória do Stalwart", () => {
  it("sincronização com o servidor rodando: garante o teto com o valor do .env; aplicado vira log", async () => {
    await seed();
    outcome = "applied";
    const service = make({ limitMb: 768 });
    await service.syncTls();
    expect(ensured).toHaveLength(1);
    expect(ensured[0]!.memoryLimitMb).toBe(768);
    expect(messages()).toContain("limite de memória do servidor de e-mail aplicado: 768 MiB (sem reiniciar)");
  });

  it("sem a configuração (ex.: teste antigo): o gerenciador usa o padrão e o log diz 1024 MiB", async () => {
    await seed();
    outcome = "applied";
    await make().syncTls();
    expect(ensured[0]).not.toHaveProperty("memoryLimitMb");
    expect(messages()).toContain("limite de memória do servidor de e-mail aplicado: 1024 MiB (sem reiniciar)");
  });

  it("já com o teto: nada no log (idempotente)", async () => {
    await seed();
    const service = make({ limitMb: 1024 });
    await service.syncTls();
    await service.syncTls();
    expect(ensured).toHaveLength(2);
    expect(logs).toEqual([]);
  });

  it("servidor parado ou nunca iniciado: não mexe no container", async () => {
    await seed();
    running = false;
    await make({ limitMb: 1024 }).syncTls();
    expect(ensured).toHaveLength(0);

    await seed({ adminSecret: null });
    running = true;
    await make({ limitMb: 1024 }).syncTls();
    expect(ensured).toHaveLength(0);
  });

  it("falha do Docker: vai para o log com o motivo e a sincronização segue", async () => {
    await seed();
    outcome = new Error("falha ao aplicar o limite de memória em paas-stalwart: negado");
    await expect(make({ limitMb: 1024 }).syncTls()).resolves.toBeDefined();
    expect(logs).toContainEqual({
      message: "não deu para aplicar o limite de memória do servidor de e-mail",
      meta: { error: "falha ao aplicar o limite de memória em paas-stalwart: negado" },
    });

    logs = [];
    thrownRaw = "texto solto";
    await make({ limitMb: 1024 }).syncTls();
    expect(logs).toContainEqual({ message: "não deu para aplicar o limite de memória do servidor de e-mail", meta: { error: "texto solto" } });
  });

  it("valor inválido no .env: o aviso sai uma vez só por processo", async () => {
    await seed();
    const service = make({ limitMb: 1024, warning: 'PAAS_MAIL_MEMORY_LIMIT="muito" não é um tamanho válido' });
    await service.syncTls();
    await service.syncTls();
    expect(messages().filter((m) => m.includes("não é um tamanho válido"))).toHaveLength(1);
  });

  it("pedido sem teto com o container já limitado: explica uma vez que o Docker não tira o limite", async () => {
    await seed();
    outcome = "kept";
    const service = make({ limitMb: null });
    await service.syncTls();
    await service.syncTls();
    expect(ensured[0]!.memoryLimitMb).toBeNull();
    const kept = messages().filter((m) => m.includes("o Docker não o tira de um container existente"));
    expect(kept).toHaveLength(1);
  });

  it("kernel sem controle de memória: avisa uma vez e as sincronizações seguintes não chamam o update nem escrevem no log", async () => {
    await seed();
    outcome = "unsupported";
    const service = make({ limitMb: 1024 });
    await service.syncTls();
    // a primeira tentativa é a que descobre (o Docker aceita o update e descarta o limite)
    expect(ensured).toHaveLength(1);
    expect(messages()).toEqual([expect.stringMatching(/kernel desta VPS não aplica limite de memória/)]);
    expect(messages().join("\n")).not.toContain("aplicado");

    logs = [];
    await service.syncTls();
    await service.syncTls();
    expect(ensured).toHaveLength(1);
    expect(logs).toEqual([]);

    // nem o iniciar servidor insiste
    await service.startServer();
    expect(ensured).toHaveLength(1);
    expect(logs).toEqual([]);
  });

  it("iniciar o servidor: o container que já existia ganha o teto logo depois do start, antes de esperar a API", async () => {
    await seed();
    outcome = "applied";
    await make({ limitMb: 2048 }).startServer();
    expect(order.slice(0, 3)).toEqual(["start", "memory", "waitReady"]);
    expect(ensured[0]!.memoryLimitMb).toBe(2048);
    expect(messages()).toContain("limite de memória do servidor de e-mail aplicado: 2048 MiB (sem reiniciar)");
  });

  it("iniciar o servidor com o Docker falhando no teto: o servidor sobe do mesmo jeito", async () => {
    await seed();
    outcome = new Error("sem resposta");
    const status = await make({ limitMb: 1024 }).startServer();
    expect(status.running).toBe(true);
    expect(order).toContain("waitReady");
    expect(messages()).toContain("não deu para aplicar o limite de memória do servidor de e-mail");
  });
});
