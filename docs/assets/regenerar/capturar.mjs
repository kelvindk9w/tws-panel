// Gera os prints do README com a API simulada (dados fictícios).
// Uso: node capturar.mjs <pasta-de-saida> [base-url] [pt-BR|en]
import { chromium } from "playwright-core";
import { mkdirSync } from "node:fs";

const OUT = process.argv[2] ?? "./out";
const BASE = process.argv[3] ?? "http://localhost:5199";
const EN = process.argv[4] === "en";
/** Dado fictício no idioma da captura. Textos que o servidor escreve ficam em português nos dois, como no painel. */
const tr = (pt, en) => (EN ? en : pt);
mkdirSync(OUT, { recursive: true });

const IP = "203.0.113.10";
const AUTO = "203-0-113-10.sslip.io";
const DOMAIN = tr("exemplo.com.br", "example.com");
const SHOP = tr("loja", "store");
const ORG = tr("exemplo", "example");
const MAIL_DOMAIN = `${tr("envio", "send")}.${DOMAIN}`;
const now = Date.now();
const ago = (min) => new Date(now - min * 60_000).toISOString();
const ahead = (min) => new Date(now + min * 60_000).toISOString();

// ---------------------------------------------------------------- projetos
const detectionCompose = {
  type: "compose", composeFile: "docker-compose.yml", outputDir: null, packageManager: null, buildCommand: null,
  proxyService: "app", proxyPort: 3000, warnings: [], details: ["docker-compose.yml adotado sem reescrever."],
  services: [
    { name: "app", image: null, build: { context: ".", dockerfile: "Dockerfile" }, publishedPorts: [], internalPorts: [{ port: 3000, source: "expose" }], networkMode: null, dependsOn: [{ service: "db", condition: "service_healthy" }], healthcheck: null, profiles: [] },
    { name: "db", image: "postgres:16-alpine", build: null, publishedPorts: [], internalPorts: [{ port: 5432, source: "dockerfile" }], networkMode: null, dependsOn: [], healthcheck: "compose", profiles: [] },
  ],
};
function project(id, name, slug, domain, extra = {}) {
  return {
    id, name, slug, ingestMode: "git", source: `https://github.com/${ORG}/${slug}`, branch: "main", domain,
    aliases: [], websocket: false, detection: detectionCompose, proxyService: null, proxyPort: null,
    createdAt: ago(60 * 24 * 12), updatedAt: ago(60 * 5), lastDeployAt: ago(42), lastDeployStatus: "success",
    deployedBranch: "main", deployedSource: `https://github.com/${ORG}/${slug}`, ...extra,
  };
}
function container(slug, service, image, extra = {}) {
  return {
    id: `${slug}-${service}`.padEnd(12, "0"), name: `paas-${slug}-${service}-1`, image, state: "running",
    status: "Up 42 minutes (healthy)", managed: true, projectSlug: slug, composeProject: `paas-${slug}`,
    service, health: "healthy", ports: [], ...extra,
  };
}
const LOJA = project("p1", tr("Loja", "Store"), SHOP, `${SHOP}.${DOMAIN}`, { aliases: [`${SHOP}.${AUTO}`] });
const LOJA_CONTAINERS = [container(SHOP, "app", `paas-${SHOP}-app:latest`), container(SHOP, "db", "postgres:16-alpine")];
const SITE = project("p2", tr("Site institucional", "Company website"), "site", DOMAIN, {
  detection: { type: "static", composeFile: null, outputDir: null, packageManager: null, buildCommand: null, proxyService: null, proxyPort: null, warnings: [], details: [] },
});
const SITE_CONTAINERS = [container("site", "web", "caddy:2-alpine", { composeProject: null, service: null, health: null, status: "Up 3 days" })];
const BLOG = project("p3", "Blog", "blog", `blog.${DOMAIN}`, { ingestMode: "git", lastDeployAt: ago(60 * 26) });
const BLOG_CONTAINERS = [container("blog", "app", "ghost:5-alpine", { health: null, status: "Up 26 hours" })];
const cred = { configured: false, hint: null, username: null, updatedAt: null };
const PROJECTS = [
  { project: LOJA, status: "running", containers: LOJA_CONTAINERS, url: `https://${SHOP}.${DOMAIN}`, credential: cred },
  { project: SITE, status: "running", containers: SITE_CONTAINERS, url: `https://${DOMAIN}`, credential: cred },
  { project: BLOG, status: "running", containers: BLOG_CONTAINERS, url: `https://blog.${DOMAIN}`, credential: cred },
];
const ALL_CONTAINERS = [
  ...LOJA_CONTAINERS, ...SITE_CONTAINERS, ...BLOG_CONTAINERS,
  { id: "caddy0000000", name: "paas-caddy", image: "caddy:2", state: "running", status: "Up 3 days", managed: true, projectSlug: null, composeProject: null, service: null, health: null, ports: ["0.0.0.0:80->80/tcp", "0.0.0.0:443->443/tcp"] },
  { id: "stalwart0000", name: "paas-stalwart", image: "stalwartlabs/stalwart:v0.15.5", state: "running", status: "Up 3 days", managed: true, projectSlug: null, composeProject: null, service: null, health: null, ports: [] },
];
const JOBS = [
  { id: "j3", projectId: "p1", status: "success", createdAt: ago(43), startedAt: ago(43), finishedAt: ago(42), steps: [{ name: "clone", status: "done" }, { name: "build", status: "done" }, { name: "up", status: "done" }, { name: "health", status: "done" }], log: "", error: null },
  { id: "j2", projectId: "p1", status: "success", createdAt: ago(60 * 26), startedAt: ago(60 * 26), finishedAt: ago(60 * 26 - 2), steps: [], log: "", error: null },
];

