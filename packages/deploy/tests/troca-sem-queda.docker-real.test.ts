/**
 * troca-sem-queda.docker-real.test.ts — MEDE a troca sem queda contra o Docker e o Caddy de verdade.
 *
 * Os testes de blue-green.ts e do engine usam um Docker falso; aqui tudo é real: o Caddy central com a imagem do
 * painel (CADDY_IMAGE) e o Caddyfile do gerador real (CaddyManager.apply → renderCaddyfile, validate e reload pela
 * mesma fila), a rede do proxy do projeto, e um app HTTP mínimo na imagem Node que o painel usa para Next.js
 * (NODE_SERVER_IMAGES). O app responde com a própria versão ("v1", "v2", "v3") e demora ATRASO_APP_MS para começar
 * a escutar, como um servidor de verdade subindo. Um cliente (medidor-http.ts) faz ~20 requisições por segundo pelo
 * Caddy, por HTTP: o domínio do teste é `*.localhost`, que o gerador serve só em HTTP, sem certificado (o caminho
 * HTTPS não entra na medição). Como um navegador, o cliente repete UMA vez, numa conexão nova, a requisição cuja
 * conexão keep-alive reaproveitada caiu antes da resposta (as fontes estão no medidor); essas repetições são
 * contadas à parte e uma repetição que também falha conta como falha. A medição cobre:
 *
 *  (b) quatro reloads seguidos do Caddy (as quatro configurações que um deploy aplica: aviso ligado, fase de troca,
 *      fim da fase, aviso desligado), com o app parado no v1 → exige 0 falhas;
 *  (a) o deploy com a troca sem queda: aviso ligado, `performSwap` real do v1 para o v2 (sonda pelo Caddy, apelido
 *      temporário, reaponte, drenagem, parada da anterior), upstream de sempre, health check pelo domínio, aviso
 *      desligado e remoção do `-previous` → exige 0 falhas e versões que só avançam (depois do primeiro v2, nenhum v1);
 *  (c) a LINHA DE BASE, o caminho com a troca desligada (para a atual e sobe a nova, como o node-server faz com
 *      keepPrevious): TEM de mostrar a página "Atualizando", e toda falha dela tem de ser essa página (503). Se
 *      não mostrar, o medidor não mede nada; se falhar por outro motivo, mede outra coisa.
 *
 * Cada cenário imprime os números ([medição] ...): requisições, falhas, maior intervalo sem resposta, maior
 * latência e o momento da virada de versão, com os horários das etapas.
 *
 * Integração: só com PAAS_TEST_REAL_DOCKER=1 (docs/processo/testes-e-docker.md); sem a variável, nem o Docker é
 * consultado. Tudo o que o teste cria tem o prefixo `tsq-<aleatório>` e o rótulo `tws.teste.troca=<prefixo>`
 * (containers, redes e volumes), e sai no fim, com ou sem falha. O Caddy publica a porta 80 só no 127.0.0.1, numa
 * porta livre escolhida pelo Docker. As redes têm nomes do teste (não `paas-*`) e nenhum rótulo do painel, para um
 * painel que rode na mesma máquina não as tratar como dele. Nenhuma espera é um `sleep` fixo: o teste consulta
 * (sonda, cliente) até a condição valer, com prazos largos para máquina carregada.
 */
import { randomBytes } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { CADDY_IMAGE, NODE_SERVER_DEFAULT_MAJOR, NODE_SERVER_IMAGES } from "@paas/core";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { caddyExecProbe, performSwap, pickNextAlias, swapEligibility, swapNames, type SwapNames } from "../src/blue-green.js";
import { CaddyManager, renderCaddyfile, type CaddyTarget } from "../src/caddy.js";
import { run } from "../src/exec.js";
import { iniciarMedidor, resumir, type Medidor, type Resumo } from "./medidor-http.js";

const REAL = process.env.PAAS_TEST_REAL_DOCKER === "1";

