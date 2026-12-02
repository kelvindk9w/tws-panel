/**
 * medidor-http.ts — cliente que faz requisições contínuas a um site e anota o que recebeu, para medir queda.
 *
 * Usado pelos testes de Docker real (troca-sem-queda.docker-real.test.ts). O cliente dispara em ritmo fixo
 * (`porSegundo`), sem esperar a resposta anterior (laço aberto): um proxy que trava aparece como latência alta e
 * como intervalo sem resposta, e não como um ritmo menor de requisições. Cada requisição guarda quando saiu,
 * quando terminou, o status, o corpo (a versão do app) e, se a resposta veio do painel, o cabeçalho que diz qual
 * página (ex.: "pagina=atualizando").
 *
 * Repetição única, como um navegador: quando a requisição falha numa conexão keep-alive REAPROVEITADA antes de
 * chegar a resposta (ECONNRESET/EPIPE, o "socket hang up" de quando o servidor fecha uma conexão parada no mesmo
 * instante em que o cliente a usa, por exemplo num reload do Caddy), ela é repetida UMA vez numa conexão nova e a
 * amostra fica marcada com `repetida` (contada à parte no resumo). Se a repetição também falhar, é falha. Erro numa
 * conexão nova, prazo estourado ou erro depois de a resposta começar nunca são repetidos: contam como falha direta.
 * Fontes: Node.js, `request.reusedSocket` (https://nodejs.org/api/http.html#requestreusedsocket, o exemplo repete
 * exatamente este caso); RFC 9112 §9.3.1 (o cliente PODE repetir uma requisição idempotente quando a conexão cai
 * antes da resposta); RFC 9110 §9.2.2 (GET é idempotente). Os navegadores fazem o mesmo.
 *
 * Nada aqui fala com o Docker: só HTTP para o endereço dado.
 */
import http from "node:http";

export interface Amostra {
  /** Quando a requisição saiu (ms, relógio do processo). */
  enviadaEm: number;
  /** Quando a resposta terminou ou o erro aconteceu. */
  respondidaEm: number;
  /** Status HTTP; null = erro de conexão ou prazo. */
  status: number | null;
  /** Corpo (cortado em 200 caracteres). */
  corpo: string;
  /** Mensagem do erro de conexão/prazo, se houve. */
  erro?: string;
  /** Valor do cabeçalho do painel (página de erro do proxy), se veio. */
  pagina?: string;
  /** true = a primeira tentativa caiu numa conexão reaproveitada antes da resposta e esta é a repetição única. */
  repetida?: boolean;
}

export interface OpcoesMedidor {
  /** Porta do proxy no 127.0.0.1. */
  porta: number;
  /** Cabeçalho Host (o domínio do site no proxy). */
  host: string;
  /** Requisições por segundo (padrão 20). */
  porSegundo?: number;
  /** Prazo de cada requisição (padrão 30 s): estourar conta como falha. */
  prazoMs?: number;
}

export interface Medidor {
  /** Quantas respostas 2xx já chegaram depois de `desde` (ms). */
  sucessosDepois(desde: number): number;
  /** Espera ativa (consulta a cada 50 ms) até `n` respostas 2xx depois de `desde`; lança no prazo. */
  esperarSucessos(n: number, desde: number, prazoMs: number): Promise<void>;
  /** Para de disparar, espera as requisições em curso e devolve tudo o que foi anotado (chamar de novo devolve o mesmo). */
  parar(): Promise<Amostra[]>;
}