const upToDate = ({ project: p }) => ({ projectId: p.id, state: "up_to_date", branch: "main", remoteCommit: "a1b2c3d", deployedCommit: "a1b2c3d", reason: null, checkedAt: ago(5) });

// ---------------------------------------------------------------- roteiro
const ONBOARDING = {
  steps: [
    { id: "hardening", status: "done", optional: false, detail: "8 de 8 fases resolvidas · nota do Lynis 81" },
    { id: "two-factor", status: "done", optional: false, detail: "Ligada na sua conta." },
    { id: "panel-domain", status: "done", optional: false, detail: `Ligado em ${tr("painel", "panel")}.${DOMAIN}.` },
    { id: "email", status: "done", optional: true, detail: `Ligado · ${MAIL_DOMAIN} com o DNS certo.` },
    { id: "notifications", status: "done", optional: true, detail: "Telegram conectado." },
    { id: "backups", status: "done", optional: true, detail: "Armazenamento externo conectado." },
  ],
  started: true, complete: true, hidden: false, projectsDir: "/opt/tws-projects",
};

// ---------------------------------------------------------------- e-mail
const MAILHOST = `mail.${MAIL_DOMAIN}`;
const rec = (id, type, name, expected, purpose) => ({ id, type, name, expected, purpose, status: "found", found: [expected], note: null });
const DKIM = "v=DKIM1; k=rsa; p=MIIBIjANBgkqhkiG9w0BAQEFAAOCAQ8AMIIBCgKCAQEAx3mPq8Tz1exemploFicticio0aZ9bQ7rL2vN4kW8sY1fH6jD3uE5tG0cR";
const CHECKLIST = {
  domain: MAIL_DOMAIN, mailHostname: MAILHOST, serverIp: IP,
  records: [
    rec("a", "A", MAILHOST, IP, "Aponta o nome do servidor de e-mail para o IP da VPS."),
    rec("mx", "MX", MAIL_DOMAIN, `10 ${MAILHOST}`, "Diz para onde vão os e-mails enviados a este domínio."),
    rec("spf", "TXT", MAIL_DOMAIN, `v=spf1 ip4:${IP} -all`, "Autoriza só esta VPS a enviar em nome do domínio."),
    rec("dkim", "TXT", `rsa._domainkey.${MAIL_DOMAIN}`, DKIM, "Assinatura digital que prova que a mensagem saiu daqui."),
    rec("dmarc", "TXT", `_dmarc.${MAIL_DOMAIN}`, `v=DMARC1; p=quarantine; rua=mailto:dmarc@${MAIL_DOMAIN}`, "Diz o que fazer com mensagens que falham no SPF/DKIM."),
  ],
  ptr: { ip: IP, expected: MAILHOST, status: "found", found: [MAILHOST], forwardConfirmed: true, provider: null, ticketText: null },
  suggestion: "Quando os relatórios estiverem limpos, evolua o DMARC para p=reject.",
};
const VERIFY = { ...CHECKLIST, verifiedAt: new Date(now).toISOString(), summary: { ok: 6, total: 6 } };
const MAILBOXES = {
  mailboxes: [
    { id: `${tr("contato", "hello")}@${MAIL_DOMAIN}`, localPart: tr("contato", "hello"), domain: MAIL_DOMAIN, kind: "user", createdAt: ago(60 * 24 * 5) },
    { id: `${SHOP}@${MAIL_DOMAIN}`, localPart: SHOP, domain: MAIL_DOMAIN, kind: "project", createdAt: ago(60 * 24 * 4), projectId: "p1" },
    { id: `postmaster@${MAIL_DOMAIN}`, localPart: "postmaster", domain: MAIL_DOMAIN, kind: "system", createdAt: ago(60 * 24 * 6) },
  ],
};
const WEBMAIL = {
  enabled: true, installed: true, running: true, image: "roundcube/roundcubemail:1.7.6-apache-nonroot", containerName: "paas-webmail",
  mailServerRunning: true, tlsVerified: true,
  links: [{ domain: MAIL_DOMAIN, host: MAILHOST, url: `https://${MAILHOST}/` }], blockedIps: 0, message: null,
};

