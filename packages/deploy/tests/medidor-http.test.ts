/**
 * medidor-http.test.ts — a regra de repetição do medidor da troca sem queda (medidor-http.ts), contra um servidor HTTP
 * local, sem Docker (roda na suíte comum). Só a requisição que cai numa conexão keep-alive REAPROVEITADA antes da
 * resposta é repetida, uma vez, numa conexão nova; prazo, erro depois de a resposta começar e erro numa conexão nova
 * são falha direta; repetição que falha é falha. As esperas são ativas: o teste espera o servidor ver N requisições
 * (ou o medidor terminar as que estão em curso), nunca um tempo fixo.
 */
import http, { type IncomingMessage, type ServerResponse } from "node:http";
import net from "node:net";
import { afterEach, describe, expect, it } from "vitest";
import { iniciarMedidor, resumir, type Amostra } from "./medidor-http.js";

interface Contexto {
  /** Requisições que o servidor já recebeu, no total. */
  total: number;
  /** Posição desta requisição na conexão dela (1 = primeira). */
  naConexao: number;
}

const abertos: http.Server[] = [];

afterEach(() => {
  for (const s of abertos.splice(0)) {
    s.closeAllConnections();
    s.close();
  }
});

async function servidor(tratar: (req: IncomingMessage, res: ServerResponse, ctx: Contexto) => void): Promise<{ porta: number; vistas: () => number }> {
  let total = 0;
  const porConexao = new WeakMap<object, number>();
  const s = http.createServer((req, res) => {
    total++;
    const naConexao = (porConexao.get(req.socket) ?? 0) + 1;
    porConexao.set(req.socket, naConexao);
    tratar(req, res, { total, naConexao });
  });
  s.keepAliveTimeout = 60_000;
  abertos.push(s);
  await new Promise<void>((r) => s.listen(0, "127.0.0.1", () => r()));
  return { porta: (s.address() as net.AddressInfo).port, vistas: () => total };
}

async function esperarAte(cond: () => boolean, prazoMs = 20_000): Promise<void> {
  const limite = Date.now() + prazoMs;
  while (!cond()) {
    if (Date.now() > limite) throw new Error("prazo esgotado esperando a condição");
    await new Promise((r) => setTimeout(r, 10));
  }
}

/** Mede até o servidor ver `n` requisições (ou, com n = 0, só a primeira disparada) e devolve amostras e resumo. */
async function medir(porta: number, vistas: () => number, n: number, prazoMs = 10_000): Promise<{ amostras: Amostra[]; r: ReturnType<typeof resumir> }> {
  const m = iniciarMedidor({ porta, host: "x.localhost", porSegundo: 10, prazoMs });
  if (n > 0) await esperarAte(() => vistas() >= n);
  const amostras = await m.parar();
  return { amostras, r: resumir(amostras, 0, "ok", null) };
}

