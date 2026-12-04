/**
 * routes-backups.test.ts — API de Configurações → Backups e da aba Backups do
 * projeto: sessão obrigatória, validação dos corpos, quem pediu (actor),
 * Cache-Control: no-store onde a senha passa e o formato dos erros.
 * O serviço é um dublê (a regra está em backup-service.test.ts).
 */
import rateLimit from "@fastify/rate-limit";
import Fastify, { type FastifyInstance } from "fastify";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { SETUP_TOKEN_HEADER } from "@paas/core";
import authRoutes from "../src/routes/auth.js";
import backupsRoutes from "../src/routes/backups.js";
import setupRoutes from "../src/routes/setup.js";
import { httpError } from "../src/services/http-error.js";
import { buildAuthTestApp, closeAuthTestApp, sessionCookieOf, type AuthTestContext } from "./test-utils.js";

const SETUP = "token-de-teste";
const PASSWORD = "MinhaSenha123";

let ctx: AuthTestContext;
let app: FastifyInstance;
let cookie: string;

const service = {
  status: vi.fn(async () => ({ ok: "status" })),
  setDestination: vi.fn(async () => ({ ok: "dest" })),
  testDestination: vi.fn(async () => ({ ok: "test" })),
  removeDestination: vi.fn(async () => ({ ok: "rm" })),
  setEncryption: vi.fn(async () => ({ ok: "enc" })),
  setPassword: vi.fn(async () => ({ ok: "pw" })),
  suggestPassword: vi.fn(() => "frase-sugerida-123"),
  revealPassword: vi.fn(async () => "a-senha-dos-backups"),
  testPassword: vi.fn(async () => ({ ok: true, message: "certa" })),
  updateTarget: vi.fn(async () => undefined),
  runNow: vi.fn(async () => ({ id: "r1" })),
  points: vi.fn(async () => [{ fileName: "2026-10-14_03-00.7z" }]),
  restore: vi.fn(async () => ({ id: "r2" })),
  record: vi.fn(async () => ({ id: "r1", status: "running" })),
  projectView: vi.fn(async () => ({ target: { id: "project:p1" } })),
  detectProject: vi.fn(async () => ({})),
  catalog: vi.fn(async () => ({ panel: [], email: [], projects: [] })),
  verify: vi.fn(async () => ({ id: "r3", operation: "verify" })),
  updateDefaults: vi.fn(async () => undefined),
  applyDefaults: vi.fn(async () => ({ applied: [{ id: "p1", name: "Loja" }], missing: [] })),
  useDefaults: vi.fn(async () => undefined),
  updateRestoreCheck: vi.fn(async () => ({ settings: null })),
  runRestoreCheck: vi.fn(async () => ({ id: "r9", operation: "restore_check" })),
  cancelRestoreCheck: vi.fn(async () => ({ ok: "cancel" })),
  cancel: vi.fn(async (id: string, actor: string, canSee: (r: { target: string }) => boolean) => {
    void canSee;
    return { id, status: "running", cancel: { by: actor, stage: "dump", at: "x", localKept: false } };
  }),
};

beforeEach(async () => {
  for (const fn of Object.values(service)) fn.mockClear();
  ctx = await buildAuthTestApp(SETUP);
  app = ctx.app;
  app.decorate("backupService", service as unknown as FastifyInstance["backupService"]);
  await app.register(authRoutes);
  await app.register(setupRoutes);
  await app.register(backupsRoutes);
  await app.inject({
    method: "POST",
    url: "/api/setup/admin",
    headers: { [SETUP_TOKEN_HEADER]: SETUP },
    payload: { username: "admin", password: PASSWORD },
  });
  const login = await app.inject({ method: "POST", url: "/api/auth/login", payload: { username: "admin", password: PASSWORD } });
  cookie = sessionCookieOf(login);
});

afterEach(async () => {
  await closeAuthTestApp(ctx);
});