const APP_IMAGE = NODE_SERVER_IMAGES[NODE_SERVER_DEFAULT_MAJOR];
const PORTA_APP = 3000;
/** Quanto o app demora para começar a escutar depois que o container sobe (um Next.js leva alguns segundos). */
const ATRASO_APP_MS = 5_000;
const REQ_POR_SEGUNDO = 20;
/** Respostas 2xx antes e depois de cada cenário: a medição começa e termina com o site respondendo. */
const AQUECIMENTO = 20;

/**
 * O app de teste: responde 200 com a versão. Sobe depois de STARTUP_DELAY_MS. No SIGTERM fecha o servidor com
 * calma (termina o que tem, fecha as conexões ociosas) e sai, como um servidor Node bem-comportado.
 */
const APP_JS = `
const http = require("node:http");
const versao = process.env.APP_VERSION;
let servidor = null;
process.on("SIGTERM", () => {
  if (!servidor) process.exit(0);
  servidor.close(() => process.exit(0));
  servidor.closeIdleConnections();
  setTimeout(() => process.exit(0), 8000).unref();
});
setTimeout(() => {
  servidor = http.createServer((req, res) => {
    res.writeHead(200, { "content-type": "text/plain; charset=utf-8", "cache-control": "no-store" });
    res.end(versao);
  });
  servidor.listen(Number(process.env.PORT), "0.0.0.0");
}, Number(process.env.STARTUP_DELAY_MS || 0));
`;

const docker = (args: string[], opts?: { timeoutMs?: number }) => run("docker", args, opts);

async function dockerOk(args: string[], opts?: { timeoutMs?: number }): Promise<string> {
  const r = await docker(args, opts);
  if (r.code !== 0) throw new Error(`docker ${args.slice(0, 3).join(" ")} falhou: ${r.stderr.trim()}`);
  return r.stdout.trim();
}

/** Espera ativa: consulta `cond` a cada 250 ms até ela valer; lança no prazo com a descrição. */
async function esperarAte(descricao: string, prazoMs: number, cond: () => Promise<boolean>): Promise<void> {
  const limite = Date.now() + prazoMs;
  for (;;) {
    if (await cond()) return;
    if (Date.now() > limite) throw new Error(`prazo de ${prazoMs} ms esgotado esperando: ${descricao}`);
    await new Promise((r) => setTimeout(r, 250));
  }
}

/** Linha do tempo de um cenário: marcas com o momento relativo ao início. */
class LinhaDoTempo {
  readonly marcas: Array<{ t: number; o: string }> = [];
  constructor(readonly inicio: number) {}
  marcar(o: string): void {
    this.marcas.push({ t: Date.now() - this.inicio, o });
  }
  texto(): string {
    return this.marcas.map((m) => `    +${String(m.t).padStart(6)} ms  ${m.o}`).join("\n");
  }
}

function imprimir(cenario: string, r: Resumo, linha: LinhaDoTempo, fim: number): void {
  const linhas = [
    `[medição] ${cenario}`,
    `  duração do cenário: ${fim - linha.inicio} ms · requisições: ${r.requisicoes} · respostas 2xx certas: ${r.sucessos} · falhas: ${r.falhas}` +
      ` (erros de conexão: ${r.errosDeConexao}; página "Atualizando": ${r.paginasAtualizando}; por status: ${JSON.stringify(r.statusDasFalhas)})` +
      ` · repetições por conexão reaproveitada que caiu: ${r.repeticoes} (falharam também: ${r.repeticoesQueFalharam})`,
    `  maior intervalo sem resposta 2xx: ${r.maiorIntervaloSemRespostaMs} ms · maior latência: ${r.maiorLatenciaMs} ms`,
    `  versões: ${JSON.stringify(r.versoes)} · primeira versão nova: ${r.primeiraVersaoNovaMs === null ? "—" : `+${r.primeiraVersaoNovaMs} ms`}` +
      ` · última versão antiga: ${r.ultimaVersaoAntigaMs === null ? "—" : `+${r.ultimaVersaoAntigaMs} ms`} · regressões (antiga depois da nova): ${r.regressoes}`,
    ...(r.exemplosDeFalha.length ? ["  primeiras falhas:", ...r.exemplosDeFalha.map((e) => `    ${e}`)] : []),
    "  linha do tempo:",
    linha.texto(),
  ];
  // direto na saída (o console.log de teste aprovado o reporter padrão do Vitest esconde): os números aparecem no CI
  process.stdout.write(`${linhas.join("\n")}\n`);
}

