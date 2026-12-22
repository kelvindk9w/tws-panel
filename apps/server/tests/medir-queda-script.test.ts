/**
 * medir-queda-script.test.ts — scripts/processo/medir-queda.sh, o medidor de queda usado na VPS de testes
 * para conferir que um deploy ou uma atualização do painel não derruba os projetos
 * (docs/processo/forma-de-trabalhar.md, seção "Medir queda").
 *
 * O script roda de verdade (bash + curl) contra servidores HTTP de mentira neste mesmo processo, em
 * 127.0.0.1. Cada servidor falha de propósito numa janela conhecida (por horário ou pela ordem das
 * requisições), e o teste confere o que o resumo diz: a janela certa, os tipos de falha certos, a troca de
 * versão e o código de saída. Por isso o script é lançado com `spawn` (o `spawnSync` travaria o servidor).
 */
import { spawn } from "node:child_process";
import { mkdir, mkdtemp, symlink } from "node:fs/promises";
import http from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { removeDir } from "./helpers/tmp.js";

const SH = path.resolve(__dirname, "../../../scripts/processo/medir-queda.sh");

let dir: string;
const servidores: http.Server[] = [];

beforeEach(async () => {
  dir = await mkdtemp(path.join(tmpdir(), "paas-medir-queda-"));
});
afterEach(async () => {
  for (const s of servidores.splice(0)) {
    s.closeAllConnections();
    await new Promise<void>((resolve) => s.close(() => resolve()));
  }
  await removeDir(dir);
});

interface Execucao {
  code: number | null;
  stdout: string;
  stderr: string;
  /** Quanto o script levou, em ms. */
  ms: number;
}

/**
 * Roda o script; com `sinalApos`, manda SIGINT (o Ctrl+C) depois desse tempo; com `sinalNoPrimeiroAviso`, assim
 * que a primeira linha de andamento sai (antes de os medidores serem lançados).
 */
function rodar(
  args: string[],
  opts: { sinalApos?: number; sinalNoPrimeiroAviso?: boolean; env?: NodeJS.ProcessEnv; comando?: string } = {},
): Promise<Execucao> {
  return new Promise((resolve, reject) => {
    const inicio = Date.now();
    const filho = spawn(opts.comando ?? SH, opts.comando ? [SH, ...args] : args, {
      env: { ...process.env, TZ: "UTC", TMPDIR: dir, ...opts.env },
      stdio: ["ignore", "pipe", "pipe"],
    });
    let stdout = "";
    let stderr = "";
    filho.stdout.on("data", (d: Buffer) => (stdout += d.toString()));
    filho.stderr.on("data", (d: Buffer) => {
      if (opts.sinalNoPrimeiroAviso && stderr === "") filho.kill("SIGINT");
      stderr += d.toString();
    });
    if (opts.sinalApos !== undefined) setTimeout(() => filho.kill("SIGINT"), opts.sinalApos);
    filho.on("error", reject);
    filho.on("close", (code) => resolve({ code, stdout, stderr, ms: Date.now() - inicio }));
  });
}

async function servidor(handler: http.RequestListener): Promise<{ url: string; porta: number; srv: http.Server }> {
  const srv = http.createServer(handler);
  servidores.push(srv);
  await new Promise<void>((resolve) => srv.listen(0, "127.0.0.1", () => resolve()));
  const porta = (srv.address() as AddressInfo).port;
  return { url: `http://127.0.0.1:${porta}/`, porta, srv };
}

/** Bloco do resumo de uma URL ("[n] url" até o próximo bloco). */
function bloco(stdout: string, n: number): string {
  const partes = stdout.split(/\n(?=\[\d+\] )/);
  const achado = partes.find((p) => p.startsWith(`[${n}] `));
  if (!achado) throw new Error(`bloco [${n}] ausente no resumo:\n${stdout}`);
  return achado;
}

/** "2026-12-02 19:11:40.105" (TZ=UTC) → ms. */
function instante(texto: string): number {
  return Date.parse(texto.replace(" ", "T") + "Z");
}

function maiorIntervalo(texto: string): { ms: number; de: number; ate: number } {
  const m = /Maior intervalo sem resposta 2xx: (\d+),(\d{3}) s, de (\S+ \S+) a (\S+ \S+)/.exec(texto);
  if (!m) throw new Error(`linha do maior intervalo ausente:\n${texto}`);
  return { ms: Number(m[1]) * 1000 + Number(m[2]), de: instante(m[3]!), ate: instante(m[4]!) };
}