export function iniciarMedidor(opts: OpcoesMedidor): Medidor {
  const porSegundo = opts.porSegundo ?? 20;
  const prazoMs = opts.prazoMs ?? 30_000;
  // keep-alive como um navegador: a medição vê o efeito do reload do proxy, não o custo de abrir conexão
  const agent = new http.Agent({ keepAlive: true, maxSockets: 256 });
  const amostras: Amostra[] = [];
  const emCurso = new Set<Promise<void>>();

  type Resultado = Omit<Amostra, "enviadaEm" | "respondidaEm" | "repetida"> & { repetivel: boolean };

  /** Uma tentativa. `agente` false = conexão nova, só desta requisição. */
  const tentar = (agente: http.Agent | false): Promise<Resultado> =>
    new Promise<Resultado>((resolve) => {
      let fechou = false;
      let respondeu = false;
      let estourou = false;
      const fechar = (r: Resultado): void => {
        if (fechou) return;
        fechou = true;
        resolve(r);
      };
      const req = http.request(
        { host: "127.0.0.1", port: opts.porta, path: "/", method: "GET", agent: agente, headers: { host: opts.host } },
        (res) => {
          respondeu = true;
          let corpo = "";
          res.setEncoding("utf8");
          res.on("data", (parte: string) => {
            if (corpo.length < 200) corpo += parte;
          });
          res.on("end", () => {
            const pagina = res.headers["x-tws-painel"];
            fechar({
              status: res.statusCode ?? null,
              corpo: corpo.slice(0, 200).trim(),
              ...(typeof pagina === "string" ? { pagina } : {}),
              repetivel: false,
            });
          });
          res.on("error", (err) => fechar({ status: null, corpo: "", erro: err.message, repetivel: false }));
        },
      );
      req.setTimeout(prazoMs, () => {
        estourou = true;
        req.destroy(new Error(`sem resposta em ${prazoMs} ms`));
      });
      req.on("error", (err: NodeJS.ErrnoException) => {
        const caiuAntes = req.reusedSocket && !respondeu && !estourou && (err.code === "ECONNRESET" || err.code === "EPIPE");
        fechar({ status: null, corpo: "", erro: err.message, repetivel: caiuAntes });
      });
      req.end();
    });

  const disparar = (): void => {
    const enviadaEm = Date.now();
    const feita = (async () => {
      const primeira = await tentar(agent);
      const final = primeira.repetivel ? { ...(await tentar(false)), repetida: true } : primeira;
      const { repetivel: _r, ...dados } = final;
      amostras.push({ enviadaEm, respondidaEm: Date.now(), ...dados });
    })();
    emCurso.add(feita);
    void feita.then(() => emCurso.delete(feita));
  };

  let parada: Promise<Amostra[]> | null = null;
  const timer = setInterval(disparar, Math.round(1000 / porSegundo));
  disparar();

  const sucessosDepois = (desde: number): number =>
    amostras.filter((a) => a.respondidaEm >= desde && a.status !== null && a.status >= 200 && a.status < 300).length;

  return {
    sucessosDepois,
    async esperarSucessos(n, desde, prazo) {
      const limite = Date.now() + prazo;
      while (sucessosDepois(desde) < n) {
        if (Date.now() > limite) throw new Error(`o medidor não recebeu ${n} respostas 2xx em ${prazo} ms (recebeu ${sucessosDepois(desde)})`);
        await new Promise((r) => setTimeout(r, 50));
      }
    },
    parar() {
      parada ??= (async () => {
        clearInterval(timer);
        await Promise.all([...emCurso]);
        agent.destroy();
        return [...amostras].sort((a, b) => a.enviadaEm - b.enviadaEm);
      })();
      return parada;
    },
  };
}

export interface Resumo {
  requisicoes: number;
  sucessos: number;
  /** Respostas fora de 2xx + erros de conexão/prazo. */
  falhas: number;
  errosDeConexao: number;
  /** Respostas que foram a página "Atualizando" do painel. */
  paginasAtualizando: number;
  /** Falhas que NÃO foram a página "Atualizando" (503 com o cabeçalho do painel): erro, outro status, corpo estranho. */
  falhasForaDaPaginaAtualizando: number;
  /** Requisições repetidas uma vez porque a conexão reaproveitada caiu antes da resposta (ver o topo do arquivo). */
  repeticoes: number;
  /** Dessas, quantas falharam também na repetição (já contadas em `falhas`). */
  repeticoesQueFalharam: number;
  /** Status das falhas (ex.: { "503": 12, "erro": 1 }). */
  statusDasFalhas: Record<string, number>;
  /** Maior intervalo (ms) entre duas respostas 2xx seguidas, pela hora de chegada. */
  maiorIntervaloSemRespostaMs: number;
  /** Maior tempo de uma requisição (ms), com sucesso ou não. */
  maiorLatenciaMs: number;
  /** Quantas respostas 2xx de cada versão. */
  versoes: Record<string, number>;
  /** Momento (ms, relativo a `inicio`) da primeira resposta da versão nova; null = não houve. */
  primeiraVersaoNovaMs: number | null;
  /** Momento (ms, relativo a `inicio`) da última resposta da versão anterior; null = não houve. */
  ultimaVersaoAntigaMs: number | null;
  /** Respostas da versão anterior que chegaram DEPOIS da primeira da nova (pela hora de chegada). */
  regressoes: number;
  /** Primeiras falhas (para o relatório): momento relativo, status e página. */
  exemplosDeFalha: string[];
}

