/**
 * StalwartManager.start — config.toml entregue pelo daemon, não por bind mount.
 *
 * Defeito: o container era criado com `-v <dataDir>/mail/stalwart:/opt/stalwart-mail/etc:ro`.
 * Com o painel em container (produção), o daemon do HOST não conhece esse
 * caminho e monta um diretório vazio: o entrypoint da imagem não acha
 * config.toml, roda `--init` e o servidor sobe com configuração padrão (sem o
 * fallback-admin do painel). Reproduzido com Docker real (ver relato). Agora
 * o arquivo vai para dentro do container com `docker cp` antes do start, e um
 * container com a montagem antiga é recriado.
 *
 * Sem Docker: `run` e `copyFilesToContainer` são substituídos por dublês.
 */
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

// limite do log no padrão (10m x 3) seja qual for o PAAS_LOG_MAX_SIZE/PAAS_LOG_MAX_FILE de quem roda os testes
beforeEach(() => {
  vi.stubEnv("PAAS_LOG_MAX_SIZE", "");
  vi.stubEnv("PAAS_LOG_MAX_FILE", "");
});
afterEach(() => {
  vi.unstubAllEnvs();
});

type Result = { code: number; stdout: string; stderr: string };
const ok = (stdout = ""): Result => ({ code: 0, stdout, stderr: "" });
const fail = (stderr: string): Result => ({ code: 1, stdout: "", stderr });

const calls: string[][] = [];
let responder: (args: string[]) => Result;

vi.mock("../src/exec.js", () => ({
  run: vi.fn(async (_file: string, args: string[]) => {
    calls.push(args);
    return responder(args);
  }),
}));

const copies: { container: string; dest: string; files: { name: string; content?: string | Buffer; mode?: number }[] }[] = [];
let copyResult: Result = ok();
vi.mock("../src/container-files.js", async (importOriginal) => {
  const real = await importOriginal<typeof import("../src/container-files.js")>();
  return {
    ...real,
    copyFilesToContainer: vi.fn(async (container: string, dest: string, files: never[]) => {
      copies.push({ container, dest, files });
      calls.push(["<cp>", container, dest]);
      return copyResult;
    }),
  };
});

const { StalwartManager, STALWART_IMAGE } = await import("../src/server.js");

const LEGACY = JSON.stringify([
  { Type: "volume", Destination: "/opt/stalwart/data" },
  { Type: "bind", Source: "/data/mail/stalwart", Destination: "/opt/stalwart/etc" },
]);
const NEW = JSON.stringify([
  { Type: "volume", Destination: "/opt/stalwart" },
  { Type: "volume", Destination: "/opt/stalwart/data" },
]);

const isImageInspect = (a: string[]) => a[0] === "inspect" && a[2] === "{{.Config.Image}}";

function daemon(
  state: { running: boolean; mounts: string; image?: string } | null,
  extra: (a: string[]) => Result | undefined = () => undefined,
) {
  return (args: string[]): Result => {
    const r = extra(args);
    if (r) return r;
    if (args[0] === "network") return ok();
    // versão do container: a fixada, salvo se o teste disser outra
    if (isImageInspect(args)) return state ? ok(`${state.image ?? STALWART_IMAGE}\n`) : fail("Error: No such object: paas-stalwart");
    // redes do container: já nas duas, só com o alias do nome (sem mail.<domínio>)
    if (args[0] === "inspect" && (args[2] ?? "").includes("Networks")) {
      return state
        ? ok(JSON.stringify({ "paas-mail-admin": { Aliases: ["paas-stalwart"] }, "paas-mail": { Aliases: ["paas-stalwart"] }, "paas-mailweb": { Aliases: ["paas-stalwart"] } }))
        : fail("No such object");
    }
    if (args[0] === "inspect") return state ? ok(`${state.running}|${state.mounts}\n`) : fail("No such object");
    return ok();
  };
}

let dir: string;
const ports = { smtp: 25, submission: 587, submissions: 465, imap: 143, imaps: 993, http: 8080 };
const manager = (extra: Record<string, string> = {}) =>
  new StalwartManager({ configDir: path.join(dir, "stalwart"), hostname: "mail.exemplo.com", adminSecret: "s3gredo", ports, ...extra });

beforeEach(async () => {
  dir = await mkdtemp(path.join(tmpdir(), "paas-stalwart-manager-"));
  calls.length = 0;
  copies.length = 0;
  copyResult = ok();
});

afterEach(async () => {
  await rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
});

const ordem = () => calls.map((a) => a[0]);