function contagem(texto: string, tipo: string): number {
  const m = new RegExp(`^ {4}${tipo}: (\\d+) `, "m").exec(texto);
  return m ? Number(m[1]) : 0;
}

function totais(texto: string): { total: number; ok: number; falhas: number } {
  const m = /Requisições: (\d+) · sucessos \(2xx\): (\d+) · falhas: (\d+)/.exec(texto);
  if (!m) throw new Error(`linha de totais ausente:\n${texto}`);
  return { total: Number(m[1]), ok: Number(m[2]), falhas: Number(m[3]) };
}

describe("medir-queda.sh: janela de queda", () => {
  it("acusa a janela em que o servidor respondeu 502, com começo e fim certos", async () => {
    let falhaDe = 0;
    let falhaAte = 0;
    const { url } = await servidor((_req, res) => {
      const agora = Date.now();
      if (agora >= falhaDe && agora < falhaAte) {
        res.writeHead(502).end("bad gateway");
      } else {
        res.writeHead(200).end("ok");
      }
    });
    falhaDe = Date.now() + 1000;
    falhaAte = falhaDe + 1500;
    const r = await rodar(["-d", "3.5", "-i", "0.05", url]);

    expect(r.code).toBe(1);
    const b = bloco(r.stdout, 1);
    const t = totais(b);
    expect(t.total).toBe(t.ok + t.falhas);
    expect(t.falhas).toBeGreaterThan(5);
    expect(contagem(b, "http_502")).toBe(t.falhas);
    expect(b).toMatch(/Janelas com falha: 1 /);

    // Começo: a última 2xx antes da falha (até um pouco antes da janela); fim: a primeira 2xx depois dela.
    const gap = maiorIntervalo(b);
    expect(gap.de).toBeLessThanOrEqual(falhaDe + 50);
    expect(gap.de).toBeGreaterThanOrEqual(falhaDe - 600);
    expect(gap.ate).toBeGreaterThanOrEqual(falhaAte - 50);
    expect(gap.ate).toBeLessThanOrEqual(falhaAte + 600);
    expect(gap.ms).toBe(gap.ate - gap.de);
    expect(gap.ms).toBeGreaterThanOrEqual(1400);

    // Cada falha sai no andamento (saída de erro), com o horário e o status.
    expect(r.stderr).toMatch(/\d{2}:\d{2}:\d{2}\.\d{3} \[1\] falha: http_502 \(HTTP 502\)/);
    expect(r.stderr).toMatch(/\[1\] voltou a responder 2xx depois de \d+,\d{3} s sem 2xx \(\d+ falhas\)/);
    expect(r.stdout).toMatch(/encerrada pela duração/);
  });

  it("conta conexão recusada quando nada escuta na porta, e a janela fecha quando ela volta", async () => {
    const { url, porta, srv } = await servidor((_req, res) => res.writeHead(200).end("ok"));
    const execucao = rodar(["-d", "3", "-i", "0.05", url]);
    await new Promise((r) => setTimeout(r, 800));
    srv.closeAllConnections();
    await new Promise<void>((resolve) => srv.close(() => resolve()));
    const fechouEm = Date.now();
    await new Promise((r) => setTimeout(r, 1000));
    await new Promise<void>((resolve) => srv.listen(porta, "127.0.0.1", () => resolve()));
    const voltouEm = Date.now();
    const r = await execucao;

    expect(r.code).toBe(1);
    const b = bloco(r.stdout, 1);
    // Fechar o servidor com uma requisição em andamento derruba essa uma no meio (conexao_interrompida); as
    // seguintes, com a porta fechada, são recusadas.
    const recusadas = contagem(b, "conexao_recusada");
    const interrompidas = contagem(b, "conexao_interrompida");
    expect(recusadas).toBeGreaterThan(3);
    expect(interrompidas).toBeLessThanOrEqual(2);
    expect(totais(b).falhas).toBe(recusadas + interrompidas);
    const gap = maiorIntervalo(b);
    expect(gap.de).toBeLessThanOrEqual(fechouEm + 50);
    expect(gap.de).toBeGreaterThanOrEqual(fechouEm - 600);
    expect(gap.ate).toBeGreaterThanOrEqual(voltouEm - 50);
    expect(gap.ate).toBeLessThanOrEqual(voltouEm + 600);
  });

  it("sem nenhuma falha: sai com 0 e diz que não houve janela", async () => {
    const { url } = await servidor((_req, res) => res.writeHead(204).end());
    const r = await rodar(["--duracao=1s", "--intervalo=0,05", url]);

    expect(r.code).toBe(0);
    const b = bloco(r.stdout, 1);
    expect(totais(b).falhas).toBe(0);
    expect(totais(b).ok).toBeGreaterThan(5);
    expect(b).toMatch(/Falhas por tipo: nenhuma/);
    expect(b).toMatch(/Janelas com falha: nenhuma/);
    // O maior intervalo existe mesmo sem falha (o tempo entre duas 2xx), mas é curto.
    expect(maiorIntervalo(b).ms).toBeLessThan(800);
    expect(r.stderr).not.toMatch(/falha:/);
  });
});