describe("medidor-http: repetição única da conexão reaproveitada que caiu", () => {
  it("conexão reaproveitada cai antes da resposta e a repetição numa conexão nova responde: não é falha, é repetição", async () => {
    // toda requisição que não é a primeira da conexão é derrubada sem resposta (o reload do Caddy fechando a conexão
    // parada); a repetição do medidor vem numa conexão nova, então é a primeira dela e responde
    const { porta, vistas } = await servidor((req, res, ctx) => {
      if (ctx.naConexao !== 1) return req.socket.destroy();
      res.end("ok");
    });
    const { amostras, r } = await medir(porta, vistas, 6);
    expect(r.falhas).toBe(0);
    expect(r.repeticoes).toBeGreaterThanOrEqual(1);
    expect(r.repeticoesQueFalharam).toBe(0);
    expect(amostras.every((a) => a.status === 200 && a.corpo === "ok")).toBe(true);
    expect(amostras.filter((a) => a.repetida).every((a) => a.status === 200)).toBe(true);
  });

  it("a conexão reaproveitada cai e a repetição também cai: é falha, contada como repetição que falhou", async () => {
    const { porta, vistas } = await servidor((req, res, ctx) => {
      if (ctx.total !== 1) return req.socket.destroy();
      res.end("ok");
    });
    const { amostras, r } = await medir(porta, vistas, 4);
    expect(amostras[0]).toMatchObject({ status: 200, corpo: "ok" });
    expect(r.repeticoes).toBeGreaterThanOrEqual(1);
    expect(r.repeticoesQueFalharam).toBe(r.repeticoes);
    expect(r.falhas).toBe(amostras.length - 1);
    for (const a of amostras.filter((x) => x.repetida)) expect(a).toMatchObject({ status: null });
  });

  it("conexão recusada (conexão nova) é falha direta, sem repetição", async () => {
    const livre = net.createServer();
    await new Promise<void>((r) => livre.listen(0, "127.0.0.1", () => r()));
    const porta = (livre.address() as net.AddressInfo).port;
    await new Promise<void>((r) => livre.close(() => r()));
    const { amostras, r } = await medir(porta, () => 0, 0);
    expect(amostras.length).toBeGreaterThanOrEqual(1);
    expect(r.falhas).toBe(amostras.length);
    expect(r.repeticoes).toBe(0);
    expect(amostras[0]!.erro).toMatch(/ECONNREFUSED/);
  });

  it("prazo estourado numa conexão reaproveitada é falha direta, sem repetição", async () => {
    // a primeira responde (a conexão fica no pool); a segunda, na mesma conexão, nunca recebe resposta
    const { porta, vistas } = await servidor((_req, res, ctx) => {
      if (ctx.total === 1) res.end("ok");
    });
    const { amostras, r } = await medir(porta, vistas, 2, 300);
    const estouradas = amostras.filter((a) => a.erro?.includes("sem resposta em 300 ms"));
    expect(estouradas.length).toBeGreaterThanOrEqual(1);
    expect(estouradas.every((a) => !a.repetida)).toBe(true);
    expect(r.repeticoes).toBe(0);
    expect(r.falhas).toBe(amostras.length - 1);
  });

  it("erro depois de a resposta começar (conexão cai no meio do corpo) é falha direta, sem repetição", async () => {
    const { porta, vistas } = await servidor((req, res, ctx) => {
      if (ctx.total === 1) return res.end("ok");
      res.writeHead(200, { "content-length": "100" });
      res.write("o");
      setTimeout(() => req.socket.destroy(), 20);
    });
    const { amostras, r } = await medir(porta, vistas, 2);
    const cortadas = amostras.slice(1);
    expect(cortadas.length).toBeGreaterThanOrEqual(1);
    expect(cortadas.every((a) => a.status === null && !a.repetida)).toBe(true);
    expect(r.repeticoes).toBe(0);
    expect(r.falhas).toBe(cortadas.length);
  });

  it("conexão nova que cai antes da resposta é falha direta, sem repetição", async () => {
    const { porta, vistas } = await servidor((req) => {
      req.socket.destroy();
    });
    const { amostras, r } = await medir(porta, vistas, 1);
    expect(amostras.length).toBeGreaterThanOrEqual(1);
    expect(r.falhas).toBe(amostras.length);
    expect(r.repeticoes).toBe(0);
    expect(r.errosDeConexao).toBe(amostras.length);
  });
});

describe("medidor-http: resumo", () => {
  it("separa a página Atualizando das outras falhas e conta as versões que voltam", () => {
    const base = { enviadaEm: 0, corpo: "" };
    const amostras: Amostra[] = [
      { ...base, respondidaEm: 10, status: 200, corpo: "v1" },
      { ...base, respondidaEm: 20, status: 503, pagina: "pagina=atualizando; app=; proxy=502" },
      { ...base, respondidaEm: 30, status: 502 },
      { ...base, respondidaEm: 40, status: 200, corpo: "v2" },
      { ...base, respondidaEm: 50, status: 200, corpo: "v1" },
      { ...base, respondidaEm: 60, status: 200, corpo: "v2", repetida: true },
    ];
    const r = resumir(amostras, 0, "v1", "v2");
    expect(r).toMatchObject({
      requisicoes: 6,
      falhas: 2,
      paginasAtualizando: 1,
      falhasForaDaPaginaAtualizando: 1,
      statusDasFalhas: { "503": 1, "502": 1 },
      repeticoes: 1,
      repeticoesQueFalharam: 0,
      regressoes: 1,
      primeiraVersaoNovaMs: 40,
      maiorIntervaloSemRespostaMs: 30,
      versoes: { v1: 2, v2: 2 },
    });
  });
});
