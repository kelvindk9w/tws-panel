/**
 * O servidor de e-mail exige que o remetente da mensagem seja a própria caixa — conferido no Stalwart REAL da versão
 * fixada (packages/core/src/images.ts),
 * com o config.toml que o painel gera (sender-policy.ts): respostas SMTP de verdade para cada forma de cabeçalho, o
 * e-mail de teste do painel e um aviso de entrega gerado pelo próprio servidor.
 *
 * Só roda com PAAS_TEST_REAL_DOCKER=1 (`pnpm test:docker-real`, e no CI num passo próprio que baixa antes a imagem do
 * Stalwart fixada em packages/core/src/images.ts e a node:22-alpine; docs/processo/testes-e-docker.md). Sem a
 * variável é pulado sem chamar o Docker. É a garantia de que o script compila na versão fixada do Stalwart: se não
 * compilar, o Stalwart aceita tudo.
 *
 * Isolamento como em stalwart-deliverability.integration.test.ts: o Stalwart fica numa rede `--internal`; um proxy de
 * TCP (node:22-alpine) é a única ponte, com portas publicadas só em 127.0.0.1. Tudo o que o teste cria (contêineres,
 * redes, pasta temporária) é removido no fim; as imagens ficam.
 */
import { execFileSync, spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { randomBytes } from "node:crypto";
import net from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import tls from "node:tls";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { StalwartClient } from "../src/client.js";
import { SENDER_POLICY_REPLIES } from "../src/sender-policy.js";
import { renderConfigToml, STALWART_BASE_DIR, STALWART_IMAGE } from "../src/server.js";
import { formatFromHeader, sendSmtpMail } from "../src/smtp-send.js";

const suite = describe.skipIf(process.env.PAAS_TEST_REAL_DOCKER !== "1");

const ID = randomBytes(4).toString("hex");
const INTERNAL = `tws-sp-int-${ID}`;
const EXTERNAL = `tws-sp-ext-${ID}`;
const STALWART = `tws-sp-stalwart-${ID}`;
const PROXY = `tws-sp-proxy-${ID}`;
const REFUSER = `tws-sp-refuser-${ID}`;
const ALIAS = "stalwart-sp";
const REFUSER_ALIAS = "refuser-sp";
/** Domínio do projeto A (a caixa que envia). */
const DOMAIN = "example.test";
/** Domínio de outro projeto do mesmo servidor. */
const OTHER = "outro.test";
/** Destino de fora cujo servidor recusa o destinatário: o Stalwart gera o aviso de entrega (DSN). */
const REFUSED_DOMAIN = "recusa.test";
const HOST = `mail.${DOMAIN}`;
const SECRET = `sp-${randomBytes(8).toString("hex")}`;
const PASSWORD = `Senha-${randomBytes(6).toString("hex")}`;
const ALICE = `alice@${DOMAIN}`;
const NOREPLY = `nao-responda@${DOMAIN}`;
const BOB = `bob@${DOMAIN}`;
const POSTMASTER = `postmaster@${DOMAIN}`;
const CAROL = `carol@${OTHER}`;

function docker(...args: string[]): string {
  return execFileSync("docker", args, { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
}

function mappedPort(container: string, port: number): number {
  const line = docker("port", container, `${port}/tcp`).split("\n")[0] ?? "";
  return Number(line.slice(line.lastIndexOf(":") + 1));
}

async function until<T>(what: string, fn: () => Promise<T | null | false>, ms = 60_000): Promise<T> {
  const end = Date.now() + ms;
  let last: unknown = null;
  while (Date.now() < end) {
    try {
      const value = await fn();
      if (value) return value;
    } catch (err) {
      last = err;
    }
    await new Promise((r) => setTimeout(r, 500));
  }
  throw new Error(`tempo esgotado: ${what}${last ? ` (${String(last)})` : ""}`);
}

/** Certificado autoassinado do Stalwart, lido da própria porta e usado como AC: a verificação continua ligada. */
function trustedServerCert(port: number): string {
  const out = spawnSync("openssl", ["s_client", "-connect", `127.0.0.1:${port}`, "-servername", HOST], {
    input: "",
    encoding: "utf8",
    timeout: 20_000,
  }).stdout;
  const begin = out.indexOf("-----BEGIN CERTIFICATE-----");
  const endMark = "-----END CERTIFICATE-----";
  const end = out.indexOf(endMark, begin);
  if (begin < 0 || end < 0) throw new Error("não foi possível ler o certificado do servidor");
  return out.slice(begin, end + endMark.length);
}

/** O certificado é o do próprio teste (fixado em `ca`); o nome do host interno não consta nele. */
const aceitaNomeDoTeste = (): undefined => undefined;

/**
 * O Stalwart aceita no máximo 5 conexões por segundo do mesmo IP (`smtp.rate-limit-exceeded`, limite [5, 1000ms]) e
 * fecha a que passar disso: todas as conexões do teste saem do proxy, então são espaçadas.
 */
let lastConnection = 0;
async function pace(): Promise<void> {
  const wait = lastConnection + 300 - Date.now();
  if (wait > 0) await new Promise((r) => setTimeout(r, wait));
  lastConnection = Date.now();
}

/** Lê respostas SMTP completas (a última linha de cada uma tem espaço depois do código). */
class Replies {
  private buffer = "";
  private waiting: { resolve: (reply: string) => void; reject: (err: Error) => void } | null = null;
  private readonly ready: string[] = [];
  private closed = false;

  constructor(socket: net.Socket) {
    socket.on("data", (chunk: Buffer) => {
      this.buffer += chunk.toString("utf8");
      this.drain();
    });
    socket.on("close", () => {
      this.closed = true;
      this.waiting?.reject(new Error("o servidor fechou a conexão"));
      this.waiting = null;
    });
  }

  private drain(): void {
    for (;;) {
      let pos = 0;
      let end = -1;
      for (let i = this.buffer.indexOf("\r\n"); i >= 0; i = this.buffer.indexOf("\r\n", pos)) {
        const line = this.buffer.slice(pos, i);
        pos = i + 2;
        if (line.length >= 4 && line[3] === " ") {
          end = pos;
          break;
        }
      }
      if (end < 0) return;
      const reply = this.buffer.slice(0, end - 2).replace(/\r\n/g, "\n");
      this.buffer = this.buffer.slice(end);
      this.push(reply);
    }
  }

  private push(reply: string): void {
    if (this.waiting) {
      const { resolve } = this.waiting;
      this.waiting = null;
      resolve(reply);
    } else {
      this.ready.push(reply);
    }
  }

  next(): Promise<string> {
    const queued = this.ready.shift();
    if (queued !== undefined) return Promise.resolve(queued);
    if (this.closed) return Promise.reject(new Error("o servidor fechou a conexão"));
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error("o servidor não respondeu a tempo")), 30_000);
      this.waiting = {
        resolve: (reply) => {
          clearTimeout(timer);
          resolve(reply);
        },
        reject: (err) => {
          clearTimeout(timer);
          reject(err);
        },
      };
    });
  }
}