const okCheck = (id, params, code = "ok") => ({ id, level: "ok", inbox: true, code, params });
const HEALTH_CHECKS = [
  okCheck("a", { host: MAILHOST, ip: IP }), okCheck("mx", { host: MAILHOST }), okCheck("spf", { lookups: 0 }, "ok_hard"),
  okCheck("dkim", { bits: 2048, selector: "rsa" }), okCheck("dmarc", { policy: "quarantine" }, "quarantine"),
  okCheck("helo", { host: MAILHOST, ip: IP }), okCheck("ptr", { ip: IP, expected: MAILHOST }), okCheck("port25", { host: "gmail-smtp-in.l.google.com" }),
];
const zero = { warn: 0, critical: 0, optional: 0, acknowledged: 0 };
const HEALTH = {
  plan: { domain: MAIL_DOMAIN, serverHostname: MAILHOST, records: [], mtaStsPolicy: "", ptr: { ip: IP, expected: MAILHOST } },
  report: {
    domain: MAIL_DOMAIN, checkedAt: ago(3), level: "ok", counts: { ok: 8, ...zero }, checks: HEALTH_CHECKS, inboxIssues: [],
    scopes: { server: { level: "ok", counts: { ok: 3, ...zero } }, domain: { level: "ok", counts: { ok: 5, ...zero } } },
  },
};

// ---------------------------------------------------------------- recursos
const GB = 1024 ** 3;
const spark = (base, swing) => Array.from({ length: 96 }, (_, i) => {
  const v = Math.max(0, base + swing * Math.sin(i / 9) + swing * 0.5 * Math.sin(i / 2.3));
  return { t: Math.floor(now / 1000) - 86400 + i * 900, v, max: v * 1.15 };
});
const METRICS = {
  generatedAt: new Date(now).toISOString(),
  collector: { mode: "full", hostSource: "mounted", containerSource: "cgroup", lastTickAt: ago(0.3), lastError: null, retention: { minuteHours: 48, hourDays: 90, dayDays: 730 } },
  cpu: { level: "ok", spark: spark(18, 8), busyPct: 21.4, stealPct: 0.2, psi: 1, cores: 2 },
  memory: { level: "ok", spark: spark(52, 4), usedPct: 54, availBytes: 1.8 * GB, totalBytes: 4 * GB, swapUsedBytes: 0, psi: 0, oomKills24h: 0 },
  disk: { level: "ok", spark: spark(37, 0.6), usedPct: 38, freeBytes: 48 * GB, inodePct: 6, daysToFull: null },
  network: { level: "ok", spark: spark(90_000, 50_000), rxBytesPerSecond: 84_000, txBytesPerSecond: 212_000 },
  projects: { level: "ok", spark: [], running: 3, total: 3, problems: [], problemCount: 0 },
  protections: { level: "ok", certificates: { total: 5, problems: 0 }, backups: { destinationConnected: true, lastFailure: false } },
};