describe("medir-queda.sh: tipos de falha", () => {
  it("reconhece as páginas do painel pelo cabeçalho X-Tws-Painel e a Atualizando pelo título, sem confundir um 503 qualquer", async () => {
    // A ordem das respostas é fixa: 3 OK, 3 Atualizando pelo cabeçalho, 3 Atualizando só pelo título,
    // 3 503 sem marca, 3 "indisponível" pelo cabeçalho, 3 "manutenção" pelo cabeçalho, e OK daí em diante.
    let n = 0;
    const { url } = await servidor((_req, res) => {
      n += 1;
      if (n <= 3 || n > 18) return void res.writeHead(200).end("ok");
      if (n <= 6) {
        return void res
          .writeHead(503, { "X-Tws-Painel": "pagina=atualizando; app=502; proxy=503", "Retry-After": "5" })
          .end("<html>qualquer</html>");
      }
      if (n <= 9) return void res.writeHead(503).end("<!doctype html><title>Atualizando — volta em instantes</title>");
      if (n <= 12) return void res.writeHead(503).end("<h1>Atualizando o estoque</h1>");
      if (n <= 15) return void res.writeHead(503, { "x-tws-painel": "pagina=indisponivel; app=; proxy=502" }).end("x");
      return void res.writeHead(503, { "X-Tws-Painel": "pagina=manutencao; app=; proxy=502" }).end("x");
    });
    const r = await rodar(["-d", "2", "-i", "0.02", url]);

    expect(n).toBeGreaterThan(18);
    const b = bloco(r.stdout, 1);
    expect(contagem(b, "pagina_atualizando")).toBe(6);
    expect(contagem(b, "http_503")).toBe(3);
    expect(contagem(b, "pagina_indisponivel")).toBe(3);
    expect(contagem(b, "pagina_manutencao")).toBe(3);
    expect(totais(b).falhas).toBe(15);
    expect(b).toMatch(/Janelas com falha: 1 /);
    expect(b).toMatch(/15 falhas \(pagina_atualizando 6, pagina_indisponivel 3, pagina_manutencao 3, http_503 3\)/);
    expect(b).toMatch(/pagina_atualizando: 6 \(página "Atualizando" do painel\)/);
    expect(r.stderr).toMatch(/\[1\] falha: pagina_atualizando \(HTTP 503\)/);
  });

  it("mede várias URLs em paralelo e separa timeout, TLS e a URL saudável", async () => {
    const saudavel = await servidor((_req, res) => res.writeHead(200).end("ok"));
    const lento = await servidor(() => {
      /* nunca responde */
    });
    // https:// contra um servidor que só fala HTTP: o handshake TLS falha.
    const semTls = `https://127.0.0.1:${saudavel.porta}/`;
    const r = await rodar(["-d", "2", "-i", "0.1", "-t", "0.3", saudavel.url, semTls, lento.url]);

    expect(r.code).toBe(1);
    const b1 = bloco(r.stdout, 1);
    expect(totais(b1).falhas).toBe(0);
    expect(totais(b1).ok).toBeGreaterThan(5);

    const b2 = bloco(r.stdout, 2);
    expect(totais(b2).ok).toBe(0);
    expect(contagem(b2, "tls")).toBe(totais(b2).falhas);
    expect(contagem(b2, "tls")).toBeGreaterThan(3);
    expect(b2).toMatch(/nenhuma resposta 2xx na medição/);

    const b3 = bloco(r.stdout, 3);
    expect(contagem(b3, "timeout")).toBeGreaterThan(1);
    expect(totais(b3).falhas).toBe(contagem(b3, "timeout"));
    expect(r.stderr).toMatch(/\[3\] falha: timeout \(sem resposta HTTP\) em \d+ ms/);
    expect(r.stderr).toMatch(/\[2\] falha: tls \(sem resposta HTTP\)/);
  });

  it("conta como conexao_interrompida a resposta cortada no meio do corpo", async () => {
    const { url } = await servidor((_req, res) => {
      res.writeHead(200, { "Content-Length": "100" });
      res.write("só um pedaço");
      setTimeout(() => res.socket?.destroy(), 20);
    });
    const r = await rodar(["-d", "0.6", "-i", "0.05", url]);

    expect(r.code).toBe(1);
    const b = bloco(r.stdout, 1);
    expect(totais(b).ok).toBe(0);
    expect(contagem(b, "conexao_interrompida")).toBe(totais(b).total);
  });

  it("trata [] e {} da URL como texto, não como lista de endereços", async () => {
    const vistas = new Set<string>();
    const { url } = await servidor((req, res) => {
      vistas.add(req.url ?? "");
      res.writeHead(200).end("ok");
    });
    const r = await rodar(["-d", "0.6", "-i", "0.05", `${url}x{a,b,c}?filtro[status]=ativo`]);

    expect(r.code).toBe(0);
    expect(totais(bloco(r.stdout, 1)).falhas).toBe(0);
    expect([...vistas]).toEqual(["/x{a,b,c}?filtro[status]=ativo"]);
  });

  it("redirecionamento conta como falha sem -L e como sucesso com -L", async () => {
    const { url } = await servidor((req, res) => {
      if (req.url === "/") return void res.writeHead(302, { Location: "/destino" }).end();
      res.writeHead(200).end("ok");
    });
    const sem = await rodar(["-d", "0.6", "-i", "0.05", url]);
    expect(sem.code).toBe(1);
    expect(contagem(bloco(sem.stdout, 1), "http_302")).toBe(totais(bloco(sem.stdout, 1)).total);

    const com = await rodar(["-d", "0.6", "-i", "0.05", "-L", url]);
    expect(com.code).toBe(0);
    expect(totais(bloco(com.stdout, 1)).falhas).toBe(0);
  });
});