describe("StalwartManager.start — criação", () => {
  it("cria sem bind mount do diretório do painel e entrega o config.toml antes do start", async () => {
    responder = daemon(null);
    await manager().start();

    // 3 redes conferidas; criado: entra na paas-mail, na paas-mailweb e lista as de projeto (nenhuma) antes do start
    expect(ordem()).toEqual(["network", "network", "network", "inspect", "create", "network", "network", "network", "<cp>", "start"]);
    const create = calls.find((a) => a[0] === "create")!;
    const volumes = create.flatMap((a, i) => (create[i - 1] === "-v" ? [a] : []));
    expect(volumes).toEqual(["paas_stalwart_data:/opt/stalwart/data"]);
    expect(create.join(" ")).not.toContain(dir);
    expect(create.join(" ")).not.toContain("/opt/stalwart/etc");
    // a imagem fixada (linha 0.15), por digest
    expect(create[create.length - 1]).toBe(STALWART_IMAGE);
    expect(STALWART_IMAGE).toMatch(/^stalwartlabs\/stalwart:v0\.15\.5@sha256:/);

    const cp = copies[0]!;
    expect(cp.container).toBe("paas-stalwart");
    expect(cp.dest).toBe("/opt/stalwart");
    expect(cp.files.map((f) => f.name)).toEqual(["etc/", "etc/config.toml"]);
    expect(cp.files[1]!.mode).toBe(0o600);
    expect(String(cp.files[1]!.content)).toContain('server.hostname = "mail.exemplo.com"');
    expect(String(cp.files[1]!.content)).toContain('secret = "s3gredo"');

    // espelho local mantido (retrocompatível com writeConfig)
    expect(await readFile(path.join(dir, "stalwart", "config.toml"), "utf8")).toContain("mail.exemplo.com");
  });

  /**
   * A administração do Stalwart (8080) ficava publicada em todas as interfaces;
   * como o Docker publica por cima do UFW, ela ficava na internet, protegida só
   * pela senha. O painel fala com ela pela paas-net; no host, só 127.0.0.1 (túnel
   * SSH para quem precisar da tela). As portas de e-mail continuam públicas.
   */
  it("administração (8080) só em 127.0.0.1; portas de e-mail públicas", async () => {
    responder = daemon(null);
    await manager().start();
    const create = calls.find((a) => a[0] === "create")!;
    const published = create.flatMap((a, i) => (create[i - 1] === "-p" ? [a] : []));
    expect(published).toContain("127.0.0.1:8080:8080");
    expect(published).not.toContain("8080:8080");
    expect(published).toEqual(expect.arrayContaining(["25:25", "587:587", "465:465", "143:143", "993:993"]));
  });

  it("aceita nome, rede e volume configuráveis", async () => {
    responder = daemon(null);
    await manager({ containerName: "x-stalwart", network: "x-net", dataVolume: "x_data" }).start();
    const create = calls.find((a) => a[0] === "create")!;
    expect(create).toEqual(expect.arrayContaining(["x-stalwart", "x-net", "x_data:/opt/stalwart/data"]));
    // limite do log do painel (json-file com rotação, padrão 10m x 3), antes da imagem
    expect(create.join(" ")).toContain("--log-driver json-file --log-opt max-size=10m --log-opt max-file=3 ");
    expect(copies[0]!.container).toBe("x-stalwart");
  });

  it("cria a rede ausente; falha ao criá-la é erro claro", async () => {
    responder = daemon(null, (a) => (a[0] === "network" && a[1] === "inspect" ? fail("no") : undefined));
    await manager().start();
    expect(calls[1]).toEqual(["network", "create", "--label", "paas.managed=true", "paas-mail-admin"]);
    expect(calls[3]).toEqual(["network", "create", "--label", "paas.managed=true", "paas-mail"]);
    // a do webmail é interna: só ele e o Stalwart
    expect(calls[5]).toEqual(["network", "create", "--internal", "--label", "paas.managed=true", "paas-mailweb"]);

    responder = daemon(null, (a) => (a[0] === "network" && a[1] === "inspect" ? fail("no") : a[0] === "network" ? fail("negado") : undefined));
    await expect(manager().start()).rejects.toThrow(/falha ao criar a rede paas-mail-admin: negado/);
  });

  it("propaga falhas de create, cp e start", async () => {
    responder = daemon(null, (a) => (a[0] === "create" ? fail("conflito") : undefined));
    await expect(manager().start()).rejects.toThrow(/falha ao criar paas-stalwart: conflito/);

    responder = daemon(null);
    copyResult = fail("sem espaço\n");
    await expect(manager().start()).rejects.toThrow(/falha ao gravar a configuração em paas-stalwart: sem espaço$/);

    copyResult = ok();
    responder = daemon(null, (a) => (a[0] === "start" ? fail("porta 25 ocupada") : undefined));
    await expect(manager().start()).rejects.toThrow(/falha ao iniciar paas-stalwart: porta 25 ocupada/);
  });
});

describe("StalwartManager.status — imagem do container que existe", () => {
  const LEGACY_IMAGE = "stalwartlabs/mail-server:v0.11.8";
  const statusDaemon = (inspect: Result, version: Record<string, Result> = {}) => (args: string[]): Result => {
    if (args[0] === "inspect") return inspect;
    if (args[0] === "exec") return version[args[2]!] ?? fail("not found");
    return ok();
  };

  it("versão anterior rodando (troca pendente): mostra a imagem antiga, não a configurada", async () => {
    responder = statusDaemon(ok(`true|${LEGACY_IMAGE}\n`), { "stalwart-mail": ok("stalwart-mail 0.11.8\n") });
    const s = await manager().status();
    expect(s).toMatchObject({ installed: true, running: true, version: "0.11.8", image: LEGACY_IMAGE });
    expect(s.image).not.toBe(STALWART_IMAGE);
  });

  it("versão nova parada: a imagem do container, com o aviso de parado", async () => {
    responder = statusDaemon(ok(`false|${STALWART_IMAGE}\n`));
    const s = await manager().status();
    expect(s).toMatchObject({ installed: true, running: false, version: null, image: STALWART_IMAGE });
    expect(s.message).toMatch(/parado/);
    expect(calls.some((a) => a[0] === "exec")).toBe(false);
  });

  it("sem container: a imagem que será criada; leitura sem imagem também cai nela", async () => {
    responder = statusDaemon(fail("Error: No such object: paas-stalwart"));
    await expect(manager().status()).resolves.toMatchObject({ installed: false, running: false, image: STALWART_IMAGE });
    responder = statusDaemon(ok("true|\n"), { stalwart: ok("stalwart 0.15.5\n") });
    await expect(manager().status()).resolves.toMatchObject({ installed: true, running: true, version: "0.15.5", image: STALWART_IMAGE });
  });
});

describe("StalwartManager.start — container existente", () => {
  it("parado com montagem nova: regrava a config e inicia", async () => {
    responder = daemon({ running: false, mounts: NEW });
    await manager().start();
    expect(ordem()).toEqual(["network", "network", "network", "inspect", "inspect", "<cp>", "inspect", "network", "start"]);
  });

  it("rodando com montagem nova: regrava a config e não recria", async () => {
    responder = daemon({ running: true, mounts: NEW });
    await manager().start();
    expect(ordem()).toEqual(["network", "network", "network", "inspect", "inspect", "<cp>", "inspect", "network"]);
  });

  it("start responde 'already in use': considera no ar", async () => {
    responder = daemon({ running: false, mounts: NEW }, (a) => (a[0] === "start" ? fail("container already in use") : undefined));
    await manager().start();
    expect(ordem()).toEqual(["network", "network", "network", "inspect", "inspect", "<cp>", "inspect", "network", "start"]);
  });

  it("start falha por outro motivo: remove (com o volume anônimo) e recria", async () => {
    let starts = 0;
    responder = daemon({ running: false, mounts: NEW }, (a) => (a[0] === "start" && starts++ === 0 ? fail("imagem antiga") : undefined));
    await manager().start();
    expect(ordem()).toEqual(["network", "network", "network", "inspect", "inspect", "<cp>", "inspect", "network", "start", "rm", "create", "network", "network", "network", "<cp>", "start"]);
    expect(calls.find((a) => a[0] === "rm")).toEqual(["rm", "-f", "-v", "paas-stalwart"]);
  });

  it.each([
    ["parado (produção: etc vazio no host)", false],
    ["rodando (desenvolvimento)", true],
  ])("montagem ANTIGA %s: remove e recria com a config entregue pelo daemon", async (_n, running) => {
    responder = daemon({ running, mounts: LEGACY });
    await manager().start();
    expect(ordem()).toEqual(["network", "network", "network", "inspect", "inspect", "rm", "create", "network", "network", "network", "<cp>", "start"]);
    expect(calls.find((a) => a[0] === "rm")).toEqual(["rm", "-f", "-v", "paas-stalwart"]);
  });
});