function call(method: "GET" | "PUT" | "POST" | "DELETE", url: string, payload?: unknown) {
  return app.inject({ method, url, headers: { cookie }, ...(payload !== undefined ? { payload: payload as Record<string, unknown> } : {}) });
}

const DEST = { provider: "r2", endpoint: "https://abc.r2.cloudflarestorage.com", region: "auto", bucket: "meus-backups", accessKeyId: "AKIA1234", secretAccessKey: "s" };

describe("rotas de backups", () => {
  it("sem sessão: 401", async () => {
    const res = await app.inject({ method: "GET", url: "/api/backups" });
    expect(res.statusCode).toBe(401);
  });

  it("só com o setup token (setup pendente, sem sessão): 401 em todas, nunca 500", async () => {
    const fresh = await buildAuthTestApp(SETUP);
    fresh.app.decorate("backupService", service as unknown as FastifyInstance["backupService"]);
    await fresh.app.register(backupsRoutes);
    const token = { [SETUP_TOKEN_HEADER]: SETUP };
    const routes: Array<["GET" | "PUT" | "POST" | "DELETE", string, unknown?]> = [
      ["GET", "/api/backups"],
      ["PUT", "/api/backups/destination", DEST],
      ["POST", "/api/backups/destination/test"],
      ["DELETE", "/api/backups/destination"],
      ["PUT", "/api/backups/defaults", { frequencyHours: 6 }],
      ["POST", "/api/backups/defaults/apply", { projectIds: ["p1"] }],
      ["POST", "/api/backups/password/reveal", { loginPassword: "x" }],
      ["PUT", "/api/backups/targets/panel", { frequencyHours: 6 }],
      ["POST", "/api/backups/targets/project:p1/use-defaults"],
      ["POST", "/api/backups/targets/panel/run"],
      ["POST", "/api/backups/verify", {}],
      ["GET", "/api/backups/projects/p1"],
      ["GET", "/api/backups/catalog"],
      ["PUT", "/api/backups/projects/p1/restore-check", { enabled: false }],
      ["POST", "/api/backups/projects/p1/restore-check/run", { confirm: "x" }],
      ["POST", "/api/backups/projects/p1/restore-check/cancel", {}],
      ["POST", "/api/backups/records/r1/cancel"],
    ];
    for (const [method, url, payload] of routes) {
      const res = await fresh.app.inject({ method, url, headers: token, ...(payload !== undefined ? { payload: payload as Record<string, unknown> } : {}) });
      expect(res.statusCode, `${method} ${url}`).toBe(401);
      expect(res.json()).toMatchObject({ error: "unauthorized" });
    }
    for (const fn of Object.values(service)) expect(fn).not.toHaveBeenCalled();
    await closeAuthTestApp(fresh);
  });

  it("situação, destino, teste e desconectar", async () => {
    expect((await call("GET", "/api/backups")).json()).toEqual({ ok: "status" });
    expect((await call("PUT", "/api/backups/destination", DEST)).statusCode).toBe(200);
    expect(service.setDestination).toHaveBeenCalledWith(DEST, "admin");
    expect((await call("PUT", "/api/backups/destination", { ...DEST, bucket: "Maiúsculo" })).statusCode).toBe(400);
    expect((await call("PUT", "/api/backups/destination", { ...DEST, extra: 1 })).statusCode).toBe(400);
    expect((await call("PUT", "/api/backups/destination", { ...DEST, provider: "drive" })).statusCode).toBe(400);
    expect((await call("POST", "/api/backups/destination/test")).json()).toEqual({ ok: "test" });
    expect((await call("DELETE", "/api/backups/destination")).json()).toEqual({ ok: "rm" });
  });

  it("criptografia e senha", async () => {
    await call("PUT", "/api/backups/encryption", { enabled: false });
    expect(service.setEncryption).toHaveBeenCalledWith(false, "admin");
    await call("PUT", "/api/backups/password", { password: "frase-bem-comprida", acknowledged: true });
    expect(service.setPassword).toHaveBeenCalledWith("frase-bem-comprida", true, "admin");
    expect((await call("PUT", "/api/backups/password", { password: "x" })).statusCode).toBe(400);
    const suggest = await call("GET", "/api/backups/password/suggest");
    expect(suggest.json()).toEqual({ password: "frase-sugerida-123" });
    expect(suggest.headers["cache-control"]).toBe("no-store");
  });

  it("ver a senha: confirma a senha de login, no-store", async () => {
    const res = await call("POST", "/api/backups/password/reveal", { loginPassword: PASSWORD });
    expect(res.json()).toEqual({ password: "a-senha-dos-backups" });
    expect(res.headers["cache-control"]).toBe("no-store");
    expect(service.revealPassword).toHaveBeenCalledWith(expect.any(String), PASSWORD, "admin");
    expect((await call("POST", "/api/backups/password/reveal", {})).statusCode).toBe(400);
    service.revealPassword.mockRejectedValueOnce(httpError(401, "invalid_login_password", "Senha de login incorreta."));
    const denied = await call("POST", "/api/backups/password/reveal", { loginPassword: "x" });
    expect(denied.statusCode).toBe(401);
    expect(denied.json()).toEqual({ error: "invalid_login_password", message: "Senha de login incorreta." });
    const t = await call("POST", "/api/backups/password/test", { password: "frase" });
    expect(t.json()).toEqual({ ok: true, message: "certa" });
  });

  it("itens: configurar, fazer agora, datas e restaurar", async () => {
    const put = await call("PUT", "/api/backups/targets/project:p1", { frequencyHours: 12, choices: { "db:db": false } });
    expect(put.statusCode).toBe(204);
    expect(service.updateTarget).toHaveBeenCalledWith("project:p1", { frequencyHours: 12, choices: { "db:db": false } }, "admin");
    expect((await call("PUT", "/api/backups/targets/project:p1", { frequencyHours: 8 })).statusCode).toBe(400);
    expect((await call("PUT", "/api/backups/targets/outra-coisa", {})).statusCode).toBe(400);
    expect((await call("POST", "/api/backups/targets/panel/run")).json()).toEqual({ id: "r1" });
    expect(service.runNow).toHaveBeenCalledWith("panel", "admin", "full"); // sem corpo: completo, como antes
    expect((await call("GET", "/api/backups/targets/email/points")).json()).toEqual({ points: [{ fileName: "2026-10-14_03-00.7z" }] });
    const restore = await call("POST", "/api/backups/targets/project:p1/restore", { fileName: "2026-10-14_03-00.7z", source: "local", confirm: "Loja", currentPassword: PASSWORD });
    expect(restore.json()).toEqual({ id: "r2" });
    expect(restore.headers["cache-control"]).toBe("no-store");
    // a senha e o código não seguem para o serviço
    expect(service.restore).toHaveBeenCalledWith("project:p1", { fileName: "2026-10-14_03-00.7z", source: "local", confirm: "Loja" }, "admin");
    expect((await call("POST", "/api/backups/targets/project:p1/restore", { fileName: "x", source: "ftp", confirm: "" })).statusCode).toBe(400);
    expect((await call("GET", "/api/backups/records/r1")).json()).toEqual({ id: "r1", status: "running" });
  });

  it("registro do backup em andamento: a mesma rota devolve o progress (fase, bytes, total, taxa, previsão) como o serviço tem", async () => {
    const progress = { phase: "upload", bytesDone: 52_428_800, bytesTotal: 104_857_600, totalEstimated: false, bytesPerSecond: 5_242_880, etaSeconds: 10 };
    service.record.mockResolvedValueOnce({ id: "r1", status: "running", progress } as never);
    const res = await call("GET", "/api/backups/records/r1");
    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({ id: "r1", status: "running", progress });
    expect(service.record).toHaveBeenCalledWith("r1");
    // terminado: sem o campo
    service.record.mockResolvedValueOnce({ id: "r1", status: "success" } as never);
    expect((await call("GET", "/api/backups/records/r1")).json()).toEqual({ id: "r1", status: "success" });
  });

  it("restaurar (projeto, painel e e-mail) exige a senha de login: 401 sem ela ou com ela errada", async () => {
    const body = { fileName: "2026-10-14_03-00.7z", source: "local", confirm: "Loja" };
    const without = await call("POST", "/api/backups/targets/project:p1/restore", body);
    expect(without.statusCode).toBe(401);
    expect(without.json().error).toBe("invalid_current_password");
    const wrong = await call("POST", "/api/backups/targets/project:p1/restore", { ...body, currentPassword: "errada" });
    expect(wrong.json().error).toBe("invalid_current_password");
    expect(service.restore).not.toHaveBeenCalled();
    for (const t of ["email", "panel"]) {
      expect((await call("POST", `/api/backups/targets/${t}/restore`, { ...body, confirm: t })).statusCode).toBe(401);
    }
    expect(service.restore).not.toHaveBeenCalled();
    expect((await call("POST", "/api/backups/targets/email/restore", { ...body, confirm: "e-mail", currentPassword: PASSWORD })).statusCode).toBe(200);
    expect((await call("POST", "/api/backups/targets/panel/restore", { ...body, confirm: "painel", currentPassword: PASSWORD })).statusCode).toBe(200);
    expect(service.restore).toHaveBeenCalledTimes(2);
  });

  it("restaurar um projeto: erro do serviço volta com o código e não conta como senha certa", async () => {
    service.restore.mockRejectedValueOnce(httpError(400, "confirm_mismatch", "Para confirmar, digite exatamente: Loja"));
    const res = await call("POST", "/api/backups/targets/project:p1/restore", { fileName: "2026-10-14_03-00.7z", source: "local", confirm: "x", currentPassword: PASSWORD });
    expect(res.statusCode).toBe(400);
    expect(res.json().error).toBe("confirm_mismatch");
  });

  it("restaurar com token de API (sem como digitar a senha), em qualquer alvo: 403, sem chamar o serviço", async () => {
    const tokenApp = Fastify({ logger: false });
    tokenApp.decorateRequest("session", null as never);
    tokenApp.addHook("onRequest", async (request) => {
      (request as unknown as { session: unknown }).session = { token: "t1", username: "ci" };
    });
    tokenApp.decorate("backupService", service as unknown as FastifyInstance["backupService"]);
    await tokenApp.register(backupsRoutes);
    for (const t of ["project:p1", "email", "panel"]) {
      const res = await tokenApp.inject({
        method: "POST",
        url: `/api/backups/targets/${t}/restore`,
        payload: { fileName: "2026-10-14_03-00.7z", source: "local", confirm: "Loja", currentPassword: PASSWORD },
      });
      expect(res.statusCode, t).toBe(403);
      expect(res.json().error).toBe("token_forbidden");
    }
    expect(service.restore).not.toHaveBeenCalled();
    await tokenApp.close();
  });

  it("padrão dos projetos, Aplicar também e Voltar ao padrão", async () => {
    const put = await call("PUT", "/api/backups/defaults", { enabled: true, frequencyHours: 6, localKeep: 8, remoteKeep: 30 });
    expect(put.statusCode).toBe(204);
    expect(service.updateDefaults).toHaveBeenCalledWith({ enabled: true, frequencyHours: 6, localKeep: 8, remoteKeep: 30 }, "admin");
    expect((await call("PUT", "/api/backups/defaults", { frequencyHours: 8 })).statusCode).toBe(400);
    expect((await call("PUT", "/api/backups/defaults", { choices: { "db:db": false } })).statusCode).toBe(400);
    expect((await call("PUT", "/api/backups/defaults", { localKeep: 0 })).statusCode).toBe(400);
    const apply = await call("POST", "/api/backups/defaults/apply", { projectIds: ["p1"] });
    expect(apply.json()).toEqual({ applied: [{ id: "p1", name: "Loja" }], missing: [] });
    expect(service.applyDefaults).toHaveBeenCalledWith(["p1"], "admin");
    expect((await call("POST", "/api/backups/defaults/apply", { projectIds: [] })).statusCode).toBe(400);
    expect((await call("POST", "/api/backups/defaults/apply", { projectIds: ["../x"] })).statusCode).toBe(400);
    expect((await call("POST", "/api/backups/targets/project:p1/use-defaults")).statusCode).toBe(204);
    expect(service.useDefaults).toHaveBeenCalledWith("project:p1", "admin");
  });

  it("aba do projeto, detectar de novo e catálogo", async () => {
    expect((await call("GET", "/api/backups/projects/p1")).json()).toEqual({ target: { id: "project:p1" } });
    await call("POST", "/api/backups/projects/p1/detect");
    expect(service.detectProject).toHaveBeenCalledWith("p1");
    expect((await call("GET", "/api/backups/catalog")).json()).toEqual({ panel: [], email: [], projects: [] });
  });

  it("teste de restauração: ligar/desligar, frequência e Testar restauração, corpo validado, sem cache", async () => {
    const body = { enabled: true, frequency: "daily" };
    const put = await call("PUT", "/api/backups/projects/p1/restore-check", body);
    expect(put.statusCode).toBe(200);
    expect(put.headers["cache-control"]).toBe("no-store");
    expect(service.updateRestoreCheck).toHaveBeenCalledWith("p1", body, "admin");
    await call("PUT", "/api/backups/projects/p1/restore-check", { enabled: false });
    expect(service.updateRestoreCheck).toHaveBeenLastCalledWith("p1", { enabled: false }, "admin");
    // o destino em outro projeto não existe mais: o corpo antigo é recusado
    for (const bad of [{}, { enabled: true, frequency: "hourly" }, { enabled: true, destinationId: "p2" }, { enabled: true, confirm: "x" }, { enabled: true, extra: 1 }]) {
      expect((await call("PUT", "/api/backups/projects/p1/restore-check", bad)).statusCode, JSON.stringify(bad)).toBe(400);
    }
    const run = await call("POST", "/api/backups/projects/p1/restore-check/run", {});
    expect(run.json()).toEqual({ id: "r9", operation: "restore_check" });
    expect(run.headers["cache-control"]).toBe("no-store");
    expect(service.runRestoreCheck).toHaveBeenCalledWith("p1", "admin");
    service.runRestoreCheck.mockRejectedValueOnce(httpError(409, "no_backup", "Ainda não há backup deste projeto para testar."));
    expect((await call("POST", "/api/backups/projects/p1/restore-check/run", {})).json().error).toBe("no_backup");
    // "Cancelar teste"
    const cancel = await call("POST", "/api/backups/projects/p1/restore-check/cancel", {});
    expect(cancel.statusCode).toBe(200);
    expect(cancel.headers["cache-control"]).toBe("no-store");
    expect(service.cancelRestoreCheck).toHaveBeenCalledWith("p1", "admin");
    service.cancelRestoreCheck.mockRejectedValueOnce(httpError(409, "restore_check_not_running", "Nenhum teste de restauração deste projeto está na fila ou em andamento."));
    expect((await call("POST", "/api/backups/projects/p1/restore-check/cancel", {})).json().error).toBe("restore_check_not_running");
  });

  it("Conferir um, todos do item e todos: corpo validado, sem cache", async () => {
    const one = await call("POST", "/api/backups/targets/project:p1/verify", { fileName: "2026-10-14_03-00.7z" });
    expect(one.json()).toEqual({ id: "r3", operation: "verify" });
    expect(one.headers["cache-control"]).toBe("no-store");
    expect(service.verify).toHaveBeenCalledWith("project:p1", { fileName: "2026-10-14_03-00.7z" }, "admin");
    await call("POST", "/api/backups/targets/panel/verify", {});
    expect(service.verify).toHaveBeenLastCalledWith("panel", {}, "admin");
    await call("POST", "/api/backups/targets/panel/verify");
    expect(service.verify).toHaveBeenLastCalledWith("panel", {}, "admin");
    await call("POST", "/api/backups/targets/email/verify", { fileName: "a.7z", where: "remote", password: "senha-antiga" });
    expect(service.verify).toHaveBeenLastCalledWith("email", { fileName: "a.7z", where: "remote", password: "senha-antiga" }, "admin");
    for (const body of [{ where: "ftp" }, { fileName: "" }, { password: "" }, { cmd: "x" }]) {
      expect((await call("POST", "/api/backups/targets/panel/verify", body)).statusCode, JSON.stringify(body)).toBe(400);
    }
    const all = await call("POST", "/api/backups/verify", {});
    expect(all.statusCode).toBe(200);
    expect(service.verify).toHaveBeenLastCalledWith("all", {}, "admin");
    await call("POST", "/api/backups/verify");
    expect(service.verify).toHaveBeenLastCalledWith("all", {}, "admin");
    expect((await call("POST", "/api/backups/verify", { fileName: "a.7z" })).statusCode).toBe(400);
    service.verify.mockRejectedValueOnce(httpError(409, "no_destination", "Conecte um armazenamento externo."));
    expect((await call("POST", "/api/backups/verify", { where: "remote" })).json().error).toBe("no_destination");
  });

  describe("Fazer backup agora com escopo (só do banco de dados)", () => {
    const RUN = "/api/backups/targets/project:p1/run";

    it("sem corpo, corpo vazio ou null: completo, como antes", async () => {
      expect((await call("POST", RUN)).statusCode).toBe(200);
      expect(service.runNow).toHaveBeenLastCalledWith("project:p1", "admin", "full");
      expect((await call("POST", RUN, {})).statusCode).toBe(200);
      expect(service.runNow).toHaveBeenLastCalledWith("project:p1", "admin", "full");
      const nulo = await app.inject({ method: "POST", url: RUN, headers: { cookie, "content-type": "application/json" }, payload: "null" });
      expect(nulo.statusCode).toBe(200);
      expect(service.runNow).toHaveBeenLastCalledWith("project:p1", "admin", "full");
      expect(service.runNow).toHaveBeenCalledTimes(3);
    });

    it("escopo database e full chegam ao serviço como foram pedidos", async () => {
      const res = await call("POST", RUN, { scope: "database" });
      expect(res.statusCode).toBe(200);
      expect(res.json()).toEqual({ id: "r1" });
      expect(service.runNow).toHaveBeenLastCalledWith("project:p1", "admin", "database");
      await call("POST", RUN, { scope: "full" });
      expect(service.runNow).toHaveBeenLastCalledWith("project:p1", "admin", "full");
    });

    it("escopo inválido, de outro tipo ou campo desconhecido: 400 sem chamar o serviço", async () => {
      const ruins: unknown[] = [
        { scope: "banco" },
        { scope: "DATABASE" },
        { scope: "" },
        { scope: null },
        { scope: 1 },
        { scope: ["database"] },
        { scope: { "0": "database" } },
        { scope: "database", extra: true },
        { tipo: "database" },
        ["database"],
        "database",
      ];
      for (const body of ruins) {
        const res = await app.inject({ method: "POST", url: RUN, headers: { cookie, "content-type": "application/json" }, payload: JSON.stringify(body) });
        expect(res.statusCode, JSON.stringify(body)).toBe(400);
      }
      expect(service.runNow).not.toHaveBeenCalled();
    });

    it("alvo inválido continua 400; os erros do serviço saem com o código (alvo sem banco, painel, já sem deploy)", async () => {
      expect((await call("POST", "/api/backups/targets/outra-coisa/run", { scope: "database" })).statusCode).toBe(400);
      service.runNow.mockRejectedValueOnce(httpError(400, "no_databases", "Este projeto não tem banco de dados."));
      const semBanco = await call("POST", RUN, { scope: "database" });
      expect(semBanco.statusCode).toBe(400);
      expect(semBanco.json()).toMatchObject({ error: "no_databases", message: "Este projeto não tem banco de dados." });
      service.runNow.mockRejectedValueOnce(httpError(400, "scope_not_supported", "Só para projetos."));
      const painel = await call("POST", "/api/backups/targets/panel/run", { scope: "database" });
      expect(painel.statusCode).toBe(400);
      expect(painel.json().error).toBe("scope_not_supported");
      service.runNow.mockRejectedValueOnce(httpError(409, "not_deployed", "Faça o primeiro deploy."));
      const conflito = await call("POST", RUN, { scope: "database" });
      expect(conflito.statusCode).toBe(409);
      expect(conflito.json().error).toBe("not_deployed");
    });

    it("bancos escolhidos só para esta execução chegam ao serviço; corpo inválido é 400 sem chamar o serviço", async () => {
      const ok = await call("POST", RUN, { scope: "database", excludedDatabases: { "db:db": ["dados_publicos"] } });
      expect(ok.statusCode).toBe(200);
      expect(service.runNow).toHaveBeenLastCalledWith("project:p1", "admin", "database", { excludedDatabases: { "db:db": ["dados_publicos"] } });
      await call("POST", RUN, { excludedDatabases: {} });
      expect(service.runNow).toHaveBeenLastCalledWith("project:p1", "admin", "full", { excludedDatabases: {} });
      // no limite: 128 caracteres
      expect((await call("POST", RUN, { excludedDatabases: { "db:db": ["x".repeat(128)] } })).statusCode).toBe(200);
      service.runNow.mockClear();
      const ruins: unknown[] = [
        { excludedDatabases: [] },
        { excludedDatabases: null },
        { excludedDatabases: { db: ["x"] } },
        { excludedDatabases: { "db:a/b": ["x"] } },
        { excludedDatabases: { "db:db": "x" } },
        { excludedDatabases: { "db:db": [""] } },
        { excludedDatabases: { "db:db": [1] } },
        { excludedDatabases: { "db:db": ["x".repeat(129)] } },
        { excludedDatabases: { "db:db": ["a\u0000b"] } },
        { excludedDatabases: { "db:db": Array.from({ length: 501 }, (_, i) => `b${i}`) } },
        { excludedDatabases: Object.fromEntries(Array.from({ length: 51 }, (_, i) => [`db:s${i}`, []])) },
      ];
      for (const body of ruins) {
        const res = await app.inject({ method: "POST", url: RUN, headers: { cookie, "content-type": "application/json" }, payload: JSON.stringify(body) });
        expect(res.statusCode, JSON.stringify(body).slice(0, 80)).toBe(400);
      }
      expect(service.runNow).not.toHaveBeenCalled();
    });

    it("a configuração aceita os bancos desmarcados e recusa os inválidos", async () => {
      const PUT = "/api/backups/targets/project:p1";
      expect((await call("PUT", PUT, { excludedDatabases: { "db:db": ["dados_publicos"] } })).statusCode).toBe(204);
      expect(service.updateTarget).toHaveBeenLastCalledWith("project:p1", { excludedDatabases: { "db:db": ["dados_publicos"] } }, "admin");
      service.updateTarget.mockClear();
      for (const body of [{ excludedDatabases: { "db:db": [""] } }, { excludedDatabases: { x: [] } }, { excludedDatabases: { "db:db": [true] } }]) {
        expect((await call("PUT", PUT, body)).statusCode, JSON.stringify(body)).toBe(400);
      }
      expect(service.updateTarget).not.toHaveBeenCalled();
    });

    it("sem sessão: 401, mesmo com o escopo", async () => {
      const res = await app.inject({ method: "POST", url: RUN, payload: { scope: "database" } });
      expect(res.statusCode).toBe(401);
      expect(service.runNow).not.toHaveBeenCalled();
    });
  });

  describe("Cancelar backup (POST /api/backups/records/:id/cancel)", () => {
    it("limite de 20 pedidos por minuto: o 21.º recebe 429 sem chegar ao serviço", async () => {
      // app próprio com o limite ligado, como na produção (o app comum destes testes não registra o plugin)
      const limited = await buildAuthTestApp(SETUP);
      try {
        await limited.app.register(rateLimit, { global: false });
        limited.app.decorate("backupService", service as unknown as FastifyInstance["backupService"]);
        await limited.app.register(authRoutes);
        await limited.app.register(setupRoutes);
        await limited.app.register(backupsRoutes);
        await limited.app.inject({ method: "POST", url: "/api/setup/admin", headers: { [SETUP_TOKEN_HEADER]: SETUP }, payload: { username: "admin", password: PASSWORD } });
        const login = await limited.app.inject({ method: "POST", url: "/api/auth/login", payload: { username: "admin", password: PASSWORD } });
        const headers = { cookie: sessionCookieOf(login) };
        const post = () => limited.app.inject({ method: "POST", url: "/api/backups/records/a1b2c3d4e5f6/cancel", headers });
        for (let i = 0; i < 20; i++) expect((await post()).statusCode).toBe(200);
        expect((await post()).statusCode).toBe(429);
        expect(service.cancel).toHaveBeenCalledTimes(20);
      } finally {
        await closeAuthTestApp(limited);
      }
    });

    it("chega ao serviço com o id e quem pediu (auditoria); sessão humana alcança qualquer registro; sem cache", async () => {
      const res = await call("POST", "/api/backups/records/a1b2c3d4e5f6/cancel");
      expect(res.statusCode).toBe(200);
      expect(res.headers["cache-control"]).toBe("no-store");
      expect(res.json()).toMatchObject({ id: "a1b2c3d4e5f6", cancel: { by: "admin", stage: "dump" } });
      expect(service.cancel).toHaveBeenCalledTimes(1);
      const [id, actor, canSee] = service.cancel.mock.calls[0]!;
      expect([id, actor]).toEqual(["a1b2c3d4e5f6", "admin"]);
      for (const target of ["panel", "email", "project:p1"]) expect(canSee({ target })).toBe(true);
    });

    it("id inválido (shell, ponto, barra, longo): 400 sem chamar o serviço", async () => {
      for (const id of ["a;b", "a.b", "a%20b", "x".repeat(65), "a$b", "%24(id)"]) {
        const res = await call("POST", `/api/backups/records/${id}/cancel`);
        expect(res.statusCode, id).toBe(400);
      }
      // ".." vira outro caminho: nenhuma rota, nada chamado
      expect((await call("POST", "/api/backups/records/%2e%2e/cancel")).statusCode).toBe(404);
      expect(service.cancel).not.toHaveBeenCalled();
    });

    it("os erros do serviço saem com o código: já terminou, não cancelável, ponto sem volta, inexistente", async () => {
      const cases: Array<[number, string]> = [
        [409, "backup_not_running"],
        [409, "not_cancellable"],
        [409, "cancel_too_late"],
        [404, "not_found"],
      ];
      for (const [status, code] of cases) {
        service.cancel.mockRejectedValueOnce(httpError(status, code, `mensagem ${code}`));
        const res = await call("POST", "/api/backups/records/r1/cancel");
        expect(res.statusCode).toBe(status);
        expect(res.json()).toEqual({ error: code, message: `mensagem ${code}` });
      }
    });

    it("sem sessão: 401, sem chamar o serviço", async () => {
      const res = await app.inject({ method: "POST", url: "/api/backups/records/r1/cancel" });
      expect(res.statusCode).toBe(401);
      expect(service.cancel).not.toHaveBeenCalled();
    });
  });

  it("erro inesperado: 500 genérico, sem detalhe interno", async () => {
    service.status.mockRejectedValueOnce(new Error("ENOENT /data/segredo"));
    const res = await call("GET", "/api/backups");
    expect(res.statusCode).toBe(500);
    expect(res.json().message).not.toContain("segredo");
  });
});