// ---------------------------------------------------------------- backups
function target(id, kind, name, partial = {}) {
  return {
    id, kind, name, folder: id, enabled: true, frequencyHours: 24, localKeep: 2, remoteKeep: 5,
    lastBackup: null, lastSuccessAt: ago(60 * 9), lastRemoteVerifiedAt: ago(60 * 9 - 2), nextRunAt: ahead(60 * 15), available: true, ...partial,
  };
}
function brec(id, targetId, targetName, minAgo, sizeBytes, partial = {}) {
  return {
    id, target: targetId, targetName, operation: "backup", trigger: "schedule", status: "success",
    queuedAt: ago(minAgo), startedAt: ago(minAgo), finishedAt: ago(minAgo - 1),
    fileName: "2026-10-15_03-00.7z", sizeBytes, local: true, remote: "verified", remoteEncrypted: true,
    remoteDetail: null, steps: [], warnings: [], error: null, ...partial,
  };
}
const H1 = brec("b1", "panel", "Painel", 60 * 9, 1_830_000);
const H2 = brec("b2", "email", "E-mail", 60 * 9 - 3, 24_600_000);
const H3 = brec("b3", "project:p1", tr("Loja", "Store"), 60 * 9 - 6, 58_400_000);
const BACKUPS = {
  destination: {
    type: "s3", provider: "r2", endpoint: "https://0123456789abcdef.r2.cloudflarestorage.com", region: "auto",
    bucket: "tws-backups", accessKeyHint: "…7f3a", connectedAt: ago(60 * 24 * 3), testedAt: ago(60 * 24 * 3),
  },
  encryption: { enabled: true, passwordSet: true, passwordSetAt: ago(60 * 24 * 3), acknowledgedAt: ago(60 * 24 * 3), lastTestAt: ago(60 * 24), lastTestOk: true },
  targets: [
    target("panel", "panel", "Painel", { lastBackup: H1 }),
    target("email", "email", "E-mail", { lastBackup: H2 }),
    target("project:p1", "project", tr("Loja", "Store"), { lastBackup: H3, folder: SHOP }),
    target("project:p3", "project", "Blog", { lastBackup: brec("b4", "project:p3", "Blog", 60 * 9 - 8, 12_100_000), folder: "blog" }),
  ],
  running: null, queued: [], history: [H3, H2, H1],
  timezone: "UTC-03:00", backupHour: 3, archiverAvailable: true,
  localPath: "/var/lib/docker/volumes/paas_data/_data/backups",
};