// ---------------------------------------------------------------------------
// Certificado de verdade e alias mail.<domínio> (validação real, 01/10/2026:
// o app do projeto recusava o autoassinado e o nome paas-stalwart).
// ---------------------------------------------------------------------------

const CERT = { host: "mail.exemplo.com", cert: "CERT-PEM", key: "CHAVE-PEM" };
const CERT2 = { host: "mail.outro.com", cert: "CERT2-PEM", key: "CHAVE2-PEM" };
const TODOS = ["paas-stalwart", "mail.exemplo.com", "mail.outro.com"];
const ALL_ALIASES = JSON.stringify({ "paas-mail-admin": { Aliases: TODOS }, "paas-mail": { Aliases: TODOS }, "paas-mailweb": { Aliases: TODOS } });
const isNetworksInspect = (a: string[]) => a[0] === "inspect" && (a[2] ?? "").includes("Networks");

const tlsManager = (extra: Record<string, unknown> = {}) =>
  new StalwartManager({
    configDir: path.join(dir, "stalwart"),
    hostname: "mail.exemplo.com",
    adminSecret: "s3gredo",
    ports,
    aliases: ["mail.exemplo.com", "mail.outro.com"],
    certificates: [CERT2, CERT],
    ...extra,
  });

describe("renderConfigToml — certificados", () => {
  it("sem certificado: nenhuma seção [certificate.*] (Stalwart gera o autoassinado)", async () => {
    const { renderConfigToml } = await import("../src/server.js");
    expect(renderConfigToml("mail.exemplo.com", "s")).not.toContain("[certificate.");
  });

  it("uma seção por certificado, lida de arquivo; o do hostname do servidor é o padrão", async () => {
    const { renderConfigToml } = await import("../src/server.js");
    const toml = renderConfigToml("mail.exemplo.com", "s", ["mail.outro.com", "mail.exemplo.com"]);
    expect(toml).toContain(
      [
        "[certificate.mail-exemplo-com]",
        'cert = "%{file:/opt/stalwart/etc/certs/mail-exemplo-com.crt}%"',
        'private-key = "%{file:/opt/stalwart/etc/certs/mail-exemplo-com.key}%"',
        "default = true",
      ].join("\n"),
    );
    expect(toml).toContain("[certificate.mail-outro-com]");
    expect(toml.match(/default = true/g)).toHaveLength(1);
  });

  // Achado 7 da revisão: mail.foo-bar.com e mail.foo.bar.com davam o mesmo
  // id (mail-foo-bar-com) — seção [certificate.*] repetida e arquivos sobrescritos.
  it("hosts que só diferem na posição de ponto e hífen ganham seções e arquivos diferentes", async () => {
    const { renderConfigToml } = await import("../src/server.js");
    const toml = renderConfigToml("mail.foo.bar.com", "s", ["mail.foo-bar.com", "mail.foo.bar.com"]);
    const sections = toml.match(/^\[certificate\.[^\]]+\]$/gm) ?? [];
    expect(sections).toHaveLength(2);
    expect(new Set(sections).size).toBe(2);
    expect(toml).toContain("[certificate.mail-foo--bar-com]");
    expect(toml).toContain("/opt/stalwart/etc/certs/mail-foo--bar-com.crt");
  });

  it("hostname do servidor sem certificado: o primeiro vira o padrão", async () => {
    const { renderConfigToml } = await import("../src/server.js");
    const toml = renderConfigToml("mail.localhost", "s", ["mail.outro.com"]);
    expect(toml).toMatch(/\[certificate\.mail-outro-com\][^[]*default = true/);
  });
});

describe("renderConfigToml — entregabilidade (chaves conferidas no Stalwart v0.15.5)", () => {
  it("acrescenta Message-ID e Date que faltem também na submissão (465/587), não só na porta 25", async () => {
    const { renderConfigToml } = await import("../src/server.js");
    const toml = renderConfigToml("mail.exemplo.com", "s");
    expect(toml).toMatch(/^session\.data\.add-headers\.message-id = true$/m);
    expect(toml).toMatch(/^session\.data\.add-headers\.date = true$/m);
  });

  it("sai só por IPv4 (o SPF só tem ip4 e não há PTR IPv6): rota própria do painel, a chave antiga sumiu", async () => {
    const { renderConfigToml } = await import("../src/server.js");
    const toml = renderConfigToml("mail.exemplo.com", "s");
    // v0.13+: a escolha do IP é da rota de entrega (queue.route.<id>.ip-lookup); a chave da v0.11 não existe mais
    expect(toml).not.toContain("queue.outbound.ip-strategy");
    expect(toml).toMatch(/^queue\.strategy\.route = \[\{if = "is_local_domain\('\*', rcpt_domain\)", then = "'paas-local'"\}, \{else = "'paas-mx'"\}\]$/m);
    expect(toml).toContain(['[queue.route.paas-mx]', 'type = "mx"', 'ip-lookup = "ipv4_only"', "limits.mx = 5", "limits.multihomed = 2"].join("\n"));
    expect(toml).toContain(['[queue.route.paas-local]', 'type = "local"'].join("\n"));
  });

  it("regras do filtro de spam fixadas na v2.0.5, sem buscar a última nem atualizar sozinho", async () => {
    const { renderConfigToml } = await import("../src/server.js");
    const toml = renderConfigToml("mail.exemplo.com", "s");
    expect(toml).toMatch(/^spam-filter\.resource = "https:\/\/github\.com\/stalwartlabs\/spam-filter\/releases\/download\/v2\.0\.5\/spam-filter\.toml"$/m);
    expect(toml).toMatch(/^spam-filter\.auto-update = false$/m);
    expect(toml).not.toContain("releases/latest");
  });

  it("sem seção [cache]: os caches seguem os padrões da versão (cache.* é chave de banco e no arquivo só gera avisos a cada partida)", async () => {
    const { renderConfigToml } = await import("../src/server.js");
    const toml = renderConfigToml("mail.exemplo.com", "s");
    expect(toml).not.toContain("[cache]");
    expect(toml).not.toMatch(/^[a-z0-9.-]+\.size = /m);
  });

  it("os dados ficam no volume montado na pasta nova da imagem (/opt/stalwart/data)", async () => {
    const { renderConfigToml } = await import("../src/server.js");
    const toml = renderConfigToml("mail.exemplo.com", "s");
    expect(toml).toContain('path = "/opt/stalwart/data"');
    expect(toml).not.toContain("/opt/stalwart-mail");
  });

  it("report.domain = domínio de e-mail cadastrado; sem ele, a chave não aparece (vale o padrão do Stalwart)", async () => {
    const { renderConfigToml } = await import("../src/server.js");
    const toml = renderConfigToml("mail.envio.exemplo.com.br", "s", [], { reportDomain: "envio.exemplo.com.br" });
    expect(toml).toMatch(/^report\.domain = "envio\.exemplo\.com\.br"$/m);
    expect(renderConfigToml("mail.localhost", "s")).not.toContain("report.domain");
  });

  it("as chaves soltas ficam antes da primeira seção [..] (senão o TOML as põe dentro dela)", async () => {
    const { renderConfigToml } = await import("../src/server.js");
    const toml = renderConfigToml("mail.exemplo.com", "s", [], { reportDomain: "exemplo.com" });
    const firstSection = toml.indexOf("\n[");
    for (const key of ["session.data.add-headers.message-id", "queue.strategy.route", "spam-filter.resource", "report.domain"]) {
      expect(toml.indexOf(key)).toBeGreaterThan(-1);
      expect(toml.indexOf(key)).toBeLessThan(firstSection);
    }
  });

  it("configFingerprint muda quando a configuração muda e não carrega o segredo", async () => {
    const { stalwartConfigFingerprint } = await import("../src/server.js");
    const base = stalwartConfigFingerprint({ hostname: "mail.a.com", certificateHosts: ["mail.a.com"], reportDomain: "a.com" });
    expect(base).toMatch(/^[0-9a-f]{64}$/);
    expect(stalwartConfigFingerprint({ hostname: "mail.a.com", certificateHosts: ["mail.a.com"], reportDomain: "a.com" })).toBe(base);
    expect(stalwartConfigFingerprint({ hostname: "mail.a.com", certificateHosts: ["mail.a.com"], reportDomain: "b.com" })).not.toBe(base);
    expect(stalwartConfigFingerprint({ hostname: "mail.a.com", certificateHosts: [] })).not.toBe(base);
  });

  it("o manager entrega ao container o config com o report.domain recebido", async () => {
    responder = daemon(null);
    await manager({ reportDomain: "exemplo.com" }).start();
    const toml = copies[0]!.files.find((f) => f.name === "etc/config.toml")!.content as string;
    expect(toml).toContain('report.domain = "exemplo.com"');
  });
});

