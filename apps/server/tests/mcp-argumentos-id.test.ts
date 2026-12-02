/**
 * mcp-argumentos-id.test.ts — formato dos ids nos argumentos das ferramentas MCP.
 *
 * Todo id que vira pedaço do caminho da rota interna (projeto, job de deploy, job de segurança) segue o formato de id
 * do painel (letras, números, `_` e `-`, até 64). Fora dele a ferramenta devolve `invalid_arguments` e não faz chamada
 * interna nenhuma. Duas barreiras: o esquema publicado (validado antes de rodar) e o ajudante que monta o caminho.
 */
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { MCP_ID_PATTERN, MCP_TOOLS, findTool, type McpCaller, type ToolContext } from "../src/services/mcp-tools.js";
import { startRealPanel, type RealPanel } from "./helpers/real-panel.js";
import { McpSession, enableMcp } from "./helpers/mcp-client.js";

vi.mock("../src/services/docker-service.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../src/services/docker-service.js")>()),
  listContainers: async () => [],
}));

/** Valores que nunca servem de id: pontos, vazio, barra, ponto codificado, longo demais e outros caracteres. */
const INVALIDOS: Record<string, string> = {
  "dois pontos": "..",
  "um ponto": ".",
  vazio: "",
  "com barra": "a/b",
  "sobe e desce": "../x",
  "barra invertida": "..\\x",
  "pontos codificados": "%2e%2e",
  "pontos codificados em maiúsculas": "%2E%2E",
  "acima de 64": "a".repeat(65),
  "com ponto no meio": "a.b",
  "com espaço": "a b",
  "com interrogação": "a?b",
  "com cerquilha": "a#b",
};

describe("padrão de id", () => {
  const re = new RegExp(MCP_ID_PATTERN);
  it("aceita os ids reais do painel: projeto e job (16 hex), apelido do projeto, UUID do job de segurança, 64 caracteres", () => {
    for (const ok of ["0123456789abcdef", "minha-loja-1a2b", "projeto-a1b2c3", "3f2b8c1e-9d4a-4c7b-8e2f-1a2b3c4d5e6f", "A_b-9", "a".repeat(64)]) {
      expect(re.test(ok), ok).toBe(true);
    }
  });
  it("recusa tudo o que não é id", () => {
    for (const [nome, valor] of Object.entries(INVALIDOS)) expect(re.test(valor), nome).toBe(false);
  });
});

describe("esquema publicado", () => {
  it("todo projectId e jobId das ferramentas tem o padrão de id", () => {
    let vistos = 0;
    for (const tool of MCP_TOOLS) {
      for (const key of ["projectId", "jobId"]) {
        const prop = tool.inputSchema.properties?.[key];
        if (!prop) continue;
        vistos++;
        expect(prop.pattern, `${tool.name}.${key}`).toBe(MCP_ID_PATTERN);
        expect(prop.maxLength, `${tool.name}.${key}`).toBe(64);
      }
    }
    expect(vistos).toBeGreaterThanOrEqual(15);
  });
});

/** Contexto falso: registra cada chamada interna em vez de fazê-la. */
function fakeCtx() {
  const route = vi.fn(async () => ({ ok: true as const, data: { ok: 1 } }));
  const caller = { tokenId: "t", tokenName: "t", scope: "admin", reach: { kind: "panel" }, mcp: {}, ip: "127.0.0.1", authHeaders: {}, setup: false, client: "c" };
  const ctx = { app: {}, caller: caller as unknown as McpCaller, approvals: {}, approved: true, route } as unknown as ToolContext;
  return { ctx, route };
}