// ---------------------------------------------------------------- roteador
const ME = { user: { id: "u1", username: "admin", createdAt: ago(60 * 24 * 14) }, session: { expiresAt: ahead(60 * 12) }, preferences: { navLayout: "top" } };
const unknown = new Set();
function handle(method, path, search) {
  const key = `${method} ${path}`;
  switch (key) {
    case "GET /api/auth/me": return ME;
    case "GET /api/auth/2fa": return { enabled: true, recoveryCodesLeft: 10 };
    case "GET /api/alerts": return { alerts: [], total: 0, openCount: 0, page: 1, perPage: 1 };
    case "GET /api/onboarding": return ONBOARDING;
    case "GET /api/projects/basic": return { projects: PROJECTS.map(({ project, url, credential }) => ({ project, url, credential })) };
    case "GET /api/projects/p1/basic": return { project: LOJA, url: PROJECTS[0].url, credential: cred };
    case "GET /api/projects/update-status": return { statuses: PROJECTS.map(upToDate) };
    case "GET /api/projects/p1/update-status": return { status: upToDate(PROJECTS[0]) };
    case "GET /api/metrics/summary": return METRICS;
    case "GET /api/restore-reconciliation": return { items: [] };
    case "GET /api/projects/p1/guardrails/dismissals": return { dismissals: [] };
    case `GET /api/mail/domains/${MAIL_DOMAIN}/health`: return HEALTH;
    case "GET /api/projects": return { projects: PROJECTS };
    case "GET /api/docker/containers": return { containers: ALL_CONTAINERS };
    case "GET /api/projects/p1": return PROJECTS[0];
    case "GET /api/projects/p1/jobs": return { jobs: JOBS };
    case "GET /api/projects/p1/https": return { domains: [
      { domain: `${SHOP}.${DOMAIN}`, ok: true, issuer: "Let's Encrypt", validTo: ahead(60 * 24 * 71), error: null },
      { domain: `${SHOP}.${AUTO}`, ok: true, issuer: "Let's Encrypt", validTo: ahead(60 * 24 * 64), error: null },
    ] };
    case "GET /api/projects/p1/repo-visibility": return { visibility: "public" };
    case "GET /api/projects/p1/env": return { vars: [] };
    case "GET /api/projects/p1/email": return { email: {
      enabled: true, domain: MAIL_DOMAIN, mailbox: `${SHOP}@${MAIL_DOMAIN}`, mailFrom: `${SHOP}@${MAIL_DOMAIN}`, fromName: tr("Loja Exemplo", "Example Store"),
      env: { SMTP_HOST: MAILHOST, SMTP_PORT: "587", SMTP_USER: `${SHOP}@${MAIL_DOMAIN}`, SMTP_PASS: "••••••••", MAIL_FROM: `${SHOP}@${MAIL_DOMAIN}`, MAIL_FROM_NAME: tr("Loja Exemplo", "Example Store") },
      envLinks: {},
    } };
    case `GET /api/mail/domains/${MAIL_DOMAIN}/dns`: return CHECKLIST;
    case `POST /api/mail/domains/${MAIL_DOMAIN}/verify`: return VERIFY;
    case `GET /api/mail/domains/${MAIL_DOMAIN}/mailboxes`: return MAILBOXES;
    case "GET /api/mail/webmail": return WEBMAIL;
    case "GET /api/backups": return BACKUPS;
  }
  if (path.startsWith("/api/domains/suggest")) return { auto: `${SHOP}.${AUTO}`, publicIp: IP };
  unknown.add(key);
  return null;
}

const browser = await chromium.launch();
const ctx = await browser.newContext({ viewport: { width: 1400, height: 900 }, deviceScaleFactor: 2, colorScheme: "dark", locale: tr("pt-BR", "en-US"), timezoneId: "America/Sao_Paulo" });
const page = await ctx.newPage();
page.on("pageerror", (e) => console.log("  pageerror:", e.message.slice(0, 300)));
page.on("console", (m) => { if (m.type() === "error") console.log("  console:", m.text().slice(0, 300)); });
await page.route("**/api/**", async (route) => {
  const req = route.request();
  const u = new URL(req.url());
  const body = handle(req.method(), u.pathname, u.search);
  if (body === null) return route.fulfill({ status: 404, json: { error: "not_found", message: "simulado" } });
  return route.fulfill({ json: body });
});

// maxHeight: corta a página inteira nessa altura (prints longos demais pesam e não ajudam).
async function shot(name, path, prepare, fullPage = false, maxHeight = 0) {
  console.log("PAGE", name, path);
  await page.goto(BASE + path, { waitUntil: "networkidle" });
  await page.waitForTimeout(1200);
  if (prepare) await prepare();
  await page.waitForTimeout(600);
  await page.evaluate(() => window.scrollTo(0, 0)); // o cabeçalho é fixo: rolada, a página inteira sai com ele no meio
  await page.waitForTimeout(200);
  const opts = { path: `${OUT}/${name}.png`, fullPage };
  if (maxHeight) opts.clip = { x: 0, y: 0, width: 1400, height: maxHeight };
  await page.screenshot(opts);
}

await shot("dashboard", "/", null, true);
await shot("projeto", "/projects/p1", null, true);
await shot("email-dns", `/mail/${MAIL_DOMAIN}`, async () => {
  await page.getByRole("button", { name: /Checklist DNS|DNS checklist/i }).first().click();
  await page.waitForTimeout(500);
  await page.getByRole("button", { name: /^(verificar agora|verify now)$/i }).first().click();
  await page.waitForTimeout(1000);
}, true, 1460);
await shot("backups", "/settings/backups", null, true, 1460);

console.log("Endpoints sem simulação:", [...unknown].join(", ") || "nenhum");
await browser.close();