describe.skipIf(!REAL)("troca sem queda medida com Docker e Caddy reais", () => {
  const prefixo = `tsq-${randomBytes(4).toString("hex")}`;
  const rotulo = `tws.teste.troca=${prefixo}`;
  const slug = prefixo;
  const dominio = `${prefixo}.localhost`;
  const redeCaddy = `${prefixo}-net`;
  const redePainel = `${prefixo}-panel`;
  const redeProxy = `${prefixo}-proxy`;
  const volumes = [`${prefixo}-data`, `${prefixo}-config`];
  const caddyNome = `${prefixo}-caddy`;
  // os nomes que o engine usa (prefixo-app, -app-next, -app-previous), na rede do proxy deste teste
  const nomes: SwapNames = { ...swapNames(prefixo, slug, false), network: redeProxy };
  // pasta do espelho do Caddyfile: criada no beforeAll (o corpo do describe roda mesmo com o teste pulado)
  let espelho: string | null = null;
  let caddy: CaddyManager;
  // o medidor do cenário em curso: se o cenário falhar no meio, o afterEach o para (senão ele seguiria disparando)
  let medidorAtivo: Medidor | null = null;
  let portaCaddy = 0;

  const alvo = (flags: Partial<CaddyTarget> = {}): CaddyTarget => ({
    domain: dominio,
    upstream: `${slug}:${PORTA_APP}`,
    websocket: false,
    published: true,
    ...flags,
  });
  /** Aplica no Caddy (validate + reload, pela fila do CaddyManager) e marca o tempo de cada ponta. */
  const aplicar = async (linha: LinhaDoTempo | null, rotuloMarca: string, flags: Partial<CaddyTarget> = {}): Promise<void> => {
    linha?.marcar(`Caddy: aplicando ${rotuloMarca}`);
    await caddy.apply([alvo(flags)]);
    linha?.marcar(`Caddy: ${rotuloMarca} aplicado (reload concluído)`);
  };

  /** Sobe o app como o engine sobe o container do projeto (rede do proxy, apelido, endurecimento, restart). */
  const subirApp = async (nome: string, apelido: string, versao: string): Promise<void> => {
    await dockerOk([
      "run",
      "-d",
      "--name",
      nome,
      "--restart",
      "unless-stopped",
      "--network",
      redeProxy,
      "--network-alias",
      apelido,
      "-e",
      `PORT=${PORTA_APP}`,
      "-e",
      `APP_VERSION=${versao}`,
      "-e",
      `STARTUP_DELAY_MS=${ATRASO_APP_MS}`,
      "--label",
      rotulo,
      "--cap-drop",
      "NET_RAW",
      "--security-opt",
      "no-new-privileges",
      APP_IMAGE,
      "node",
      "-e",
      APP_JS,
    ]);
  };

  const sonda = (): ((host: string, port: number) => Promise<number | null>) => caddyExecProbe(docker, caddyNome);

  /** O cliente (pelo Caddy, com o domínio) recebe 200 com a versão esperada. */
  const respondeVersao = async (versao: string): Promise<boolean> => {
    const m = iniciarMedidor({ porta: portaCaddy, host: dominio, porSegundo: 1, prazoMs: 10_000 });
    const [a] = await m.parar();
    return a?.status === 200 && a.corpo === versao;
  };

  const versaoNoContainer = async (nome: string): Promise<string> => {
    const env = await dockerOk(["inspect", "-f", "{{range .Config.Env}}{{println .}}{{end}}", nome]);
    return /^APP_VERSION=(.*)$/m.exec(env)?.[1] ?? "";
  };

  /** Começa a medir e espera o aquecimento; devolve o medidor e o zero do cenário. */
  const comecarMedicao = async (): Promise<{ medidor: Medidor; linha: LinhaDoTempo }> => {
    const medidor = iniciarMedidor({ porta: portaCaddy, host: dominio, porSegundo: REQ_POR_SEGUNDO, prazoMs: 30_000 });
    medidorAtivo = medidor;
    await medidor.esperarSucessos(AQUECIMENTO, 0, 60_000);
    return { medidor, linha: new LinhaDoTempo(Date.now()) };
  };

  const terminarMedicao = async (medidor: Medidor): Promise<{ fim: number; amostras: Awaited<ReturnType<Medidor["parar"]>> }> => {
    const fim = Date.now();
    await medidor.esperarSucessos(AQUECIMENTO, fim, 60_000);
    const amostras = await medidor.parar();
    medidorAtivo = null;
    return { fim, amostras };
  };

  const limpar = async (): Promise<void> => {
    const ids = (await docker(["ps", "-aq", "--filter", `label=${rotulo}`])).stdout.split("\n").map((l) => l.trim()).filter(Boolean);
    if (ids.length) await docker(["rm", "-f", ...ids], { timeoutMs: 120_000 });
    for (const rede of [redeProxy, redePainel, redeCaddy]) await docker(["network", "rm", rede]);
    for (const volume of volumes) await docker(["volume", "rm", volume]);
    if (espelho) rmSync(espelho, { recursive: true, force: true });
  };

  beforeAll(async () => {
    const pastaEspelho = mkdtempSync(path.join(tmpdir(), "paas-tsq-caddy-"));
    espelho = pastaEspelho;
    for (const imagem of [CADDY_IMAGE, APP_IMAGE]) {
      if ((await docker(["image", "inspect", imagem])).code !== 0) await dockerOk(["pull", "--quiet", imagem], { timeoutMs: 600_000 });
    }
    for (const rede of [redeCaddy, redePainel, redeProxy]) await dockerOk(["network", "create", "--label", rotulo, rede]);
    for (const volume of volumes) await dockerOk(["volume", "create", "--label", rotulo, volume]);
    // O container do Caddy é criado aqui com os mesmos argumentos do CaddyManager.ensureRunning, exceto a porta
    // (só 127.0.0.1, escolhida pelo Docker) e os rótulos: criado pelo CaddyManager, ele entraria em toda rede
    // `paas-proxy-*` com o rótulo do painel que existisse na máquina. Daqui em diante o CaddyManager real cuida
    // dele: grava o Caddyfile, inicia, valida e recarrega.
    await dockerOk([
      "create",
      "--name",
      caddyNome,
      "--restart",
      "unless-stopped",
      "--network",
      redeCaddy,
      "-p",
      "127.0.0.1::80",
      "-v",
      `${volumes[0]}:/data`,
      "-v",
      `${volumes[1]}:/config`,
      "--label",
      rotulo,
      CADDY_IMAGE,
    ]);
    caddy = new CaddyManager(pastaEspelho, CADDY_IMAGE, { http: 0, https: 0 }, {
      containerName: caddyNome,
      network: redeCaddy,
      panelNetwork: redePainel,
      dataVolume: volumes[0],
      configVolume: volumes[1],
    });
    await caddy.ensureRunning(renderCaddyfile([]));
    await caddy.joinProxyNetwork(redeProxy);
    const publicada = await dockerOk(["port", caddyNome, "80/tcp"]);
    portaCaddy = Number(/:(\d+)\s*$/m.exec(publicada.split("\n")[0] ?? "")?.[1]);
    expect(portaCaddy).toBeGreaterThan(0);

    await subirApp(nomes.current, slug, "v1");
    const probe = sonda();
    await esperarAte("o v1 responder pela rede do proxy", 120_000, async () => {
      const s = await probe(slug, PORTA_APP);
      return s !== null && s < 500;
    });
    await aplicar(null, "o site no v1");
    await esperarAte("o site responder v1 pelo Caddy", 120_000, () => respondeVersao("v1"));
  }, 900_000);

  afterEach(async () => {
    const medidor = medidorAtivo;
    medidorAtivo = null;
    await medidor?.parar();
  }, 120_000);

  afterAll(async () => {
    await limpar();
    const sobra = (await docker(["ps", "-aq", "--filter", `label=${rotulo}`])).stdout.trim();
    expect(sobra, "containers do teste que sobraram").toBe("");
    const redes = (await docker(["network", "ls", "-q", "--filter", `label=${rotulo}`])).stdout.trim();
    expect(redes, "redes do teste que sobraram").toBe("");
    const vols = (await docker(["volume", "ls", "-q", "--filter", `label=${rotulo}`])).stdout.trim();
    expect(vols, "volumes do teste que sobraram").toBe("");
  }, 300_000);

  it("(b) quatro reloads seguidos do Caddy, como os de um deploy, não derrubam nenhuma requisição", async () => {
    const { medidor, linha } = await comecarMedicao();
    // as quatro configurações que um deploy aplica (cada uma muda o JSON do Caddy, então é um reload de verdade)
    await aplicar(linha, "1/4 aviso Atualizando ligado", { updating: true });
    await aplicar(linha, "2/4 fase de troca (espera curta pelos cabeçalhos)", { updating: true, replacing: true });
    await aplicar(linha, "3/4 fim da fase de troca", { updating: true });
    await aplicar(linha, "4/4 aviso desligado", {});
    const { fim, amostras } = await terminarMedicao(medidor);
    const r = resumir(amostras, linha.inicio, "v1", null);
    imprimir("(b) 4 reloads seguidos do Caddy com o app no v1", r, linha, fim);

    expect(r.requisicoes).toBeGreaterThan(2 * AQUECIMENTO);
    expect(r.exemplosDeFalha).toEqual([]);
    expect(r.falhas).toBe(0);
    expect(r.versoes).toEqual({ v1: r.sucessos });
  }, 300_000);

  it("(a) deploy com a troca sem queda do v1 para o v2: zero falhas e versões que só avançam", async () => {
    expect(await swapEligibility(docker, nomes)).toEqual({ ok: true });
    const troca = await pickNextAlias(docker, nomes);
    expect(troca.nextAlias).toMatch(new RegExp(`^${slug}--[ab]$`));

    const { medidor, linha } = await comecarMedicao();
    const log: string[] = [];
    // começo do job: o DeployService liga o aviso "Atualizando" (um reload)
    await aplicar(linha, "aviso Atualizando ligado (começo do job)", { updating: true });
    await performSwap(
      {
        docker,
        log: (chunk) => {
          log.push(chunk);
          const fase = /fase (\d)\/4 · ([^=]+?) ===/.exec(chunk);
          if (fase) linha.marcar(`performSwap: fase ${fase[1]}/4 ${fase[2]}`);
          if (/Versão nova saudável/.test(chunk)) linha.marcar("performSwap: versão nova saudável");
          if (/Tráfego na versão nova/.test(chunk)) linha.marcar("performSwap: tráfego na versão nova, drenando a anterior");
          if (/Versão anterior desligada/.test(chunk)) linha.marcar("performSwap: anterior parada, a nova assumiu o nome");
        },
        sleep: (ms) => new Promise((r) => setTimeout(r, ms)),
        now: Date.now,
        probe: sonda(),
        start: () => subirApp(troca.next, troca.nextAlias, "v2"),
        // o reaponte do engine (runSwap): applyProxy do projeto com o upstream dado, aviso ainda ligado
        repoint: (upstream) => aplicar(linha, `reaponte para ${upstream.replace(slug, "<slug>")}`, { upstream, updating: true }),
      },
      troca,
      { port: PORTA_APP },
    );
    // etapa 4 do deploy (proxyAndHealth): o upstream de sempre, aviso ainda ligado
    await aplicar(linha, "upstream de sempre (etapa 4)", { updating: true });
    // etapa 5: health check pelo domínio
    await esperarAte("o health check pelo domínio ver o v2", 120_000, () => respondeVersao("v2"));
    linha.marcar("health check pelo domínio: v2 respondendo");
    // fim do job: aviso desligado (um reload) e o -previous sai (finishNodeServer)
    await aplicar(linha, "aviso desligado (fim do job)");
    await dockerOk(["rm", "-f", troca.previous!]);
    linha.marcar("versão anterior (-previous) removida");
    const { fim, amostras } = await terminarMedicao(medidor);
    const r = resumir(amostras, linha.inicio, "v1", "v2");
    imprimir("(a) deploy com troca sem queda v1 → v2", r, linha, fim);

    expect(r.exemplosDeFalha, log.join("")).toEqual([]);
    expect(r.falhas).toBe(0);
    expect(r.regressoes).toBe(0);
    expect(r.primeiraVersaoNovaMs).not.toBeNull();
    expect(r.versoes.v1).toBeGreaterThan(0);
    // depois do fim do cenário, só o v2
    expect(amostras.filter((a) => a.respondidaEm >= fim && a.corpo !== "v2")).toEqual([]);
    expect(await versaoNoContainer(nomes.current)).toBe("v2");
    expect((await docker(["inspect", troca.next])).code).not.toBe(0);
  }, 600_000);

  it("(c) linha de base: sem a troca (para e sobe), o medidor vê a queda", async () => {
    const { medidor, linha } = await comecarMedicao();
    // o caminho do node-server com a troca desligada (runNodeServerContainer com keepPrevious)
    await aplicar(linha, "aviso Atualizando ligado (começo do job)", { updating: true });
    await aplicar(linha, "fase de troca (beginReplace)", { updating: true, replacing: true });
    await docker(["rm", "-f", nomes.previous!]);
    await dockerOk(["rename", nomes.current, nomes.previous!]);
    linha.marcar("anterior renomeada para -previous; parando");
    await dockerOk(["stop", nomes.previous!], { timeoutMs: 120_000 });
    linha.marcar("anterior parada");
    await subirApp(nomes.current, slug, "v3");
    linha.marcar("v3 subiu (container criado; o app escuta depois do atraso)");
    await aplicar(linha, "upstream de sempre, fim da fase de troca (etapa 4)", { updating: true });
    await esperarAte("o health check pelo domínio ver o v3", 120_000, () => respondeVersao("v3"));
    linha.marcar("health check pelo domínio: v3 respondendo");
    await aplicar(linha, "aviso desligado (fim do job)");
    await dockerOk(["rm", "-f", nomes.previous!]);
    const { fim, amostras } = await terminarMedicao(medidor);
    const r = resumir(amostras, linha.inicio, "v2", "v3");
    imprimir("(c) linha de base sem troca (para e sobe) v2 → v3", r, linha, fim);

    // se nem parando o app o medidor vê a página "Atualizando", ele não está medindo; e a queda tem de aparecer
    // por esse motivo (503 com a página do painel), não por erro de conexão ou outro status (as repetições por
    // conexão reaproveitada que caiu não são falha; uma repetição que falha conta aqui, como qualquer falha)
    expect(r.paginasAtualizando).toBeGreaterThan(0);
    expect(r.falhasForaDaPaginaAtualizando, r.exemplosDeFalha.join("\n")).toBe(0);
    expect(r.statusDasFalhas).toEqual({ "503": r.falhas });
    expect(r.maiorIntervaloSemRespostaMs).toBeGreaterThan(1_000);
    expect(r.versoes.v3).toBeGreaterThan(0);
  }, 600_000);
});
