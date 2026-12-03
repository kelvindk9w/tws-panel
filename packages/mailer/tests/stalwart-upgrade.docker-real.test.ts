/**
 * A troca do servidor de e-mail da v0.11.8 para a versão fixada, com Docker REAL e pelo mesmo caminho do painel
 * (StalwartManager.upgradeIfNeeded): um Stalwart v0.11.8 montado como o painel antigo montava (mesmo config.toml,
 * volume de dados nomeado) e com dados (domínio com DKIM, caixas com nome de exibição, mensagem entregue e mensagem
 * presa na fila) é trocado; depois, na versão nova, confere contas, domínio, chave DKIM e assinatura, nome de
 * exibição (reaplicado como o MailService faz), a busca IMAP numa mensagem de antes da troca (vazia logo depois da
 * migração; achada depois da reconstrução do índice que o MailService pede, junto com o recálculo de cota), política de
 * remetente, entrega, a fila no formato novo, o registro lido pelo painel e a cópia dos dados antigos com a marca de
 * completa (com a assinatura) e sem o auxiliar da cópia sobrando. Rodar de novo não troca nem copia outra vez.
 *
 * Só roda com PAAS_TEST_REAL_DOCKER=1 (`pnpm test:docker-real`). Precisa das duas imagens do Stalwart (a antiga,
 * STALWART_LEGACY_IMAGE_REF, e a fixada, STALWART_IMAGE_REF, ambas de packages/core/src/images.ts) e da node:22-alpine.
 * O passo "Integração com Docker real" do CI (.github/workflows/ci.yml) baixa as três antes, lendo as duas do
 * images.ts: se faltar uma, o `docker create`/`docker run` daqui baixa sozinho e o download come o prazo do beforeAll.
 * Na máquina de quem desenvolve, baixe antes com `docker pull` das duas referências.
 *
 * Isolamento: as redes do Stalwart são `--internal` (sem internet); um proxy de TCP (node:22-alpine) é a única ponte,
 * com portas só em 127.0.0.1. Tudo o que o teste cria tem o prefixo `tws-up-<id>` (contêineres, redes, o volume de
 * dados e o da cópia) e é removido no fim, só pelos nomes exatos criados nesta execução; as imagens ficam.
 */
