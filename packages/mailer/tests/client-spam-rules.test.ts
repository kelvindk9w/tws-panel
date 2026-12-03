/**
 * Regras do filtro de spam depois da troca para a v0.15: o painel pede ao servidor que instale as regras do endereço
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