describe("medir-queda.sh: versão", () => {
  it("registra quando a versão do cabeçalho mudou, ignorando a página de erro sem versão", async () => {
    let trocaEm = 0;
    const { url } = await servidor((_req, res) => {
      const agora = Date.now();
      if (agora >= trocaEm - 400 && agora < trocaEm) {
        return void res.writeHead(503, { "X-Tws-Painel": "pagina=atualizando; app=; proxy=502" }).end("x");
      }
      res.writeHead(200, { "x-versao": agora < trocaEm ? " 1.4.0 " : "1.5.0" }).end("ok");
    });
    trocaEm = Date.now() + 1000;
    const r = await rodar(["-d", "2", "-i", "0.05", "--versao-cabecalho", "X-Versao", url]);

    const b = bloco(r.stdout, 1);
    expect(b).toMatch(/primeira resposta com versão às \S+ \S+: 1\.4\.0\n/);
    const m = /mudou de 1\.4\.0 para 1\.5\.0 às (\S+ \S+) \(a última resposta com 1\.4\.0 foi às (\S+ \S+)\)/.exec(b);
    expect(m).not.toBeNull();
    const mudou = instante(m![1]!);
    const ultimaAntiga = instante(m![2]!);
    expect(mudou).toBeGreaterThanOrEqual(trocaEm - 50);
    expect(mudou).toBeLessThanOrEqual(trocaEm + 600);
    expect(ultimaAntiga).toBeLessThanOrEqual(trocaEm - 400 + 50);
    expect(b).not.toMatch(/mudou de 1\.5\.0/);
    expect(r.stderr).toMatch(/\[1\] versão mudou: 1\.4\.0 -> 1\.5\.0/);
  });

  it("lê a versão no corpo com --versao-texto e diz quando ela não mudou", async () => {
    const { url } = await servidor((_req, res) => res.writeHead(200).end("<footer>versao: 2.3.1</footer>"));
    const r = await rodar(["-d", "0.6", "-i", "0.05", "--versao-texto", "versao: ([0-9.]+)", url]);

    expect(r.code).toBe(0);
    const b = bloco(r.stdout, 1);
    expect(b).toMatch(/primeira resposta com versão às \S+ \S+: 2\.3\.1/);
    expect(b).toMatch(/não mudou durante a medição/);
  });
});