const ok = (a: Amostra): boolean => a.status !== null && a.status >= 200 && a.status < 300;

/**
 * Resume a medição. `inicio` é o zero dos tempos relativos (o começo do cenário). `antiga`/`nova` são os corpos
 * esperados de cada versão; corpo 2xx diferente dos dois conta como falha (o proxy respondeu outra coisa).
 */
export function resumir(amostras: Amostra[], inicio: number, antiga: string, nova: string | null): Resumo {
  const porChegada = [...amostras].sort((a, b) => a.respondidaEm - b.respondidaEm);
  const statusDasFalhas: Record<string, number> = {};
  const versoes: Record<string, number> = {};
  const exemplosDeFalha: string[] = [];
  let falhas = 0;
  let errosDeConexao = 0;
  let paginasAtualizando = 0;
  let falhasForaDaPaginaAtualizando = 0;
  let repeticoes = 0;
  let repeticoesQueFalharam = 0;
  let maiorLatenciaMs = 0;
  let maiorIntervaloSemRespostaMs = 0;
  let anteriorOk: number | null = null;
  let primeiraNova: number | null = null;
  let ultimaAntiga: number | null = null;
  let regressoes = 0;

  for (const a of porChegada) {
    maiorLatenciaMs = Math.max(maiorLatenciaMs, a.respondidaEm - a.enviadaEm);
    const atualizando = a.pagina?.includes("pagina=atualizando") === true;
    if (atualizando) paginasAtualizando++;
    if (a.repetida) repeticoes++;
    const valida = ok(a) && (a.corpo === antiga || a.corpo === nova);
    if (!valida) {
      falhas++;
      if (a.repetida) repeticoesQueFalharam++;
      if (!(a.status === 503 && atualizando)) falhasForaDaPaginaAtualizando++;
      if (a.status === null) errosDeConexao++;
      const chave = a.status === null ? "erro" : ok(a) ? `${a.status} corpo inesperado` : String(a.status);
      statusDasFalhas[chave] = (statusDasFalhas[chave] ?? 0) + 1;
      if (exemplosDeFalha.length < 5) {
        exemplosDeFalha.push(
          `+${a.enviadaEm - inicio} ms → ${a.status ?? "erro"} em ${a.respondidaEm - a.enviadaEm} ms` +
            (a.pagina ? ` (${a.pagina})` : "") +
            (a.erro ? ` (${a.erro})` : "") +
            (a.repetida ? " (já na repetição)" : "") +
            (ok(a) ? ` corpo=${JSON.stringify(a.corpo.slice(0, 40))}` : ""),
        );
      }
      continue;
    }
    if (anteriorOk !== null) maiorIntervaloSemRespostaMs = Math.max(maiorIntervaloSemRespostaMs, a.respondidaEm - anteriorOk);
    anteriorOk = a.respondidaEm;
    versoes[a.corpo] = (versoes[a.corpo] ?? 0) + 1;
    if (nova !== null && a.corpo === nova && primeiraNova === null) primeiraNova = a.respondidaEm;
    if (a.corpo === antiga) {
      ultimaAntiga = a.respondidaEm;
      if (primeiraNova !== null) regressoes++;
    }
  }
  return {
    requisicoes: amostras.length,
    sucessos: amostras.length - falhas,
    falhas,
    errosDeConexao,
    paginasAtualizando,
    falhasForaDaPaginaAtualizando,
    repeticoes,
    repeticoesQueFalharam,
    statusDasFalhas,
    maiorIntervaloSemRespostaMs,
    maiorLatenciaMs,
    versoes,
    primeiraVersaoNovaMs: primeiraNova === null ? null : primeiraNova - inicio,
    ultimaVersaoAntigaMs: ultimaAntiga === null ? null : ultimaAntiga - inicio,
    regressoes,
    exemplosDeFalha,
  };
}