interface Attempt {
  mailFrom: string;
  /** Cabeçalhos da mensagem, sem o To/Subject/Date/Message-ID que o teste acrescenta. */
  headers: string[];
  login?: string;
  rcpt?: string;
  /** Porta 25 sem login (e-mail vindo de fora). */
  inbound?: boolean;
}

interface Outcome {
  mail: string;
  data: string | null;
}

suite("remetente da mensagem — Stalwart real na versão fixada (Docker, rede interna)", () => {
  let work = "";
  let client: StalwartClient;
  let submissionsPort = 0;
  let smtpPort = 0;
  let imapPort = 0;
  let serverCert = "";

  /** Uma submissão SMTP inteira; devolve a resposta ao MAIL FROM e, se ele passou, a resposta ao fim do DATA. */
  async function attempt(a: Attempt): Promise<Outcome> {
    await pace();
    const socket = a.inbound
      ? net.connect({ host: "127.0.0.1", port: smtpPort })
      : tls.connect({ host: "127.0.0.1", port: submissionsPort, servername: HOST, ca: serverCert, checkServerIdentity: aceitaNomeDoTeste });
    const replies = new Replies(socket);
    const send = async (line: string): Promise<string> => {
      socket.write(`${line}\r\n`);
      return replies.next().catch((err: Error) => {
        throw new Error(`${err.message} (depois de ${line.split("\r\n")[0]})`);
      });
    };
    try {
      expect(await replies.next()).toMatch(/^220/);
      expect(await send("EHLO teste.example.test")).toMatch(/^250/);
      if (!a.inbound) {
        const login = a.login ?? ALICE;
        expect(await send(`AUTH PLAIN ${Buffer.from(`\0${login}\0${PASSWORD}`).toString("base64")}`)).toMatch(/^235/);
      }
      const mail = await send(`MAIL FROM:<${a.mailFrom}>`);
      if (!mail.startsWith("250")) return { mail, data: null };
      expect(await send(`RCPT TO:<${a.rcpt ?? BOB}>`)).toMatch(/^25[01]/);
      expect(await send("DATA")).toMatch(/^354/);
      const id = randomBytes(6).toString("hex");
      const body = [
        ...a.headers,
        `To: ${a.rcpt ?? BOB}`,
        `Subject: remetente ${id}`,
        `Date: ${new Date().toUTCString().replace("GMT", "+0000")}`,
        `Message-ID: <sp-${id}@${DOMAIN}>`,
        "",
        "Mensagem de teste.",
        ".",
      ].join("\r\n");
      const data = await send(body);
      socket.write("QUIT\r\n");
      return { mail, data };
    } finally {
      setTimeout(() => socket.destroy(), 50).unref();
    }
  }

  /** Cabeçalhos das mensagens da caixa de entrada, por IMAP. */
  async function inboxHeaders(user: string): Promise<string> {
    await pace();
    const socket = tls.connect({ host: "127.0.0.1", port: imapPort, servername: HOST, ca: serverCert, checkServerIdentity: aceitaNomeDoTeste });
    let buffer = "";
    socket.on("data", (chunk: Buffer) => {
      buffer += chunk.toString("utf8");
    });
    const wait = async (re: RegExp): Promise<string> =>
      until(String(re), async () => {
        if (!re.test(buffer)) return null;
        const out = buffer;
        buffer = "";
        return out;
      }, 10_000);
    try {
      await wait(/\* OK/);
      socket.write(`a1 LOGIN "${user}" "${PASSWORD}"\r\n`);
      await wait(/a1 OK/);
      socket.write("a2 SELECT INBOX\r\n");
      const select = await wait(/a2 (OK|NO|BAD)/);
      if (!/ [1-9][0-9]* EXISTS/.test(select)) return "";
      socket.write("a3 FETCH 1:* BODY.PEEK[HEADER]\r\n");
      return await wait(/a3 (OK|NO|BAD)/);
    } finally {
      socket.destroy();
    }
  }

  beforeAll(async () => {
    work = mkdtempSync(path.join(tmpdir(), "tws-sp-"));
    mkdirSync(path.join(work, "etc"));
    // O config.toml do painel; só a rota de saída muda: o que não é local vai para um servidor que recusa (rota
    // `relay` da v0.15, crates/common/src/config/smtp/queue.rs → parse_route; STARTTLS opcional é o padrão).
    const base = renderConfigToml(HOST, SECRET, [], { reportDomain: DOMAIN });
    const route = /^queue\.strategy\.route = .*$/m;
    expect(base).toMatch(route);
    const config = [
      base.replace(route, `queue.strategy.route = [{if = "rcpt_domain == '${DOMAIN}' || rcpt_domain == '${OTHER}'", then = "'paas-local'"}, {else = "'refuser'"}]`),
      "",
      "[queue.route.refuser]",
      'type = "relay"',
      `address = "${REFUSER_ALIAS}"`,
      "port = 25",
      'protocol = "smtp"',
      "tls.implicit = false",
      "",
    ].join("\n");
    writeFileSync(path.join(work, "etc", "config.toml"), config, { mode: 0o600 });

    const octet = (i: number) => Number.parseInt(ID.slice(i * 2, i * 2 + 2), 16);
    docker("network", "create", "--internal", "--subnet", `10.${120 + (octet(0) % 60)}.${octet(1)}.0/24`, INTERNAL);
    docker("network", "create", "--subnet", `10.${180 + (octet(2) % 60)}.${octet(3)}.0/24`, EXTERNAL);

    const refuserScript = [
      "const net=require('net');",
      "net.createServer(c=>{c.write('220 refuser ESMTP\\r\\n');let b='';c.on('data',x=>{b+=x.toString('latin1');let i;",
      "while((i=b.indexOf('\\r\\n'))>=0){const l=b.slice(0,i);b=b.slice(i+2);",
      "if(/^RCPT/i.test(l))c.write('550 5.1.1 No such user here\\r\\n');",
      "else if(/^QUIT/i.test(l)){c.write('221 bye\\r\\n');c.end();}else if(/^EHLO/i.test(l))c.write('250 refuser\\r\\n');else c.write('250 ok\\r\\n');}});c.on('error',()=>{});}).listen(25,'0.0.0.0');",
    ].join("");
    docker("run", "-d", "--name", REFUSER, "--network", INTERNAL, "--network-alias", REFUSER_ALIAS, "node:22-alpine", "node", "-e", refuserScript);
    docker("create", "--name", STALWART, "--network", INTERNAL, "--network-alias", ALIAS, STALWART_IMAGE);
    docker("cp", path.join(work, "etc"), `${STALWART}:${STALWART_BASE_DIR}/`);
    docker("start", STALWART);

    const proxyScript = [
      "const net=require('net');",
      `for (const p of [8080,465,993,25]) net.createServer(c=>{const u=net.connect(p,'${ALIAS}');c.pipe(u);u.pipe(c);c.on('error',()=>u.destroy());u.on('error',()=>c.destroy())}).listen(p,'0.0.0.0');`,
    ].join("");
    docker(
      "run", "-d", "--name", PROXY, "--network", EXTERNAL,
      "-p", "127.0.0.1::8080", "-p", "127.0.0.1::465", "-p", "127.0.0.1::993", "-p", "127.0.0.1::25",
      "node:22-alpine", "node", "-e", proxyScript,
    );
    docker("network", "connect", INTERNAL, PROXY);

    const apiPort = mappedPort(PROXY, 8080);
    submissionsPort = mappedPort(PROXY, 465);
    imapPort = mappedPort(PROXY, 993);
    smtpPort = mappedPort(PROXY, 25);
    client = new StalwartClient(`http://127.0.0.1:${apiPort}`, "admin", SECRET);
    await until("API do Stalwart", async () => {
      const res = await fetch(`http://127.0.0.1:${apiPort}/api/principal?limit=1`, {
        headers: { Authorization: `Basic ${Buffer.from(`admin:${SECRET}`).toString("base64")}` },
      });
      return res.status === 200;
    });
    // A configuração do remetente foi aceita: um erro de compilação do script viraria `config.build-error` com a chave
    // (e o Stalwart aceitaria tudo). O registro do Stalwart sai no stderr do contêiner.
    const startup = spawnSync("docker", ["logs", STALWART], { encoding: "utf8" });
    expect(`${startup.stdout}${startup.stderr}`).toContain("(server.startup)");
    const buildErrors = `${startup.stdout}${startup.stderr}`.split("\n").filter((l) => l.includes("config.build-error"));
    expect(buildErrors.join("\n")).not.toMatch(/sieve|session\.data|session\.auth/i);

    for (const domain of [DOMAIN, OTHER]) {
      await client.createDomain(domain);
      await client.createDkimSignature(domain);
    }
    docker("restart", STALWART);
    await until("API depois do reinício", async () => client.listQueue().then(() => true).catch(() => false));
    // Como o painel faz: a caixa técnica do projeto com o endereço de envio como alias.
    await client.createMailbox(ALICE, PASSWORD, [NOREPLY]);
    await client.createMailbox(BOB, PASSWORD);
    await client.createMailbox(POSTMASTER, PASSWORD);
    await client.createMailbox(CAROL, PASSWORD);
    serverCert = await until("certificado do servidor", async () => {
      await pace();
      return trustedServerCert(submissionsPort);
    });
  }, 240_000);

  afterAll(() => {
    if (process.env.SP_DEBUG === "1") {
      const logs = spawnSync("docker", ["logs", "--tail", "400", STALWART], { encoding: "utf8" });
      writeFileSync(process.env.SP_DEBUG_FILE ?? path.join(tmpdir(), `tws-sp-${ID}.log`), `${logs.stdout}${logs.stderr}`);
    }
    for (const args of [
      ["rm", "-f", "-v", PROXY],
      ["rm", "-f", "-v", REFUSER],
      ["rm", "-f", "-v", STALWART],
      ["network", "rm", INTERNAL],
      ["network", "rm", EXTERNAL],
    ]) {
      try {
        docker(...args);
      } catch {
        // já removido
      }
    }
    if (work) rmSync(work, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }, 60_000);

  const accepted = /^250 /;
  const fromMismatch = SENDER_POLICY_REPLIES.fromMismatch;

  it("envelope e From iguais: aceita", async () => {
    const r = await attempt({ mailFrom: ALICE, headers: [`From: ${ALICE}`] });
    expect(r.data).toMatch(accepted);
  }, 60_000);

  it("From de outro domínio do servidor: 550 5.7.1 com o motivo", async () => {
    const r = await attempt({ mailFrom: ALICE, headers: [`From: ${CAROL}`] });
    expect(r.data).toBe(fromMismatch);
  }, 60_000);

  it("envelope de outro domínio: 501 já no MAIL FROM, como antes", async () => {
    const r = await attempt({ mailFrom: CAROL, headers: [`From: ${CAROL}`] });
    expect(r.mail).toMatch(/^501 5\.5\.4/);
    expect(r.data).toBeNull();
  }, 60_000);

  it("alias da mesma caixa no envelope e no From: aceita", async () => {
    const r = await attempt({ mailFrom: NOREPLY, headers: [`From: "Loja" <${NOREPLY}>`] });
    expect(r.data).toMatch(accepted);
  }, 60_000);

  it("envelope com o login e From com um alias da mesma caixa: recusa (a comparação é com o envelope)", async () => {
    const r = await attempt({ mailFrom: ALICE, headers: [`From: ${NOREPLY}`] });
    expect(r.data).toBe(fromMismatch);
  }, 60_000);

  it("nome de exibição, <...> e maiúsculas: aceita", async () => {
    const r = await attempt({ mailFrom: ALICE, headers: [`From: "Alice Exemplo" <${ALICE.toUpperCase()}>`] });
    expect(r.data).toMatch(accepted);
  }, 60_000);

  it("nome de exibição com acento, codificado e dobrado em várias linhas: aceita", async () => {
    const r = await attempt({ mailFrom: ALICE, headers: [formatFromHeader(ALICE, "Associação de Moradores do Jardim São João e Arredores")] });
    expect(r.data).toMatch(accepted);
  }, 60_000);

  it("vários endereços no From: aceita só se todos forem o do envelope", async () => {
    const same = await attempt({ mailFrom: ALICE, headers: [`From: ${ALICE}, "Alice" <${ALICE.toUpperCase()}>`] });
    expect(same.data).toMatch(accepted);
    const mixed = await attempt({ mailFrom: ALICE, headers: [`From: ${ALICE}, ${CAROL}`] });
    expect(mixed.data).toBe(fromMismatch);
  }, 60_000);

  it("sem From, ou From sem endereço: 550 5.7.1", async () => {
    const none = await attempt({ mailFrom: ALICE, headers: [] });
    expect(none.data).toBe(SENDER_POLICY_REPLIES.missingFrom);
    const group = await attempt({ mailFrom: ALICE, headers: ["From: undisclosed-recipients:;"] });
    expect(group.data).toBe(SENDER_POLICY_REPLIES.missingFrom);
  }, 60_000);

  it("Sender: vale a mesma regra quando existe", async () => {
    const same = await attempt({ mailFrom: ALICE, headers: [`From: ${ALICE}`, `Sender: ${ALICE}`] });
    expect(same.data).toMatch(accepted);
    const other = await attempt({ mailFrom: ALICE, headers: [`From: ${ALICE}`, `Sender: ${CAROL}`] });
    expect(other.data).toBe(SENDER_POLICY_REPLIES.senderMismatch);
  }, 60_000);

  it("Reply-To com outro endereço (formulário de contato) e From da caixa: aceita", async () => {
    const r = await attempt({ mailFrom: NOREPLY, headers: [`From: "Loja" <${NOREPLY}>`, "Reply-To: visitante@externo.test"] });
    expect(r.data).toMatch(accepted);
  }, 60_000);

  it("e-mail recebido de fora (porta 25, sem login) não passa pela regra", async () => {
    const r = await attempt({ inbound: true, mailFrom: "alguem@externo.test", headers: ["From: outra-pessoa@externo2.test"] });
    expect(r.data).toMatch(accepted);
  }, 90_000);

  it("e-mail de teste do painel (postmaster@, nome de exibição, aviso de entrega pedido): aceito", async () => {
    await pace();
    const result = await sendSmtpMail({
      host: "127.0.0.1",
      port: submissionsPort,
      servername: HOST,
      username: POSTMASTER,
      password: PASSWORD,
      from: POSTMASTER,
      fromName: "TWS Panel",
      to: BOB,
      subject: "Teste do TWS Panel",
      text: "Mensagem de teste.",
      envId: `sp-${randomBytes(4).toString("hex")}`,
      messageId: `<sp-${randomBytes(4).toString("hex")}@${DOMAIN}>`,
    });
    expect(result.response).toMatch(/^250 /);
    expect(result.dsn).toBe(true);
  }, 60_000);

  it("aviso de entrega gerado pelo servidor (destino recusou) chega à caixa do remetente", async () => {
    const r = await attempt({ mailFrom: ALICE, headers: [`From: ${ALICE}`], rcpt: `ninguem@${REFUSED_DOMAIN}` });
    expect(r.data).toMatch(accepted);
    const headers = await until("aviso de entrega na caixa da alice", async () => {
      const out = await inboxHeaders(ALICE);
      return /^From: .*MAILER-DAEMON@/im.test(out) ? out : null;
    }, 90_000);
    expect(headers).toMatch(/multipart\/report/i);
  }, 120_000);
});