describe("StalwartManager — certificados e alias", () => {
  it("cria com o alias paas-stalwart E os mail.<domínio>; entrega certificado e chave com modo 0600", async () => {
    responder = daemon(null);
    await tlsManager().start();
    const create = calls.find((a) => a[0] === "create")!;
    const aliases = create.flatMap((a, i) => (create[i - 1] === "--network-alias" ? [a] : []));
    expect(aliases).toEqual(["paas-stalwart", "mail.exemplo.com", "mail.outro.com"]);

    const files = copies[0]!.files;
    expect(files.map((f) => f.name)).toEqual([
      "etc/",
      "etc/config.toml",
      "etc/certs/",
      "etc/certs/mail-outro-com.crt",
      "etc/certs/mail-outro-com.key",
      "etc/certs/mail-exemplo-com.crt",
      "etc/certs/mail-exemplo-com.key",
    ]);
    expect(files.find((f) => f.name === "etc/certs/")!.mode).toBe(0o700);
    expect(files.find((f) => f.name === "etc/certs/mail-exemplo-com.key")).toMatchObject({ content: "CHAVE-PEM", mode: 0o600 });
    expect(files.find((f) => f.name === "etc/certs/mail-exemplo-com.crt")).toMatchObject({ content: "CERT-PEM", mode: 0o600 });
    expect(String(files[1]!.content)).toContain("[certificate.mail-exemplo-com]");
    // o espelho local nunca guarda chave privada
    expect(await readFile(path.join(dir, "stalwart", "config.toml"), "utf8")).not.toContain("CHAVE-PEM");
  });

  it("container existente sem o alias novo: reconecta à rede com todos os aliases", async () => {
    const networks = JSON.stringify({ "paas-mail-admin": { Aliases: ["paas-stalwart", "abc123"] }, "paas-mail": { Aliases: TODOS }, "paas-mailweb": { Aliases: TODOS } });
    responder = daemon({ running: true, mounts: NEW }, (a) => (isNetworksInspect(a) ? ok(networks) : undefined));
    await tlsManager().start();
    expect(calls).toContainEqual(["network", "disconnect", "paas-mail-admin", "paas-stalwart"]);
    expect(calls).toContainEqual([
      "network", "connect",
      "--alias", "paas-stalwart", "--alias", "mail.exemplo.com", "--alias", "mail.outro.com",
      "paas-mail-admin", "paas-stalwart",
    ]);
    // a rede de e-mail já estava certa
    expect(calls.some((a) => a[1] === "disconnect" && a[2] === "paas-mail")).toBe(false);
  });

  it("container existente já com os aliases: não mexe na rede", async () => {
    responder = daemon({ running: true, mounts: NEW }, (a) => (isNetworksInspect(a) ? ok(ALL_ALIASES) : undefined));
    await tlsManager().start();
    expect(calls.some((a) => a[0] === "network" && (a[1] === "connect" || a[1] === "disconnect"))).toBe(false);
  });

  it("container fora da rede: conecta sem desconectar; falha ao conectar é erro claro", async () => {
    responder = daemon({ running: true, mounts: NEW }, (a) => (isNetworksInspect(a) ? ok("{}") : undefined));
    await tlsManager().start();
    expect(calls.some((a) => a[1] === "disconnect")).toBe(false);
    expect(calls.filter((a) => a[1] === "connect").map((a) => a[a.length - 2])).toEqual(["paas-mail-admin", "paas-mail", "paas-mailweb"]);

    responder = daemon({ running: true, mounts: NEW }, (a) =>
      isNetworksInspect(a) ? ok("não é json") : a[1] === "connect" ? fail("negado") : undefined,
    );
    await expect(tlsManager().start()).rejects.toThrow(/falha ao conectar paas-stalwart à rede paas-mail-admin com os aliases: negado/);
  });

  it("applyTls com troca de certificado: entrega os arquivos e recarrega pela API, sem reiniciar", async () => {
    responder = daemon({ running: true, mounts: NEW }, (a) => (isNetworksInspect(a) ? ok(ALL_ALIASES) : undefined));
    const fetchMock = vi.fn(async () => new Response('{"data":{}}', { status: 200 }));
    vi.stubGlobal("fetch", fetchMock);
    try {
      const result = await tlsManager({ apiBaseUrl: "http://paas-stalwart:8080" }).applyTls({ restart: false });
      expect(result).toBe("reloaded");
      expect(copies).toHaveLength(1);
      expect(calls.some((a) => a[0] === "restart")).toBe(false);
      const [url, init] = fetchMock.mock.calls[0] as unknown as [string, RequestInit];
      expect(url).toBe("http://paas-stalwart:8080/api/reload/certificate");
      expect((init.headers as Record<string, string>).Authorization).toBe(
        `Basic ${Buffer.from("admin:s3gredo").toString("base64")}`,
      );
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("applyTls: API de recarga falha → reinicia o container (o certificado novo precisa valer)", async () => {
    responder = daemon({ running: true, mounts: NEW });
    try {
      vi.stubGlobal("fetch", vi.fn(async () => {
        throw new Error("ECONNREFUSED");
      }));
      expect(await manager().applyTls({ restart: false })).toBe("restarted");
      vi.stubGlobal("fetch", vi.fn(async () => new Response("", { status: 401 })));
      expect(await manager().applyTls({ restart: false })).toBe("restarted");
    } finally {
      vi.unstubAllGlobals();
    }
    expect(calls.filter((a) => a[0] === "restart")).toEqual([["restart", "paas-stalwart"], ["restart", "paas-stalwart"]]);
  });

  it("applyTls com seção nova (primeiro certificado, hostname mudou): reinicia — o reload do Stalwart não relê o config.toml", async () => {
    responder = daemon({ running: true, mounts: NEW });
    expect(await manager().applyTls({ restart: true })).toBe("restarted");
    // confere as redes (inspect) e lista as de projeto (network ls) antes de reiniciar
    expect(ordem()).toEqual(["inspect", "<cp>", "inspect", "network", "restart"]);

    responder = daemon({ running: true, mounts: NEW }, (a) => (a[0] === "restart" ? fail("sem container") : undefined));
    await expect(manager().applyTls({ restart: true })).rejects.toThrow(/falha ao reiniciar paas-stalwart: sem container/);
  });

  it("connectContainer: liga o painel à rede do Stalwart (idempotente)", async () => {
    responder = daemon(null, (a) => (a[0] === "inspect" ? ok(JSON.stringify({ "paas-mail-admin": {} })) : undefined));
    await manager().connectContainer("tws-panel");
    expect(calls.some((a) => a[1] === "connect")).toBe(false);

    responder = daemon(null, (a) => (a[0] === "inspect" ? ok("{}") : undefined));
    await manager().connectContainer("tws-panel");
    expect(calls).toContainEqual(["network", "connect", "paas-mail-admin", "tws-panel"]);

    responder = daemon(null, (a) => (a[0] === "inspect" ? fail("x") : a[1] === "connect" ? fail("negado") : undefined));
    await expect(manager().connectContainer("tws-panel")).rejects.toThrow(/falha ao conectar tws-panel à rede paas-mail-admin: negado/);
  });
});

/**
 * A4: os projetos hospedados ficam só na paas-net. O Stalwart (e a administração
 * dele) fica em redes à parte: paas-mail-admin (só ele e o painel) e paas-mail
 * (SMTP/IMAP para o webmail e os projetos com e-mail habilitado).
 */
describe("StalwartManager — redes separadas da paas-net (A4)", () => {
  it("nasce na rede da administração e na de e-mail, nunca na paas-net", async () => {
    responder = daemon(null);
    await tlsManager().start();
    const create = calls.find((a) => a[0] === "create")!;
    expect(create[create.indexOf("--network") + 1]).toBe("paas-mail-admin");
    expect(calls).toContainEqual([
      "network", "connect",
      "--alias", "paas-stalwart", "--alias", "mail.exemplo.com", "--alias", "mail.outro.com",
      "paas-mail", "paas-stalwart",
    ]);
    expect(JSON.stringify(calls)).not.toContain('"paas-net"');
  });

  it("instalação antiga (só na paas-net): entra nas duas redes novas, mas só sai da paas-net quando mandarem", async () => {
    const antigo = JSON.stringify({ "paas-net": { Aliases: TODOS } });
    responder = daemon({ running: true, mounts: NEW }, (a) => (isNetworksInspect(a) ? ok(antigo) : undefined));
    const m = tlsManager();
    await m.start();
    const entrou = calls.filter((a) => a[1] === "connect").map((a) => a[a.length - 2]);
    expect(entrou).toEqual(["paas-mail-admin", "paas-mail", "paas-mailweb"]);
    expect(calls.some((a) => a[1] === "disconnect")).toBe(false);

    calls.length = 0;
    await m.leaveProjectNetwork();
    expect(calls).toContainEqual(["network", "disconnect", "paas-net", "paas-stalwart"]);
  });

  it("leaveProjectNetwork: já fora da paas-net não faz nada; 'not connected' é tolerado; outra falha é erro", async () => {
    responder = daemon({ running: true, mounts: NEW }, (a) => (isNetworksInspect(a) ? ok(ALL_ALIASES) : undefined));
    await manager().leaveProjectNetwork();
    expect(calls.some((a) => a[1] === "disconnect")).toBe(false);

    const comNet = JSON.stringify({ "paas-net": {}, "paas-mail": {} });
    responder = daemon({ running: true, mounts: NEW }, (a) =>
      isNetworksInspect(a) ? ok(comNet) : a[1] === "disconnect" ? fail("container is not connected to network paas-net") : undefined,
    );
    await expect(manager().leaveProjectNetwork()).resolves.toBeUndefined();

    responder = daemon({ running: true, mounts: NEW }, (a) =>
      isNetworksInspect(a) ? ok(comNet) : a[1] === "disconnect" ? fail("busy") : undefined,
    );
    await expect(manager().leaveProjectNetwork()).rejects.toThrow(/falha ao tirar paas-stalwart da rede paas-net: busy/);

    responder = daemon({ running: true, mounts: NEW }, (a) => (isNetworksInspect(a) ? ok("ilegível") : undefined));
    await expect(manager().leaveProjectNetwork()).resolves.toBeUndefined();
  });

  it("joinMailNetworks: container que não existe → não faz nada; existente → cria as redes e liga às duas", async () => {
    responder = daemon(null);
    await manager().joinMailNetworks();
    expect(ordem()).toEqual(["inspect"]);

    calls.length = 0;
    const antigo = JSON.stringify({ "paas-net": { Aliases: ["paas-stalwart"] } });
    responder = daemon({ running: true, mounts: NEW }, (a) => (isNetworksInspect(a) ? ok(antigo) : undefined));
    await manager().joinMailNetworks();
    expect(calls.filter((a) => a[1] === "connect").map((a) => a[a.length - 2])).toEqual(["paas-mail-admin", "paas-mail", "paas-mailweb"]);
    expect(calls.some((a) => a[1] === "disconnect")).toBe(false);
  });
});

/**
 * Rede de e-mail por projeto: cada projeto com e-mail tem a sua (`paas-mail-<slug>`, achada pela label do painel), e o
 * Stalwart entra em todas com os mesmos aliases — o SMTP_HOST dos projetos não muda.
 */
describe("StalwartManager — redes de e-mail dos projetos", () => {
  const projetos = (lista: string, extra: (a: string[]) => Result | undefined = () => undefined) => (a: string[]) =>
    extra(a) ?? (a[0] === "network" && a[1] === "ls" ? ok(lista) : undefined);

  it("projectNetworks: só as com a label do painel E o nome no formato (nunca a paas-mail-admin nem rede de compose)", async () => {
    responder = daemon(null, projetos("paas-mail-projeto-a\npaas-mail-admin\npaas-mail-x_default\npaas-mail-projeto-b\npaas-mail-projeto-a\n\n"));
    await expect(manager().projectNetworks()).resolves.toEqual(["paas-mail-projeto-a", "paas-mail-projeto-b"]);
    expect(calls).toContainEqual(["network", "ls", "--filter", "label=paas.mail.project", "--format", "{{.Name}}"]);

    responder = daemon(null, projetos("", (a) => (a[1] === "ls" ? fail("daemon fora") : undefined)));
    await expect(manager().projectNetworks()).rejects.toThrow(/falha ao listar as redes de e-mail dos projetos: daemon fora/);
  });

  it("criado novo: entra em todas as redes de projeto com os aliases antes do start", async () => {
    responder = daemon(null, projetos("paas-mail-projeto-a\npaas-mail-projeto-b\n"));
    await tlsManager().start();
    const connects = calls.filter((a) => a[1] === "connect");
    expect(connects.map((a) => a.at(-2))).toEqual(["paas-mail", "paas-mailweb", "paas-mail-projeto-a", "paas-mail-projeto-b"]);
    expect(connects[2]).toEqual(["network", "connect", "--alias", "paas-stalwart", "--alias", "mail.exemplo.com", "--alias", "mail.outro.com", "paas-mail-projeto-a", "paas-stalwart"]);
    expect(ordem().at(-1)).toBe("start");
  });

  it("joinMailNetworks: liga às de projeto que faltam, reconecta a que está sem alias e devolve os erros sem parar as outras", async () => {
    const atual = JSON.stringify({
      "paas-mail-admin": { Aliases: TODOS },
      "paas-mail": { Aliases: TODOS },
      "paas-mailweb": { Aliases: TODOS },
      "paas-mail-projeto-a": { Aliases: TODOS },
      "paas-mail-projeto-b": { Aliases: ["paas-stalwart"] },
    });
    responder = daemon({ running: true, mounts: NEW }, (a) =>
      isNetworksInspect(a)
        ? ok(atual)
        : a[1] === "ls"
          ? ok("paas-mail-projeto-a\npaas-mail-projeto-b\npaas-mail-projeto-c\npaas-mail-projeto-d\n")
          : a[1] === "connect" && a.at(-2) === "paas-mail-projeto-c"
            ? fail("rede sumiu")
            : undefined,
    );
    const errors = await tlsManager().joinMailNetworks();
    expect(errors).toEqual([expect.stringContaining("paas-mail-projeto-c com os aliases: rede sumiu")]);
    expect(calls).toContainEqual(["network", "disconnect", "paas-mail-projeto-b", "paas-stalwart"]);
    expect(calls.filter((a) => a[1] === "connect").map((a) => a.at(-2))).toEqual(["paas-mail-projeto-b", "paas-mail-projeto-c", "paas-mail-projeto-d"]);
    // a que já estava certa não foi tocada
    expect(calls.some((a) => a.includes("paas-mail-projeto-a") && (a[1] === "connect" || a[1] === "disconnect"))).toBe(false);
  });

  it("joinMailNetworks: falha ao listar as redes de projeto vira erro devolvido (as do Stalwart seguem)", async () => {
    responder = daemon({ running: true, mounts: NEW }, (a) => (isNetworksInspect(a) ? ok(ALL_ALIASES) : a[1] === "ls" ? fail("daemon ocupado") : undefined));
    await expect(tlsManager().joinMailNetworks()).resolves.toEqual([expect.stringContaining("daemon ocupado")]);
  });

  it("mudanças de rede do Stalwart não se cruzam: o deploy espera a manutenção religar os aliases (e vice-versa)", async () => {
    let solta!: () => void;
    const presa = new Promise<void>((r) => (solta = r));
    responder = ((a: string[]) =>
      isNetworksInspect(a)
        ? ok(JSON.stringify({ "paas-mail-admin": { Aliases: TODOS }, "paas-mail": { Aliases: TODOS }, "paas-mailweb": { Aliases: TODOS } }))
        : a[1] === "ls"
          ? ok("paas-mail-projeto-a\n")
          : a[1] === "connect" && a.at(-2) === "paas-mail-projeto-a"
            ? presa.then(() => ok())
            : daemon({ running: true, mounts: NEW })(a)) as unknown as typeof responder;
    const manutencao = tlsManager().joinMailNetworks();
    await vi.waitFor(() => expect(calls.some((a) => a[1] === "connect" && a.at(-2) === "paas-mail-projeto-a")).toBe(true));
    const antes = calls.length;
    const deploy = tlsManager().connectProjectNetwork("paas-mail-projeto-b");
    await new Promise((r) => setTimeout(r, 20));
    // nada do deploy enquanto a manutenção mexe nas redes
    expect(calls.length).toBe(antes);
    solta();
    await expect(manutencao).resolves.toEqual([]);
    await deploy;
    expect(calls.filter((a) => a[1] === "connect").map((a) => a.at(-2))).toEqual(["paas-mail-projeto-a", "paas-mail-projeto-b"]);
  });

  it("connectProjectNetwork: nome fora do formato é recusado; sem container, nada; com container, liga com os aliases (idempotente)", async () => {
    responder = daemon(null);
    await expect(manager().connectProjectNetwork("paas-mail-admin")).rejects.toThrow(/rede de e-mail de projeto inválida/);
    await expect(manager().connectProjectNetwork("paas-net")).rejects.toThrow(/inválida/);
    await manager().connectProjectNetwork("paas-mail-projeto-a");
    expect(calls.some((a) => a[1] === "connect")).toBe(false);

    calls.length = 0;
    responder = daemon({ running: true, mounts: NEW }, (a) => (isNetworksInspect(a) ? ok(ALL_ALIASES) : undefined));
    await tlsManager().connectProjectNetwork("paas-mail-projeto-a");
    expect(calls).toContainEqual(["network", "connect", "--alias", "paas-stalwart", "--alias", "mail.exemplo.com", "--alias", "mail.outro.com", "paas-mail-projeto-a", "paas-stalwart"]);

    calls.length = 0;
    responder = daemon({ running: true, mounts: NEW }, (a) =>
      isNetworksInspect(a) ? ok(JSON.stringify({ "paas-mail-projeto-a": { Aliases: TODOS } })) : undefined,
    );
    await tlsManager().connectProjectNetwork("paas-mail-projeto-a");
    expect(calls.some((a) => a[1] === "connect" || a[1] === "disconnect")).toBe(false);
  });
});

/**
 * Administração HTTP só para a rede do painel: os projetos (redes paas-mail-<slug>) e o webmail (paas-mailweb)
 * alcançam o Stalwart em todas as portas, inclusive a 8080. A restrição vai no config.toml (http.allowed-endpoint)
 * e entra na impressão digital, para a sincronização reiniciar o servidor uma vez em instalações existentes.
 */
describe("StalwartManager — administração só para a rede do painel", () => {
  const access = { cidrs: ["10.99.0.0/16"], ips: ["172.18.0.1"] };

  it("o config.toml leva a restrição (403 para o resto) logo depois do ouvinte HTTP; sem ela, nada muda", async () => {
    const { renderConfigToml } = await import("../src/server.js");
    const toml = renderConfigToml("mail.exemplo.com", "s", [], { adminAccess: access });
    expect(toml).toContain("[http]");
    expect(toml).toContain(
      `allowed-endpoint = [{if = "remote_ip == '172.18.0.1' || starts_with(remote_ip, '10.99.')", then = 200}, {else = 403}]`,
    );
    expect(toml.indexOf("[http]")).toBeGreaterThan(toml.indexOf("[server.listener.http]"));
    // o ouvinte continua em todas as interfaces: SMTP/IMAP dos projetos não mudam
    expect(toml).toContain('bind = ["[::]:8080"]');
    expect(renderConfigToml("mail.exemplo.com", "s")).not.toContain("allowed-endpoint");
  });

  it("impressão digital: muda com a restrição e não depende da ordem", async () => {
    const { stalwartConfigFingerprint } = await import("../src/server.js");
    const open = stalwartConfigFingerprint({ hostname: "mail.a.com", certificateHosts: [] });
    const closed = stalwartConfigFingerprint({ hostname: "mail.a.com", certificateHosts: [], adminAccess: access });
    expect(closed).not.toBe(open);
    expect(stalwartConfigFingerprint({ hostname: "mail.a.com", certificateHosts: [], adminAccess: null })).toBe(open);
    expect(
      stalwartConfigFingerprint({ hostname: "mail.a.com", certificateHosts: [], adminAccess: { cidrs: ["10.99.0.0/16"], ips: ["172.18.0.1", "172.18.0.1"] } }),
    ).toBe(closed);
  });

  it("o manager entrega ao container o config com a restrição recebida", async () => {
    responder = daemon(null);
    await manager({ adminAccess: access } as unknown as Record<string, string>).start();
    const toml = copies[0]!.files.find((f) => f.name === "etc/config.toml")!.content as string;
    expect(toml).toContain("starts_with(remote_ip, '10.99.')");
  });

  const facts = (over: Partial<Record<"stalwart" | "panel" | "admin" | "mail", Result>> = {}) =>
    (args: string[]): Result => {
      if (args[0] === "inspect" && args[3] === "paas-stalwart")
        return over.stalwart ?? ok(JSON.stringify({ "paas-mail-admin": {}, "paas-mail": {}, "paas-mailweb": {}, "paas-mail-loja": {} }));
      if (args[0] === "inspect" && args[3] === "tws-panel") return over.panel ?? ok(JSON.stringify({ "paas-net": {}, "paas-mail-admin": {} }));
      if (args[0] === "network" && args[1] === "inspect" && args[4] === "paas-mail-admin")
        return over.admin ?? ok('[{"Subnet":"10.99.0.0/16","Gateway":"10.99.0.1"}]');
      if (args[0] === "network" && args[1] === "inspect" && args[4] === "paas-mail")
        return over.mail ?? ok('[{"Subnet":"172.18.0.0/16","Gateway":"172.18.0.1"}]');
      return ok();
    };

  it("resolveAdminAccess: lê a sub-rede da paas-mail-admin e os gateways no Docker", async () => {
    responder = facts();
    expect(await manager().resolveAdminAccess("tws-panel")).toEqual({
      access: { cidrs: ["10.99.0.0/16"], ips: ["10.99.0.1", "172.18.0.1"] },
    });
  });

  it("resolveAdminAccess: o Stalwart ainda na paas-net (migração A4 incompleta) → não restringe", async () => {
    responder = facts({ stalwart: ok(JSON.stringify({ "paas-mail-admin": {}, "paas-net": {} })) });
    const decision = await manager().resolveAdminAccess("tws-panel");
    expect("unsafe" in decision && decision.unsafe).toMatch(/paas-net/);
  });

  it("resolveAdminAccess: leitura que falha é passageira (quem chama mantém o que sabia)", async () => {
    for (const over of [
      { stalwart: fail("No such object") },
      { stalwart: ok("null") },
      { stalwart: ok("não é json") },
      { panel: fail("No such object") },
      { admin: fail("boom") },
      { mail: ok("{}") },
    ]) {
      responder = facts(over);
      expect(await manager().resolveAdminAccess("tws-panel")).toHaveProperty("transient");
    }
  });
});

describe("StalwartManager.waitReady — 403 também é servidor de pé", () => {
  it("a regra de rede da administração (403) não faz esperar o prazo inteiro", async () => {
    const fetchMock = vi.fn(async () => new Response("", { status: 403 }));
    vi.stubGlobal("fetch", fetchMock);
    try {
      await manager().waitReady(5_000);
      expect(fetchMock).toHaveBeenCalledTimes(1);
    } finally {
      vi.unstubAllGlobals();
    }
  });
});

/**
 * Teto de memória (CVE-2025-61600 e parecidas: "memória sem limite"). Container novo nasce com ele; o que já existe
 * ganha por `docker update`, sem reiniciar e sem recriar (os dados ficam onde estão).
 */
describe("StalwartManager — teto de memória", () => {
  const GiB = 1024 * 1024 * 1024;
  const limited = (opts: { memoryLimitMb?: number | null }) =>
    new StalwartManager({ configDir: path.join(dir, "stalwart"), hostname: "mail.exemplo.com", adminSecret: "s3gredo", ports, ...opts });

  it("container novo nasce com 1 GiB de memória e de swap por padrão, antes da imagem", async () => {
    responder = daemon(null);
    await manager().start();
    const create = calls.find((a) => a[0] === "create")!;
    expect(create.join(" ")).toContain("--memory 1024m --memory-swap 1024m");
    expect(create.indexOf("--memory")).toBeLessThan(create.length - 1);
    expect(create.at(-1)).toMatch(/^stalwartlabs\//);
  });

  it("teto configurado entra no create; sem teto (null), nenhum --memory", async () => {
    responder = daemon(null);
    await limited({ memoryLimitMb: 768 }).start();
    expect(calls.find((a) => a[0] === "create")!.join(" ")).toContain("--memory 768m --memory-swap 768m");

    calls.length = 0;
    await limited({ memoryLimitMb: null }).start();
    expect(calls.find((a) => a[0] === "create")!).not.toContain("--memory");
  });

  /** inspect devolve `antes` até o update e `depois` a partir dele (o que o Docker gravou). */
  const updating = (antes: string, depois: string) => {
    let updated = false;
    return (a: string[]): Result => {
      if (a[0] === "update") {
        updated = true;
        return ok();
      }
      return a[0] === "inspect" ? ok(updated ? depois : antes) : ok();
    };
  };

  it("container existente sem teto (instalação antiga): docker update com o teto, sem reiniciar nem recriar", async () => {
    responder = updating("0|0\n", `${GiB}|${GiB}\n`);
    expect(await manager().ensureMemoryLimit()).toBe("applied");
    expect(calls).toEqual([
      ["inspect", "-f", "{{.HostConfig.Memory}}|{{.HostConfig.MemorySwap}}", "paas-stalwart"],
      ["update", "--memory", "1024m", "--memory-swap", "1024m", "paas-stalwart"],
      ["inspect", "-f", "{{.HostConfig.Memory}}|{{.HostConfig.MemorySwap}}", "paas-stalwart"],
    ]);
    expect(calls.map((c) => c[0])).not.toContain("restart");
    expect(calls.map((c) => c[0])).not.toContain("rm");
  });

  it("já com o teto pedido: só lê (idempotente)", async () => {
    responder = (a) => (a[0] === "inspect" ? ok(`${GiB}|${GiB}`) : ok());
    expect(await manager().ensureMemoryLimit()).toBe("unchanged");
    expect(ordem()).toEqual(["inspect"]);
  });

  it("kernel sem controle de swap: depois do update o Docker grava swap -1; a próxima leitura já conta como aplicado", async () => {
    responder = updating("0|0", `${GiB}|-1`);
    expect(await manager().ensureMemoryLimit()).toBe("applied");
    calls.length = 0;
    responder = (a) => (a[0] === "inspect" ? ok(`${GiB}|-1`) : ok());
    expect(await manager().ensureMemoryLimit()).toBe("unchanged");
    expect(ordem()).toEqual(["inspect"]);
  });

  it("kernel sem controle de memória: o Docker aceita o update mas grava memória 0 → unsupported, nunca 'aplicado'", async () => {
    responder = updating("0|0", "0|-1");
    expect(await manager().ensureMemoryLimit()).toBe("unsupported");
    expect(ordem()).toEqual(["inspect", "update", "inspect"]);
  });

  it("releitura depois do update que falha ou vem estranha: o update deu certo, conta como aplicado", async () => {
    let n = 0;
    responder = (a) => (a[0] === "inspect" ? (n++ === 0 ? ok("0|0") : fail("timeout")) : ok());
    expect(await manager().ensureMemoryLimit()).toBe("applied");
    n = 0;
    responder = (a) => (a[0] === "inspect" ? (n++ === 0 ? ok("0|0") : ok("<no value>")) : ok());
    expect(await manager().ensureMemoryLimit()).toBe("applied");
  });

  it("teto trocado no .env: aplica o novo", async () => {
    responder = updating(`${GiB}|${GiB}`, `${2 * GiB}|${2 * GiB}`);
    expect(await limited({ memoryLimitMb: 2048 }).ensureMemoryLimit()).toBe("applied");
    expect(calls[1]).toEqual(["update", "--memory", "2048m", "--memory-swap", "2048m", "paas-stalwart"]);
  });

  it("pedido sem teto: container sem limite fica como está; com limite, não tenta tirar (kept)", async () => {
    responder = (a) => (a[0] === "inspect" ? ok("0|0") : ok());
    expect(await limited({ memoryLimitMb: null }).ensureMemoryLimit()).toBe("unchanged");
    responder = (a) => (a[0] === "inspect" ? ok(`${GiB}|${GiB}`) : ok());
    expect(await limited({ memoryLimitMb: null }).ensureMemoryLimit()).toBe("kept");
    expect(ordem()).toEqual(["inspect", "inspect"]);
  });

  it("container que não existe: missing, sem update", async () => {
    responder = () => fail("Error: No such object: paas-stalwart");
    expect(await manager().ensureMemoryLimit()).toBe("missing");
    expect(ordem()).toEqual(["inspect"]);
  });

  it("falha de leitura, resposta estranha e falha do update viram erro claro", async () => {
    responder = () => fail("Cannot connect to the Docker daemon");
    await expect(manager().ensureMemoryLimit()).rejects.toThrow(/falha ao ler o limite de memória de paas-stalwart: Cannot connect/);

    responder = () => ok("<no value>");
    await expect(manager().ensureMemoryLimit()).rejects.toThrow(/resposta inesperada ao ler o limite de memória/);

    responder = (a) => (a[0] === "inspect" ? ok("0|0") : fail("Minimum memory limit allowed is 6MB\n"));
    await expect(manager().ensureMemoryLimit()).rejects.toThrow(/falha ao aplicar o limite de memória em paas-stalwart: Minimum memory limit allowed is 6MB$/);
  });
});
