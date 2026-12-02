/**
 * mcp-setup-chamada-interna.test.ts — as chamadas internas das ferramentas do MCP durante a instalação
 * (PAAS_MCP_SETUP_LEVEL) seguem a mesma política dos tokens de API: alcance, lista de exclusão, nível e campos.
 * Painel real sem conta criada; depois, painel com conta e token comum, para conferir que nada mudou para eles.
 */
import { mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import type { FastifyInstance } from "fastify";
import { SETUP_TOKEN_HEADER } from "@paas/core";
import { buildApp } from "../src/app.js";
import { deriveMcpSetupCredential } from "../src/services/setup-token.js";
import { INTERNAL_CALL_HEADER, internalCallHeaders } from "../src/services/internal-call.js";
import { dockerDuble } from "./helpers/docker-duble.js";
import { enableMcp, McpSession } from "./helpers/mcp-client.js";
import { SETUP, startRealPanel, type RealPanel } from "./helpers/real-panel.js";
import { removeDir } from "./helpers/tmp.js";

/** Credencial que a IA recebe na instalação (derivada do setup token). */
const CRED = deriveMcpSetupCredential(SETUP);
const LEVELS = ["read", "write", "admin"] as const;

const KEYS = ["RATE_LIMIT_MAX", "PAAS_DATA_DIR", "SETUP_TOKEN_FILE", "PAAS_PUBLIC_IP", "LOG_LEVEL", "DOCKER_HOST", "DOCKER_SOCKET_PATH", "PAAS_PROJECTS_DIR", "PAAS_MCP_SETUP_LEVEL"] as const;

interface Seen {
  url: string;
  authorization: unknown;
  setupHeader: unknown;
}

describe("MCP na instalação: chamadas internas das ferramentas", () => {
  let dir = "";
  let app: FastifyInstance | null = null;
  const saved: Record<string, string | undefined> = {};
  /** Cabeçalhos de cada chamada interna que o painel recebeu (marca interna presente). */
  let internal: Seen[] = [];

  async function boot(level: string) {
    dir = await mkdtemp(path.join(tmpdir(), "paas-mcp-interna-"));
    await writeFile(path.join(dir, "setup-token"), SETUP);
    for (const k of KEYS) saved[k] = process.env[k];
    Object.assign(process.env, {
      RATE_LIMIT_MAX: "1000000",
      PAAS_DATA_DIR: dir,
      SETUP_TOKEN_FILE: path.join(dir, "setup-token"),
      PAAS_PUBLIC_IP: "203.0.113.10",
      LOG_LEVEL: "silent",
      DOCKER_HOST: "unix:///nonexistent/docker.sock",
      DOCKER_SOCKET_PATH: "/nonexistent/docker.sock",
      PAAS_PROJECTS_DIR: path.join(dir, "projects"),
      PAAS_MCP_SETUP_LEVEL: level,
    });
    internal = [];
    app = await buildApp();
    app.addHook("onRequest", async (request) => {
      if (request.headers[INTERNAL_CALL_HEADER] === undefined) return;
      internal.push({ url: request.url, authorization: request.headers.authorization, setupHeader: request.headers[SETUP_TOKEN_HEADER] });
    });
    await app.ready();
    return app;
  }

  async function open(level: string): Promise<{ panel: FastifyInstance; session: McpSession }> {
    const panel = await boot(level);
    const session = new McpSession(panel, CRED);
    expect((await session.initialize("instalador-ia")).status).toBe(200);
    // a listagem de projetos consulta os containers: o dublê responde como um Docker sem nenhum
    dockerDuble.responder = () => ({ code: 0, stdout: "" });
    return { panel, session };
  }

  afterEach(async () => {
    await app?.close();
    app = null;
    for (const k of KEYS) {
      if (saved[k] === undefined) delete process.env[k];
      else process.env[k] = saved[k];
    }
    if (dir) await removeDir(dir);
  });

  it("no nível read, uma varredura de segurança nova (fresh) pede admin: 403 insufficient_scope, e nada roda", async () => {
    const { session } = await open("read");
    const scan = await session.tool("read_panel_info", { resource: "security_scan", params: { fresh: "1" } });
    expect(scan.isError).toBe(true);
    expect(scan.data).toMatchObject({ status: 403, error: "insufficient_scope" });
  });

  it("no nível write a varredura nova também pede admin", async () => {
    const { session } = await open("write");
    const scan = await session.tool("read_panel_info", { resource: "security_scan", params: { fresh: "true" } });
    expect(scan.data).toMatchObject({ status: 403, error: "insufficient_scope" });
  });

  it("as chamadas internas levam a credencial derivada no Authorization, nunca o setup token", async () => {
    const { session } = await open("read");
    expect((await session.tool("list_projects")).isError).toBe(false);
    expect((await session.tool("get_access_info")).isError).toBe(false);
    expect(internal.length).toBeGreaterThanOrEqual(2);
    for (const call of internal) {
      expect(call.authorization, call.url).toBe(`Bearer ${CRED}`);
      expect(call.setupHeader, call.url).toBeUndefined();
    }
  });

  for (const level of LEVELS) {
    it(`no nível ${level}, list_projects e get_access_info continuam funcionando`, async () => {
      const { session } = await open(level);
      const list = await session.tool("list_projects");
      expect(list.isError, JSON.stringify(list.data)).toBe(false);
      const info = await session.tool("get_access_info");
      expect(info.isError).toBe(false);
      expect(info.data).toMatchObject({ level, reach: { kind: "panel" }, options: { duringSetup: true } });
      expect(info.data.panelVersion).not.toBeNull();
    });
  }

  it("chamada interna a uma rota da lista de exclusão dá 403, mesmo no nível admin", async () => {
    const panel = await boot("admin");
    const headers = { authorization: `Bearer ${CRED}`, ...internalCallHeaders() };
    for (const [method, url] of [
      ["GET", "/api/settings/mcp"],
      ["GET", "/api/mcp/approvals"],
      ["GET", "/api/setup/status"],
    ] as const) {
      const res = await panel.inject({ method, url, headers });
      expect(res.statusCode, url).toBe(403);
      expect(res.json().error, url).toBe("token_forbidden");
    }
    // o assistente que cria a conta também está fora: nenhuma conta nasce por este caminho
    const criar = await panel.inject({ method: "POST", url: "/api/setup/admin", headers, payload: { username: "admin", password: "MinhaSenha123" } });
    expect(criar.statusCode).toBe(403);
    expect((await panel.setupState.load()).completed).toBe(false);
  });

  it("chamada interna com campo que pede nível maior é recusada pelo nível (refinamento pelo corpo/consulta)", async () => {
    const panel = await boot("read");
    const headers = { authorization: `Bearer ${CRED}`, ...internalCallHeaders() };
    const res = await panel.inject({ method: "GET", url: "/api/security/scan?fresh=1", headers });
    expect(res.statusCode).toBe(403);
    expect(res.json().error).toBe("insufficient_scope");
    // escrita no nível read: recusada pela tabela antes de a rota rodar
    const criar = await panel.inject({ method: "POST", url: "/api/projects", headers: { ...headers, "content-type": "application/json" }, payload: JSON.stringify({ name: "x" }) });
    expect(criar.statusCode).toBe(403);
    expect(criar.json().error).toBe("insufficient_scope");
  });

  it("sem a marca interna (ou com marca errada) a credencial derivada continua 401 em /api", async () => {
    const panel = await boot("admin");
    const bearer = { authorization: `Bearer ${CRED}` };
    expect((await panel.inject({ method: "GET", url: "/api/projects", headers: bearer })).statusCode).toBe(401);
    const errada = { ...bearer, [INTERNAL_CALL_HEADER]: "0".repeat(64) };
    expect((await panel.inject({ method: "GET", url: "/api/projects", headers: errada })).statusCode).toBe(401);
    // com a marca e a credencial certa, a leitura passa
    dockerDuble.responder = () => ({ code: 0, stdout: "" });
    const ok = await panel.inject({ method: "GET", url: "/api/projects", headers: { ...bearer, ...internalCallHeaders() } });
    expect(ok.statusCode).toBe(200);
  });

  it("com a marca interna, só a credencial derivada vale: outro valor, o setup token cru e um token de API dão 401", async () => {
    const panel = await boot("admin");
    for (const value of ["outro-valor", SETUP, "tws_pat_" + "x".repeat(43)]) {
      const res = await panel.inject({ method: "GET", url: "/api/projects", headers: { authorization: `Bearer ${value}`, ...internalCallHeaders() } });
      expect(res.statusCode, value).toBe(401);
    }
    // o setup token no cabeçalho do assistente, com a marca interna, também não abre as rotas de token
    const cabecalho = await panel.inject({ method: "GET", url: "/api/settings/mcp", headers: { [SETUP_TOKEN_HEADER]: CRED, ...internalCallHeaders() } });
    expect(cabecalho.statusCode).toBe(401);
  });

  it("terminada a instalação, a credencial derivada com a marca interna deixa de valer", async () => {
    const panel = await boot("admin");
    const created = await panel.inject({ method: "POST", url: "/api/setup/admin", headers: { [SETUP_TOKEN_HEADER]: SETUP }, payload: { username: "admin", password: "MinhaSenha123" } });
    expect(created.statusCode).toBe(201);
    const res = await panel.inject({ method: "GET", url: "/api/projects", headers: { authorization: `Bearer ${CRED}`, ...internalCallHeaders() } });
    expect(res.statusCode).toBe(401);
  });
});

describe("depois da instalação: tokens comuns no MCP", () => {
  let panel: RealPanel | null = null;
  afterEach(async () => {
    await panel?.close();
    panel = null;
  });

  it("token de leitura: varredura nova pede admin, listagem funciona e a lista de exclusão vale nas chamadas internas", async () => {
    panel = await startRealPanel();
    expect(await enableMcp(panel)).toBe(200);
    const leitura = await panel.createToken({ name: "leitura", scope: "read", reach: "panel" });
    expect(leitura.status).toBe(201);
    const session = new McpSession(panel.app, leitura.token);
    expect((await session.initialize()).status).toBe(200);
    dockerDuble.responder = () => ({ code: 0, stdout: "" });
    const scan = await session.tool("read_panel_info", { resource: "security_scan", params: { fresh: "1" } });
    expect(scan.data).toMatchObject({ status: 403, error: "insufficient_scope" });
    expect((await session.tool("list_projects")).isError).toBe(false);
    const info = await session.tool("get_access_info");
    expect(info.data).toMatchObject({ level: "read", token: "leitura" });

    const admin = await panel.createToken({ name: "admin", scope: "admin", reach: "panel" });
    const headers = { authorization: `Bearer ${admin.token}`, ...internalCallHeaders() };
    const negado = await panel.app.inject({ method: "GET", url: "/api/mcp/approvals", headers });
    expect(negado.statusCode).toBe(403);
    expect(negado.json().error).toBe("token_forbidden");
    expect((await panel.app.inject({ method: "GET", url: "/api/projects", headers })).statusCode).toBe(200);
  });
});