describe("medir-queda.sh: fim da medição", () => {
  it("o Ctrl+C encerra na hora, mostra o resumo e descarta a requisição que estava em andamento", async () => {
    const saudavel = await servidor((_req, res) => res.writeHead(200).end("ok"));
    const preso = await servidor(() => {
      /* nunca responde */
    });
    const r = await rodar(["-i", "0.05", "-t", "30", saudavel.url, preso.url], { sinalApos: 1000 });

    expect(r.ms).toBeLessThan(5000);
    expect(r.stdout).toMatch(/encerrada pelo Ctrl\+C/);
    expect(totais(bloco(r.stdout, 1)).falhas).toBe(0);
    expect(totais(bloco(r.stdout, 1)).ok).toBeGreaterThan(5);
    // A única requisição da URL presa não terminou: não vira "timeout", mas a URL conta como queda.
    expect(bloco(r.stdout, 2)).toMatch(/Nenhuma requisição concluída: nenhuma resposta em \d+,\d{3} s de medição/);
    expect(r.code).toBe(1);
    expect(r.stderr).toMatch(/medindo até o Ctrl\+C/);
  });

  it("site que trava no fim da medição: o tempo sem resposta entra no maior intervalo e conta como queda", async () => {
    let travaEm = 0;
    const { url } = await servidor((_req, res) => {
      if (Date.now() < travaEm) res.writeHead(200).end("ok");
      // depois disso, nunca responde
    });
    travaEm = Date.now() + 1000;
    const r = await rodar(["-d", "3", "-i", "0.05", url]);

    expect(r.code).toBe(1);
    const b = bloco(r.stdout, 1);
    expect(totais(b).falhas).toBe(0);
    expect(totais(b).ok).toBeGreaterThan(5);
    expect(b).toMatch(/Sem resposta no fim da medição: a última requisição esperava havia \d+,\d{3} s \(conta como queda; limite de travado: 1,000 s\)/);
    const gap = maiorIntervalo(b);
    expect(gap.de).toBeLessThanOrEqual(travaEm + 50);
    expect(gap.de).toBeGreaterThanOrEqual(travaEm - 600);
    expect(gap.ms).toBeGreaterThanOrEqual(1500);
    expect(b).toMatch(/\(fim da medição, sem voltar a 2xx\)/);
    expect(b).toMatch(/Janelas com falha: 1 /);
    expect(b).toMatch(/1\) \S+ \S+ a \S+ \S+ \(fim da medição, sem resposta: a última requisição esperava havia \d+,\d{3} s\)/);
  });

  it("o mesmo vale para o Ctrl+C durante uma requisição presa", async () => {
    let travaEm = 0;
    const { url } = await servidor((_req, res) => {
      if (Date.now() < travaEm) res.writeHead(200).end("ok");
    });
    travaEm = Date.now() + 800;
    const r = await rodar(["-i", "0.05", "-t", "30", url], { sinalApos: 2600 });

    expect(r.ms).toBeLessThan(6000);
    expect(r.code).toBe(1);
    const b = bloco(r.stdout, 1);
    expect(r.stdout).toMatch(/encerrada pelo Ctrl\+C/);
    expect(b).toMatch(/Sem resposta no fim da medição/);
    expect(maiorIntervalo(b).ms).toBeGreaterThanOrEqual(1300);
  });

  it("a requisição normal em andamento no fim não conta como queda", async () => {
    // Toda resposta leva 300 ms: no fim sempre há uma em andamento, mas bem abaixo do limite de 1 s.
    const { url } = await servidor((_req, res) => {
      setTimeout(() => res.writeHead(200).end("ok"), 300);
    });
    const r = await rodar(["-d", "1.5", "-i", "0.05", url]);

    expect(r.code).toBe(0);
    const b = bloco(r.stdout, 1);
    expect(b).not.toMatch(/Sem resposta no fim da medição/);
    expect(b).toMatch(/Janelas com falha: nenhuma/);
    expect(b).not.toMatch(/fim da medição/);
  });

  it("site lento, mas saudável (1,3 s por resposta), não é acusado de travado", async () => {
    const { url } = await servidor((_req, res) => {
      setTimeout(() => res.writeHead(200).end("ok"), 1300);
    });
    const r = await rodar(["-d", "4", url]);

    expect(r.code).toBe(0);
    const b = bloco(r.stdout, 1);
    expect(totais(b).falhas).toBe(0);
    expect(totais(b).ok).toBeGreaterThanOrEqual(1);
    expect(b).not.toMatch(/Sem resposta no fim/);
    expect(b).toMatch(/Janelas com falha: nenhuma/);
  });

  it("--limite-travado fixa o limite: o mesmo site lento passa a contar como travado", async () => {
    const { url } = await servidor((_req, res) => {
      setTimeout(() => res.writeHead(200).end("ok"), 1300);
    });
    // A 3ª requisição começa por volta de 2,6 s e só responderia em 3,9 s. O fim em 3,7 s cai no meio dela, com cerca
    // de 1,1 s de espera: sobram 0,6 s até o limite para o atraso de uma máquina carregada (com 3,2 s sobrava só 0,1 s).
    const r = await rodar(["-d", "3.7", "--limite-travado", "0.5", url]);

    expect(r.code).toBe(1);
    const b = bloco(r.stdout, 1);
    expect(totais(b).falhas).toBe(0);
    expect(b).toMatch(/Sem resposta no fim da medição: .*\(conta como queda; limite de travado: 0,500 s\)/);
  });

  it("com --duracao, uma requisição presa não atrasa o fim nem vira timeout", async () => {
    const preso = await servidor(() => {
      /* nunca responde */
    });
    const r = await rodar(["-d", "1", "-t", "20", preso.url]);

    expect(r.ms).toBeLessThan(4000);
    expect(r.code).toBe(1);
    expect(bloco(r.stdout, 1)).toMatch(/Nenhuma requisição concluída/);
    expect(r.stdout).not.toMatch(/timeout:/);
  });

  it("Ctrl+C enquanto os medidores ainda estão sendo lançados também encerra e mostra o resumo", async () => {
    const { url } = await servidor((_req, res) => res.writeHead(200).end("ok"));
    const urls = Array.from({ length: 20 }, (_, i) => `${url}${i}`);
    const r = await rodar(urls, { sinalNoPrimeiroAviso: true });

    expect(r.ms).toBeLessThan(5000);
    expect(r.stdout).toMatch(/encerrada pelo Ctrl\+C/);
    expect(r.stdout).toMatch(/\[20\] /);
  });

  it("não mostra usuário e senha embutidos na URL", async () => {
    const { porta } = await servidor((_req, res) => res.writeHead(200).end("ok"));
    const r = await rodar(["-d", "0.4", `http://operador:senha-secreta@127.0.0.1:${porta}/saude`]);

    expect(r.code).toBe(0);
    expect(r.stdout + r.stderr).not.toContain("senha-secreta");
    expect(r.stdout).toContain(`[1] http://***@127.0.0.1:${porta}/saude`);
  });

  it("esconde a senha inteira mesmo com @ dentro dela, e não confunde @ da consulta com senha", async () => {
    const { porta } = await servidor((_req, res) => res.writeHead(200).end("ok"));
    const r = await rodar(["-d", "0.4", `http://operador:se@gr@do@127.0.0.1:${porta}/`, `http://127.0.0.1:${porta}?a=b@c`]);

    const tudo = r.stdout + r.stderr;
    expect(tudo).not.toMatch(/se@gr|gr@do|operador/);
    expect(r.stdout).toContain(`[1] http://***@127.0.0.1:${porta}/\n`);
    expect(r.stdout).toContain(`[2] http://127.0.0.1:${porta}?a=b@c\n`);
    expect(r.stderr).toContain(`[2] http://127.0.0.1:${porta}?a=b@c (`);
  });
});