import { execFileSync, spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import tls from "node:tls";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { STALWART_LEGACY_IMAGE_REF } from "@paas/core";
import { StalwartClient } from "../src/client.js";
import { isDeliveryLogLine, parseStalwartLogLine } from "../src/delivery-log.js";
import { queueItemFromMessage } from "../src/queue-view.js";
import { SENDER_POLICY_REPLIES } from "../src/sender-policy.js";
import { StalwartManager, STALWART_IMAGE } from "../src/server.js";
import { sendSmtpMail } from "../src/smtp-send.js";
import { BACKUP_DIR, BACKUP_MARKER, backupVolumeName } from "../src/upgrade.js";

const suite = describe.skipIf(process.env.PAAS_TEST_REAL_DOCKER !== "1");

const ID = randomBytes(4).toString("hex");
const P = `tws-up-${ID}`;
const CONTAINER = `${P}-stalwart`;
const PROXY = `${P}-proxy`;
const DEFER = `${P}-defer`;
const DEFER_ALIAS = "parado-up";
const NET_ADMIN = `${P}-admin`;
const NET_MAIL = `${P}-mail`;
const NET_WEB = `${P}-web`;
const EXTERNAL = `${P}-ext`;
const VOLUME = `${P}_data`;
const BACKUP = backupVolumeName(VOLUME);
const DOMAIN = "example.test";
/**
 * Destino que, no servidor antigo, vai para um receptor falso que responde 451 (rota só deste teste): a mensagem fica
 * presa na fila, adiada. Sem a rota, a falta de DNS (rede sem internet) seria falha permanente e a mensagem sairia da fila na hora.
 */
const STUCK = "ninguem@fila.test";
const HOST = `mail.${DOMAIN}`;
const SECRET = `up-${randomBytes(8).toString("hex")}`;
const PASSWORD = `Senha-${randomBytes(6).toString("hex")}`;
const ALICE = `alice@${DOMAIN}`;
const BOB = `bob@${DOMAIN}`;
const CAROL = `carol@${DOMAIN}`;
const ALICE_NAME = "Alice da Loja Antiga";
const BOB_NAME = "Bob Ação";
/** Palavra só do corpo da mensagem entregue antes da troca: a busca por ela usa o índice de texto. */
const BODY_WORD = "jabuticabeira";

function docker(...args: string[]): string {
  return execFileSync("docker", args, { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
}

function mappedPort(container: string, port: number): number {
  const line = docker("port", container, `${port}/tcp`).split("\n")[0] ?? "";
  return Number(line.slice(line.lastIndexOf(":") + 1));
}

async function until<T>(what: string, fn: () => Promise<T | null | false>, timeoutMs = 120_000): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  let last: unknown = null;
  while (Date.now() < deadline) {
    try {
      const value = await fn();
      if (value !== null && value !== false) return value as T;
    } catch (err) {
      last = err;
    }
    await new Promise((r) => setTimeout(r, 1000));
  }
  throw new Error(`esperei demais por ${what}${last ? `: ${String(last)}` : ""}`);
}

/** Uma conversa TLS linha a linha (SMTP na 465 ou IMAP na 993). Certificado autoassinado do Stalwart: aceito aqui. */
function dialog(port: number) {
  const socket = tls.connect({ host: "127.0.0.1", port, servername: HOST, rejectUnauthorized: false });
  let buffer = "";
  socket.on("data", (chunk: Buffer) => {
    buffer += chunk.toString("utf8");
  });
  socket.on("error", () => undefined);
  const wait = (re: RegExp, timeoutMs = 20_000) =>
    until(String(re), async () => {
      const m = re.exec(buffer);
      if (!m) return null;
      const out = buffer.slice(0, m.index + m[0].length);
      buffer = buffer.slice(m.index + m[0].length);
      return out;
    }, timeoutMs);
  return { socket, wait, write: (line: string) => socket.write(`${line}\r\n`) };
}

/** Submissão autenticada com cabeçalho From à escolha; devolve a resposta ao fim do DATA. */
async function submitWithFrom(port: number, login: string, mailFrom: string, from: string, rcpt: string): Promise<string> {
  const d = dialog(port);
  try {
    await d.wait(/^220 .*\r\n/m);
    d.write("EHLO teste.example.test");
    await d.wait(/^250 .*\r\n/m);
    d.write(`AUTH PLAIN ${Buffer.from(`\0${login}\0${PASSWORD}`).toString("base64")}`);
    await d.wait(/^235 .*\r\n/m);
    d.write(`MAIL FROM:<${mailFrom}>`);
    await d.wait(/^250 .*\r\n/m);
    d.write(`RCPT TO:<${rcpt}>`);
    await d.wait(/^25[01] .*\r\n/m);
    d.write("DATA");
    await d.wait(/^354 .*\r\n/m);
    d.write([`From: ${from}`, `To: ${rcpt}`, "Subject: remetente", `Message-ID: <up-${randomBytes(4).toString("hex")}@${DOMAIN}>`, "", "x", "."].join("\r\n"));
    const reply = await d.wait(/^\d{3} .*\r\n/m);
    d.write("QUIT");
    return reply.trim().split("\r\n").pop()!;
  } finally {
    d.socket.destroy();
  }
}

/** Cabeçalhos de todas as mensagens da caixa de entrada, por IMAP. */
async function inboxHeaders(port: number, user: string): Promise<string> {
  const d = dialog(port);
  try {
    await d.wait(/\* OK.*\r\n/);
    d.write(`a1 LOGIN "${user}" "${PASSWORD}"`);
    await d.wait(/a1 OK.*\r\n/);
    d.write("a2 SELECT INBOX");
    const select = await d.wait(/a2 (OK|NO|BAD).*\r\n/);
    if (!/ [1-9][0-9]* EXISTS/.test(select)) return "";
    d.write("a3 FETCH 1:* BODY.PEEK[HEADER]");
    return await d.wait(/a3 (OK|NO|BAD).*\r\n/);
  } finally {
    d.socket.destroy();
  }
}

/** Busca IMAP na caixa de entrada; devolve os números das mensagens achadas. */
async function imapSearch(port: number, user: string, criteria: string): Promise<number[]> {
  const d = dialog(port);
  try {
    await d.wait(/\* OK.*\r\n/);
    d.write(`a1 LOGIN "${user}" "${PASSWORD}"`);
    await d.wait(/a1 OK.*\r\n/);
    d.write("a2 SELECT INBOX");
    await d.wait(/a2 (OK|NO|BAD).*\r\n/);
    d.write(`a3 SEARCH ${criteria}`);
    const out = await d.wait(/a3 (OK|NO|BAD).*\r\n/);
    const line = /^\* SEARCH([ 0-9]*)\r?$/m.exec(out);
    return line ? line[1]!.trim().split(/\s+/).filter(Boolean).map(Number) : [];
  } finally {
    d.socket.destroy();
  }
}

async function send(port: number, from: string, to: string, subject: string, text = "Mensagem de teste da troca de versão."): Promise<string> {
  const result = await sendSmtpMail({
    host: "127.0.0.1",
    port,
    servername: HOST,
    username: from,
    password: PASSWORD,
    from,
    to,
    subject,
    text,
    dsn: false,
    envId: `up-${randomBytes(4).toString("hex")}`,
    messageId: `<up-${randomBytes(4).toString("hex")}@${DOMAIN}>`,
  });
  return result.response;
}

/** Lista a raiz do volume da cópia e a marca, com um contêiner descartável sem rede. */
function readBackup(): { root: string; marker: string; etc: string } {
  const out = docker(
    "run", "--rm", "--network", "none", "-v", `${BACKUP}:/copia:ro`, "--entrypoint", "sh", STALWART_IMAGE, "-c",
    `ls -1 /copia; echo ---; cat /copia/${BACKUP_MARKER} 2>/dev/null; echo ---; ls -1 /copia/${BACKUP_DIR}/etc 2>/dev/null; ls -1 /copia/${BACKUP_DIR}/data | head -3`,
  );
  const [root = "", marker = "", etc = ""] = out.split("---\n");
  return { root, marker, etc };
}

suite("troca do Stalwart v0.11.8 → versão fixada (Docker real, rede interna)", () => {
  let work = "";
  let apiPort = 0;
  let submissionsPort = 0;
  let imapPort = 0;
  let client: StalwartClient;
  let manager: StalwartManager;
  let dkimBefore = "";
  let namesBefore: Record<string, string> = {};
  let outcome: Awaited<ReturnType<StalwartManager["upgradeIfNeeded"]>>;
  let principalsAfterMigration: Array<{ name: string; description?: string }> = [];
  let searchBeforeReindex: number[] = [];
  let queueAfterMigration: Awaited<ReturnType<StalwartClient["listQueue"]>>["items"] = [];

  beforeAll(async () => {
    work = mkdtempSync(path.join(tmpdir(), "tws-up-"));
    mkdirSync(path.join(work, "etc"));
    // O config.toml que o painel antigo gerava (fixture), com os valores deste teste.
    const legacy = readFileSync(path.join(import.meta.dirname, "fixtures", "stalwart-v0.11-config.toml"), "utf8")
      .replace("__HOSTNAME__", HOST)
      .replace("__SECRET__", SECRET)
      .replace("__REPORT_DOMAIN__", DOMAIN);
    expect(legacy).toContain('path = "/opt/stalwart-mail/data"');
    // só deste teste: fila.test vai para o receptor que adia (chave antes da primeira seção; formato da v0.11)
    const [first, ...rest] = legacy.split("\n");
    const withStuckRoute = [
      first,
      `queue.outbound.next-hop = [{if = "is_local_domain('', rcpt_domain)", then = "'local'"}, {if = "rcpt_domain == 'fila.test'", then = "'parado'"}, {else = false}]`,
      'queue.outbound.tls.starttls = "optional"',
      ...rest,
      "",
      "[remote.parado]",
      `address = "${DEFER_ALIAS}"`,
      "port = 25",
      'protocol = "smtp"',
      "tls.implicit = false",
      "",
    ].join("\n");
    writeFileSync(path.join(work, "etc", "config.toml"), withStuckRoute, { mode: 0o600 });

    // Redes do Stalwart sem internet, criadas antes (o gerenciador só cria as que faltam).
    const octet = (i: number) => Number.parseInt(ID.slice(i * 2, i * 2 + 2), 16);
    docker("network", "create", "--internal", "--label", "paas.managed=true", "--subnet", `10.${120 + (octet(0) % 60)}.${octet(1)}.0/24`, NET_ADMIN);
    docker("network", "create", "--internal", "--label", "paas.managed=true", "--subnet", `10.${120 + (octet(1) % 60)}.${octet(2)}.0/24`, NET_MAIL);
    docker("network", "create", "--internal", "--label", "paas.managed=true", "--subnet", `10.${120 + (octet(2) % 60)}.${octet(3)}.0/24`, NET_WEB);
    docker("network", "create", "--subnet", `10.${180 + (octet(3) % 60)}.${octet(0)}.0/24`, EXTERNAL);

    const deferScript = [
      "const net=require('net');",
      "net.createServer(c=>{c.write('220 defer ESMTP\\r\\n');let b='';c.on('data',x=>{b+=x.toString('latin1');let i;",
      "while((i=b.indexOf('\\r\\n'))>=0){const l=b.slice(0,i);b=b.slice(i+2);",
      "if(/^RCPT/i.test(l))c.write('451 4.3.0 Try again later\\r\\n');",
      "else if(/^QUIT/i.test(l)){c.write('221 bye\\r\\n');c.end();}else if(/^EHLO/i.test(l))c.write('250 defer\\r\\n');else c.write('250 ok\\r\\n');}});c.on('error',()=>{});}).listen(25,'0.0.0.0');",
    ].join("");
    docker("run", "-d", "--name", DEFER, "--network", NET_ADMIN, "--network-alias", DEFER_ALIAS, "node:22-alpine", "node", "-e", deferScript);

    // O servidor antigo, como o painel antigo criava: volume nomeado nos dados, config.toml entregue por docker cp.
    docker("volume", "create", "--label", "paas.managed=true", VOLUME);
    docker("create", "--name", CONTAINER, "--network", NET_ADMIN, "-v", `${VOLUME}:/opt/stalwart-mail/data`, "--label", "paas.managed=true", STALWART_LEGACY_IMAGE_REF);
    docker("cp", path.join(work, "etc"), `${CONTAINER}:/opt/stalwart-mail/`);
    docker("start", CONTAINER);

    const proxyScript = [
      "const net=require('net');",
      `for (const p of [8080,465,993]) net.createServer(c=>{const u=net.connect(p,'${CONTAINER}');c.pipe(u);u.pipe(c);c.on('error',()=>u.destroy());u.on('error',()=>c.destroy())}).listen(p,'0.0.0.0');`,
    ].join("");
    docker("run", "-d", "--name", PROXY, "--network", EXTERNAL, "-p", "127.0.0.1::8080", "-p", "127.0.0.1::465", "-p", "127.0.0.1::993", "node:22-alpine", "node", "-e", proxyScript);
    docker("network", "connect", NET_ADMIN, PROXY);
    apiPort = mappedPort(PROXY, 8080);
    submissionsPort = mappedPort(PROXY, 465);
    imapPort = mappedPort(PROXY, 993);
    client = new StalwartClient(`http://127.0.0.1:${apiPort}`, "admin", SECRET);
    await until("API do Stalwart antigo", async () => client.listQueue(1).then(() => true));

    // Dados na versão antiga, pelos mesmos pedidos que o painel faz.
    await client.createDomain(DOMAIN);
    const signature = await client.createDkimSignature(DOMAIN);
    dkimBefore = await client.getDkimPublicKey(signature);
    docker("restart", CONTAINER); // o painel reinicia para a chave DKIM nova valer
    await until("API depois do reinício", async () => client.listQueue(1).then(() => true));
    await client.createMailbox(ALICE, PASSWORD, [], ALICE_NAME);
    await client.createMailbox(BOB, PASSWORD, [], BOB_NAME);
    await client.createMailbox(CAROL, PASSWORD);
    await until("caixa pronta para enviar", async () => send(submissionsPort, ALICE, BOB, "Antes da troca", `Corpo com ${BODY_WORD} para a busca.`).then(() => true));
    await send(submissionsPort, ALICE, STUCK, "Presa na fila");
    await until("mensagem entregue na caixa do bob", async () => /Subject: Antes da troca/.test(await inboxHeaders(imapPort, BOB)));
    await until("mensagem adiada na fila", async () => {
      const { items } = await client.listQueue();
      return items.length > 0;
    });

    // Como o MailService: os nomes de exibição antes da troca (a migração da v0.15 os perde).
    const boxes = await client.listPrincipals("individual");
    namesBefore = Object.fromEntries(boxes.filter((b) => b.description).map((b) => [b.name, b.description!]));
    expect(namesBefore).toEqual({ [ALICE]: ALICE_NAME, [BOB]: BOB_NAME });

    // A troca, pelo caminho do painel.
    const ports = { smtp: 0, submission: 0, submissions: 0, imap: 0, imaps: 0, http: 0 };
    const base = 41000 + (octet(0) % 200) * 10;
    for (const [i, k] of (Object.keys(ports) as Array<keyof typeof ports>).entries()) ports[k] = base + i;
    manager = new StalwartManager({
      configDir: path.join(work, "stalwart"),
      hostname: HOST,
      adminSecret: SECRET,
      ports,
      containerName: CONTAINER,
      network: NET_ADMIN,
      mailNetwork: NET_MAIL,
      webmailNetwork: NET_WEB,
      dataVolume: VOLUME,
      reportDomain: DOMAIN,
      apiBaseUrl: `http://127.0.0.1:${apiPort}`,
    });
    expect(await manager.upgradeNeeded()).toEqual({ image: STALWART_LEGACY_IMAGE_REF, legacy: true });
    outcome = await manager.upgradeIfNeeded();
    // o proxy fala com o contêiner pelo nome; o novo tem o mesmo nome na mesma rede
    await manager.waitReady(15 * 60_000);
    // a fila logo depois da migração (antes da próxima tentativa, que na versão nova vai pelo MX e falharia de vez)
    queueAfterMigration = (await client.listQueue()).items;
    principalsAfterMigration = await client.listPrincipals("individual");
    searchBeforeReindex = await imapSearch(imapPort, BOB, `BODY "${BODY_WORD}"`);
    // o que o MailService faz depois (finishUpgrade): reaplica os nomes e reconstrói o índice de busca
    for (const [email, name] of Object.entries(namesBefore)) await client.setMailboxDisplayName(email, name);
    await client.reindexEmailSearch();
    for (const email of Object.keys(namesBefore)) await client.recalculateQuota(email);
  }, 15 * 60_000);

  afterAll(() => {
    if (process.env.UP_DEBUG === "1") {
      const logs = spawnSync("docker", ["logs", "--tail", "600", CONTAINER], { encoding: "utf8" });
      writeFileSync(process.env.UP_DEBUG_FILE ?? path.join(tmpdir(), `tws-up-${ID}.log`), `${logs.stdout}${logs.stderr}`);
    }
    // Só o que esta execução criou, pelos nomes exatos.
    for (const args of [
      ["rm", "-f", "-v", PROXY],
      ["rm", "-f", "-v", DEFER],
      ["rm", "-f", "-v", CONTAINER],
      ["rm", "-f", "-v", `${CONTAINER}-copia`],
      ["network", "rm", NET_ADMIN],
      ["network", "rm", NET_MAIL],
      ["network", "rm", NET_WEB],
      ["network", "rm", EXTERNAL],
      ["volume", "rm", VOLUME],
      ["volume", "rm", BACKUP],
    ]) {
      try {
        docker(...args);
      } catch {
        // já removido
      }
    }
    if (work) rmSync(work, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }, 120_000);

  it("trocou, com a cópia dos dados antigos feita antes, e o contêiner novo está na imagem fixada", async () => {
    expect(outcome).toMatchObject({ kind: "upgraded", from: STALWART_LEGACY_IMAGE_REF, backupVolume: BACKUP });
    const copied = (outcome as { copied: { files: number; bytes: number; reused: boolean } | null }).copied!;
    expect(copied.files).toBeGreaterThan(3);
    expect(copied.bytes).toBeGreaterThan(0);
    expect(copied.reused).toBe(false);
    // o auxiliar da cópia (nome fixo) não sobra
    expect(docker("ps", "-a", "--filter", `name=^${CONTAINER}-copia$`, "--format", "{{.Names}}")).toBe("");
    expect(docker("inspect", "-f", "{{.Config.Image}}", CONTAINER)).toBe(STALWART_IMAGE);
    // mesmo volume de dados, agora na pasta nova; teto de memória no contêiner novo
    expect(docker("inspect", "-f", "{{range .Mounts}}{{if .Name}}{{.Name}}={{.Destination}} {{end}}{{end}}", CONTAINER)).toContain(`${VOLUME}=/opt/stalwart/data`);
    expect(Number(docker("inspect", "-f", "{{.HostConfig.Memory}}", CONTAINER))).toBe(1024 * 1024 * 1024);
    expect(await manager.configUsesCurrentLayout()).toBe(true);
  });

  it("a cópia guarda a pasta inteira do Stalwart antigo (etc/ e data/) e a marca de completa", () => {
    const backup = readBackup();
    expect(backup.root.split("\n")).toEqual(expect.arrayContaining([BACKUP_MARKER, BACKUP_DIR]));
    expect(backup.marker).toContain(`imagem=${STALWART_LEGACY_IMAGE_REF}`);
    expect(backup.marker).toMatch(/arquivos_bytes=\d+ \d+/);
    expect(backup.marker).toMatch(/assinatura=[0-9a-f]{64}\n/);
    expect(backup.etc).toContain("config.toml");
    // o volume da cópia é do painel (a limpeza do Docker não o apaga)
    expect(docker("volume", "inspect", "-f", "{{index .Labels \"paas.role\"}}", BACKUP)).toBe("stalwart-backup");
  });

  it("contas, domínio e chave DKIM sobreviveram; o nome de exibição volta pela regravação do painel", async () => {
    const names = (await client.listPrincipals("individual")).map((p) => p.name).sort();
    expect(names).toEqual(expect.arrayContaining([ALICE, BOB, CAROL]));
    expect((await client.listPrincipals("domain")).map((p) => p.name)).toContain(DOMAIN);
    expect(await client.getDkimPublicKey(`rsa-${DOMAIN}`)).toBe(dkimBefore);
    // registra o que a migração fez com o nome (motivo da regravação; ver MailService.finishUpgrade)
    const migrated = principalsAfterMigration.find((p) => p.name === ALICE)?.description ?? null;
    expect([null, "", ALICE_NAME]).toContain(migrated);
    const after = await client.listPrincipals("individual");
    expect(after.find((p) => p.name === ALICE)?.description).toBe(ALICE_NAME);
    expect(after.find((p) => p.name === BOB)?.description).toBe(BOB_NAME);
  });

  it("a mensagem entregue antes continua na caixa, e uma nova sai assinada com a chave DKIM de antes", async () => {
    await send(submissionsPort, ALICE, BOB, "Depois da troca");
    const headers = await until("mensagem nova na caixa do bob", async () => {
      const out = await inboxHeaders(imapPort, BOB);
      return /Subject: Depois da troca/.test(out) ? out : null;
    });
    expect(headers).toMatch(/Subject: Antes da troca/);
    const after = headers.slice(headers.indexOf("Subject: Depois da troca") - 4000);
    expect(after).toMatch(new RegExp(`DKIM-Signature: [\\s\\S]*?\\bd=${DOMAIN.replace(".", "\\.")}\\b`));
  }, 120_000);

  it("a busca IMAP acha a mensagem de antes da troca depois de reconstruir o índice (o painel pede ao terminar)", async () => {
    // controle: mensagem nova, indexada pela versão nova
    await until("mensagem nova achada pela busca", async () => (await imapSearch(imapPort, BOB, 'SUBJECT "Depois da troca"')).length === 1);
    // a migração não leva o índice de busca: a mensagem de antes não aparece (UPGRADING/v0_15.md, "Rebuild search indexes")
    expect(searchBeforeReindex).toEqual([]);
    const bySubject = await until("mensagem de antes achada depois da reindexação", async () => {
      const found = await imapSearch(imapPort, BOB, 'SUBJECT "Antes da troca"');
      return found.length === 1 ? found : null;
    }, 90_000);
    expect(await imapSearch(imapPort, BOB, `BODY "${BODY_WORD}"`)).toEqual(bySubject);
    expect(await imapSearch(imapPort, BOB, `TEXT "${BODY_WORD}"`)).toEqual(bySubject);
  }, 150_000);

  it("a política de remetente do painel vale na versão nova", async () => {
    expect(await submitWithFrom(submissionsPort, ALICE, ALICE, ALICE, BOB)).toMatch(/^250 /);
    expect(await submitWithFrom(submissionsPort, ALICE, ALICE, CAROL, BOB)).toBe(SENDER_POLICY_REPLIES.fromMismatch);
  }, 60_000);

  it("a mensagem presa continua na fila, lida no formato novo (destinatário com estado próprio)", async () => {
    const stuck = queueAfterMigration.find((m) => (m.recipients ?? []).some((r) => r.address === STUCK));
    expect(stuck).toBeDefined();
    expect(stuck!.domains).toBeUndefined();
    const view = queueItemFromMessage(stuck!);
    expect(view.recipients).toEqual([expect.objectContaining({ address: STUCK, domain: "fila.test" })]);
    expect(["waiting", "deferred"]).toContain(view.recipients[0]!.state);
  });

  it("o registro da versão nova é lido pelo painel (eventos de entrega com os campos de antes)", async () => {
    // sem DNS na rede do teste: o resultado é a recusa de vez (ou adiamento), registrada com os campos da tentativa
    await send(submissionsPort, ALICE, "outra@fila.test", "Registro");
    const line = await until("linha da tentativa no registro", async () => {
      const logs = spawnSync("docker", ["logs", "--since", "10m", CONTAINER], { encoding: "utf8" });
      const parsed = `${logs.stdout}${logs.stderr}`
        .split("\n")
        .filter(isDeliveryLogLine)
        .map(parseStalwartLogLine)
        .filter((l) => l !== null);
      return (
        parsed.find(
          (l) => ["queue.rescheduled", "delivery.dsn-perm-fail", "delivery.dsn-temp-fail"].includes(l.event) && JSON.stringify(l.all("to")).includes("outra@fila.test"),
        ) ?? null
      );
    }, 90_000);
    expect(line.get("queueId")).toBeDefined();
    expect(JSON.stringify(line.get("from"))).toContain(ALICE);
  }, 120_000);

  it("rodar de novo não troca nem copia outra vez", async () => {
    expect(await manager.upgradeNeeded()).toBeNull();
    expect(await manager.upgradeIfNeeded()).toEqual({ kind: "current" });
    expect(readBackup().marker).toContain(`imagem=${STALWART_LEGACY_IMAGE_REF}`);
  });
});