/** Ferramentas que montam o caminho com um id, com os outros argumentos que o `run` usa. */
const PELO_CAMINHO: Array<[string, Record<string, unknown>, string]> = [
  ["get_project", {}, "projectId"],
  ["get_project_guardrails", {}, "projectId"],
  ["list_deploys", {}, "projectId"],
  ["get_deploy", { projectId: "p1" }, "jobId"],
  ["get_deploy", { jobId: "j1" }, "projectId"],
  ["get_logs", {}, "projectId"],
  ["get_project_https", {}, "projectId"],
  ["get_security_job", {}, "jobId"],
  ["get_project_metrics", {}, "projectId"],
  ["update_project", { name: "x" }, "projectId"],
  ["add_domain", { domain: "a.example.com" }, "projectId"],
  ["deploy_project", {}, "projectId"],
  ["restart_project", {}, "projectId"],
  ["recreate_project", {}, "projectId"],
];

describe("segunda barreira: o caminho é montado sem depender do esquema", () => {
  it.each(PELO_CAMINHO)("%s recusa '..', '.', vazio, '/' e '\\' em %s sem chamada interna", async (name, outros, key) => {
    const tool = findTool(name)!;
    for (const ruim of ["..", ".", "", "a/b", "/", "..\\x"]) {
      const { ctx, route } = fakeCtx();
      const res = await tool.run(ctx, { ...outros, [key]: ruim });
      expect(res, `${name} ${key}=${JSON.stringify(ruim)}`).toEqual({ ok: false, status: 400, error: "invalid_arguments", message: `argumentos.${key}: formato inválido` });
      expect(route).not.toHaveBeenCalled();
    }
  });

  it("o resto sai codificado: um ponto codificado nunca vira segmento de ponto", async () => {
    const { ctx, route } = fakeCtx();
    await findTool("get_logs")!.run(ctx, { projectId: "%2e%2e", tail: 5 });
    expect(route).toHaveBeenCalledWith("GET", "/api/projects/%252e%252e/logs?tail=5");
    const outro = fakeCtx();
    await findTool("get_deploy")!.run(outro.ctx, { projectId: "a b", jobId: "x.y" });
    expect(outro.route).toHaveBeenCalledWith("GET", "/api/projects/a%20b/jobs/x.y");
  });

  it("restart_project não para o projeto quando o id é recusado", async () => {
    const { ctx, route } = fakeCtx();
    expect((await findTool("restart_project")!.run(ctx, { projectId: ".." })).ok).toBe(false);
    expect(route).not.toHaveBeenCalled();
  });

  it("outro erro da ferramenta continua sendo erro (não vira invalid_arguments)", async () => {
    const { ctx } = fakeCtx();
    (ctx as unknown as { route: () => Promise<never> }).route = async () => {
      throw new Error("falhou");
    };
    await expect(findTool("get_project")!.run(ctx, { projectId: "p1" })).rejects.toThrow("falhou");
  });

  it("id normal: a chamada interna é a mesma de antes", async () => {
    const { ctx, route } = fakeCtx();
    await findTool("get_deploy")!.run(ctx, { projectId: "0123456789abcdef", jobId: "fedcba9876543210" });
    expect(route).toHaveBeenCalledWith("GET", "/api/projects/0123456789abcdef/jobs/fedcba9876543210");
    const seg = fakeCtx();
    await findTool("get_security_job")!.run(seg.ctx, { jobId: "3f2b8c1e-9d4a-4c7b-8e2f-1a2b3c4d5e6f" });
    expect(seg.route).toHaveBeenCalledWith("GET", "/api/security/jobs/3f2b8c1e-9d4a-4c7b-8e2f-1a2b3c4d5e6f");
  });
});