describe("medir-queda.sh: uso e validação", () => {
  it("--help mostra o uso completo e sai com 0", async () => {
    const r = await rodar(["--help"]);
    expect(r.code).toBe(0);
    for (const trecho of ["Uso:", "--intervalo", "--duracao", "--timeout", "--limite-travado", "--seguir", "--inseguro", "--versao-cabecalho", "--versao-texto", "pagina_atualizando", "Código de saída"]) {
      expect(r.stdout).toContain(trecho);
    }
    expect(r.stdout).not.toMatch(/^#/m);
  });

  const invalidos: Array<[string, string[], RegExp]> = [
    ["sem URL", [], /informe ao menos uma URL/],
    ["esquema que não é http", ["ftp://example.com/"], /URL inválida/],
    ["URL com espaço", ["http://example.com/a b"], /URL inválida/],
    ["URL sem nada depois do esquema", ["https://"], /URL inválida/],
    ["opção desconhecida", ["--rapido", "http://example.com/"], /opção desconhecida: --rapido/],
    ["opção sem valor", ["http://example.com/", "-i"], /a opção -i precisa de um valor/],
    ["intervalo que não é número", ["-i", "abc", "http://example.com/"], /intervalo inválido: 'abc'/],
    ["intervalo negativo", ["-i", "-1", "http://example.com/"], /intervalo inválido: '-1'/],
    ["intervalo zero", ["-i", "0", "http://example.com/"], /intervalo muito curto/],
    ["intervalo abaixo do mínimo", ["-i", "0.009", "http://example.com/"], /intervalo muito curto/],
    ["intervalo com casas demais", ["-i", "0.0001", "http://example.com/"], /intervalo inválido/],
    ["duração zero", ["-d", "0", "http://example.com/"], /a duração precisa ser maior que zero/],
    ["duração com sufixo desconhecido", ["-d", "5x", "http://example.com/"], /duração inválida: '5x'/],
    ["duração vazia", ["--duracao=", "http://example.com/"], /duração inválida: ''/],
    ["cabeçalho de versão vazio", ["--versao-cabecalho=", "http://example.com/"], /--versao-cabecalho vazio/],
    ["expressão de versão vazia", ["--versao-texto", "", "http://example.com/"], /--versao-texto vazio/],
    ["timeout zero", ["-t", "0", "http://example.com/"], /timeout muito curto/],
    ["limite de travado que não é número", ["--limite-travado", "x", "http://example.com/"], /limite de travado inválido: 'x'/],
    ["limite de travado curto demais", ["--limite-travado=0.05", "http://example.com/"], /limite de travado muito curto/],
    ["limite de travado vazio", ["--limite-travado=", "http://example.com/"], /--limite-travado vazio/],
    ["timeout longo demais", ["-t", "601", "http://example.com/"], /timeout muito longo/],
    ["cabeçalho de versão com espaço", ["--versao-cabecalho", "X Versao", "http://example.com/"], /nome de cabeçalho inválido/],
    ["expressão de versão inválida", ["--versao-texto", "([", "http://example.com/"], /expressão regular inválida/],
    ["as duas formas de versão", ["--versao-cabecalho", "X-V", "--versao-texto", "v", "http://example.com/"], /não as duas/],
  ];

  it.each(invalidos)("recusa %s com código 2, sem medir nada", async (_nome, args, mensagem) => {
    const r = await rodar(args);
    expect(r.code).toBe(2);
    expect(r.stderr).toMatch(mensagem);
    expect(r.stderr).toMatch(/veja: .*--help/);
    expect(r.stdout).toBe("");
  });

  it("para com código 2 quando não consegue criar a pasta temporária", async () => {
    const r = await rodar(["-d", "0.3", "http://example.com/"], { env: { TMPDIR: path.join(dir, "nao-existe") } });
    expect(r.code).toBe(2);
    expect(r.stderr).toMatch(/não foi possível criar a pasta temporária/);
    expect(r.stdout).toBe("");
  });

  it("recusa mais de 20 URLs", async () => {
    const urls = Array.from({ length: 21 }, (_, i) => `http://example.com/${i}`);
    const r = await rodar(urls);
    expect(r.code).toBe(2);
    expect(r.stderr).toMatch(/no máximo 20 URLs/);
  });

  it("para com código 2 e diz o que falta quando o curl não está instalado", async () => {
    const bin = path.join(dir, "bin");
    await mkdir(bin);
    for (const cmd of ["sleep", "mktemp", "date", "sed", "rm"]) await symlink(`/bin/${cmd}`, path.join(bin, cmd));
    const r = await rodar(["-d", "1", "http://example.com/"], { comando: "/bin/bash", env: { PATH: bin } });
    expect(r.code).toBe(2);
    expect(r.stderr).toMatch(/comando necessário não encontrado: curl/);
  });
});
