/**
 * Manutenção depois da troca para a v0.15 (regras do filtro de spam, índice de busca e cota).
 *
 * Regras do filtro de spam: o painel pede ao servidor que instale as regras do endereço
 * fixado no config.toml (GET /api/update/spam-filter, sem `force`: regra desligada pelo administrador continua
 * desligada). Fonte: crates/http/src/management/reload.rs (handle_manage_update) da tag v0.15.5.
 */
import { afterEach, describe, expect, it, vi } from "vitest";
import { StalwartClient } from "../src/client.js";

afterEach(() => vi.unstubAllGlobals());

function mockFetch(body: unknown, status = 200) {
  const urls: Array<{ method: string; url: string }> = [];
  vi.stubGlobal(
    "fetch",
    vi.fn(async (url: string, init: RequestInit) => {
      urls.push({ method: init.method ?? "GET", url });
      return new Response(JSON.stringify(body), { status });
    }),
  );
  return urls;
}

describe("StalwartClient.updateSpamRules", () => {
  it("GET /api/update/spam-filter, sem force nem overwrite, e devolve a versão instalada", async () => {
    const urls = mockFetch({ data: "2.0.5" });
    await expect(new StalwartClient("http://paas-stalwart:8080", "admin", "s").updateSpamRules()).resolves.toBe("2.0.5");
    expect(urls).toEqual([{ method: "GET", url: "http://paas-stalwart:8080/api/update/spam-filter" }]);
  });

  it("nada mudou (já na versão do endereço): null", async () => {
    mockFetch({ data: null });
    await expect(new StalwartClient("http://x", "admin", "s").updateSpamRules()).resolves.toBeNull();
  });

  it("erro da API sobe (quem chama registra no log)", async () => {
    mockFetch({ error: "other", details: "Failed to update spam filter rules" }, 500);
    await expect(new StalwartClient("http://x", "admin", "s").updateSpamRules()).rejects.toThrow();
  });
});

describe("StalwartClient.reindexEmailSearch e recalculateQuota (crates/http/src/management/stores.rs da v0.15.5)", () => {
  it("reconstrói o índice de busca dos e-mails de todas as contas: GET /api/store/reindex/email", async () => {
    const urls = mockFetch({ data: null });
    await new StalwartClient("http://paas-stalwart:8080", "admin", "s").reindexEmailSearch();
    expect(urls).toEqual([{ method: "GET", url: "http://paas-stalwart:8080/api/store/reindex/email" }]);
  });

  it("recalcula a cota de uma conta pelo nome, com o @ codificado: DELETE /api/store/quota/<conta>", async () => {
    const urls = mockFetch({ data: 2048 });
    await new StalwartClient("http://x", "admin", "s").recalculateQuota("ana@exemplo.com");
    expect(urls).toEqual([{ method: "DELETE", url: "http://x/api/store/quota/ana%40exemplo.com" }]);
  });

  it("nome com barra não escapa da rota", async () => {
    const urls = mockFetch({ data: 0 });
    await new StalwartClient("http://x", "admin", "s").recalculateQuota("a/../b");
    expect(urls[0]!.url).toBe("http://x/api/store/quota/a%2F..%2Fb");
  });

  it("conta que não existe: o erro sobe (quem chama registra no log)", async () => {
    mockFetch({ error: "not-found" }, 404);
    await expect(new StalwartClient("http://x", "admin", "s").recalculateQuota("x@y.z")).rejects.toThrow();
    mockFetch({ error: "forbidden" }, 403);
    await expect(new StalwartClient("http://x", "admin", "s").reindexEmailSearch()).rejects.toThrow();
  });
});