describe("no painel real: recusado antes de qualquer chamada interna", () => {
  let panel: RealPanel;
  let A = "";
  let token = "";
  /** Caminhos que chegaram ao Fastify sem ser o próprio /mcp (as chamadas internas das ferramentas). */
  const internas: string[] = [];

  beforeAll(async () => {
    panel = await startRealPanel({
      beforeReady: (app) =>
        app.addHook("onRequest", async (request) => {
          if (!request.url.startsWith("/mcp")) internas.push(request.url);
        }),
    });
    A = await panel.createProject("Fazenda", "fazenda.example.com");
    expect(await enableMcp(panel)).toBe(200);
    const res = await panel.createToken({ name: "ia", scope: "admin", reach: "panel", mcp: { metrics: true } });
    expect(res.status, JSON.stringify(res.json)).toBe(201);
    token = res.token;
  }, 120_000);
  afterAll(async () => panel?.close());

  async function session(): Promise<McpSession> {
    const s = new McpSession(panel.app, token);
    await s.initialize();
    internas.length = 0;
    return s;
  }

  it.each(Object.entries(INVALIDOS))("get_logs com projectId %s: invalid_arguments e nenhuma chamada interna", async (_nome, valor) => {
    const s = await session();
    const res = await s.tool("get_logs", { projectId: valor });
    expect(res.isError).toBe(true);
    expect(res.data.error).toBe("invalid_arguments");
    expect(res.data.status).toBe(400);
    expect(internas).toEqual([]);
  });

  it.each(Object.entries(INVALIDOS))("get_deploy com jobId %s: invalid_arguments e nenhuma chamada interna", async (_nome, valor) => {
    const s = await session();
    const res = await s.tool("get_deploy", { projectId: A, jobId: valor });
    expect(res.data.error).toBe("invalid_arguments");
    expect(internas).toEqual([]);
  });

  it("'..' em qualquer ferramenta com id no caminho: invalid_arguments, nenhuma chamada interna, nada muda", async () => {
    const s = await session();
    const antes = await panel.app.deployService.getProject(A);
    for (const [name, outros, key] of PELO_CAMINHO) {
      const res = await s.tool(name, { ...(outros.projectId ? { projectId: A } : {}), ...(outros.jobId ? { jobId: "0123456789abcdef" } : {}), ...pickExtra(outros), [key]: ".." });
      expect(res.data.error, `${name}.${key}`).toBe("invalid_arguments");
    }
    expect(internas).toEqual([]);
    expect(await panel.app.deployService.getProject(A)).toEqual(antes);
  });

  it("chamadas normais continuam iguais: id, apelido, job de deploy e job de segurança", async () => {
    const s = await session();
    const porId = await s.tool("get_project", { projectId: A });
    expect(porId.isError).toBe(false);
    expect(porId.data.project.id).toBe(A);
    const porApelido = await s.tool("get_project", { projectId: "fazenda" });
    expect(porApelido.data.project.id).toBe(A);
    const logs = await s.tool("get_logs", { projectId: A, tail: 5 });
    expect(logs.data?.error).not.toBe("invalid_arguments");
    const job = await s.tool("get_deploy", { projectId: A, jobId: "fedcba9876543210" });
    expect(job.data.error).toBe("job_not_found");
    const segJob = await s.tool("get_security_job", { jobId: "3f2b8c1e-9d4a-4c7b-8e2f-1a2b3c4d5e6f" });
    expect(segJob.data.error).toBe("job_not_found");
    expect(internas).toEqual([
      `/api/projects/${A}`,
      "/api/projects/fazenda",
      `/api/projects/${A}/logs?tail=5`,
      `/api/projects/${A}/jobs/fedcba9876543210`,
      "/api/security/jobs/3f2b8c1e-9d4a-4c7b-8e2f-1a2b3c4d5e6f",
    ]);
  });

  it("tools/list publica o padrão de id para o cliente", async () => {
    const s = await session();
    const tools = (await s.call("tools/list")).json.result.tools as Array<{ name: string; inputSchema: { properties: Record<string, { pattern?: string }> } }>;
    const deploy = tools.find((t) => t.name === "get_deploy")!;
    expect(deploy.inputSchema.properties.projectId!.pattern).toBe(MCP_ID_PATTERN);
    expect(deploy.inputSchema.properties.jobId!.pattern).toBe(MCP_ID_PATTERN);
    expect(tools.find((t) => t.name === "get_security_job")!.inputSchema.properties.jobId!.pattern).toBe(MCP_ID_PATTERN);
  });
});

/** Os argumentos extras de cada ferramenta (fora projectId e jobId). */
function pickExtra(outros: Record<string, unknown>): Record<string, unknown> {
  const { projectId: _p, jobId: _j, ...rest } = outros;
  return rest;
}
