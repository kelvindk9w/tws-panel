/**
 * Webmail (Roundcube em container) — pedido do dono do produto (04/10/2026):
 * as pessoas leem, respondem e enviam e-mail das caixas pelo navegador, sem
 * configurar Outlook/Gmail. Aqui: a configuração gerada, o leitor das
 * tentativas de senha errada no log e o ciclo de vida do container.
 *
 * Sem Docker: `run` e `copyFilesToContainer` são dublês.
 */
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

const {
  ROUNDCUBE_IDENTITY_PLUGIN,
  ROUNDCUBE_IMAGE,
  WEBMAIL_IDENTITIES_PATH,
  WEBMAIL_PHP_INI,
  WEBMAIL_PHP_INI_FILE,
  WEBMAIL_PHP_INI_REVISION,
  WebmailManager,
  WebmailRecreateError,
  generateDesKey,
  isPublicIp,
  parseFailedLogins,
  phpString,
  renderRoundcubeConfig,
  renderWebmailIdentities,
  webmailPhpIniRevision,
} = await import("../src/webmail.js");

const BASE = {
  imapHost: "mail.exemplo.com",
  verifyTls: true,
  desKey: "k".repeat(32),
  trustedHosts: ["mail.exemplo.com", "mail.outro.com.br"],
};

let imageInUse = "";
let stateStatus = "exited";
/** LogConfig do container existente (padrão: já com o limite do painel, 10m x 3). */
const LOG_LIMITED = JSON.stringify({ Type: "json-file", Config: { "max-size": "10m", "max-file": "3" } });
let logConfigInUse = LOG_LIMITED;
/** Rótulo paas.webmail.php-ini do container existente (padrão: a revisão de hoje). */
let phpIniInUse = "";
beforeEach(() => {
  stateStatus = "exited";
  phpIniInUse = WEBMAIL_PHP_INI_REVISION;
  logConfigInUse = LOG_LIMITED;
  imageInUse = ROUNDCUBE_IMAGE;
  calls.length = 0;
  copies.length = 0;
  copyResult = ok();
  responder = () => ok();
});

describe("imagem", () => {
  it("versão fixa por tag e digest (nada de latest)", () => {
    expect(ROUNDCUBE_IMAGE).toMatch(/^roundcube\/roundcubemail:1\.7\.6-apache-nonroot@sha256:[0-9a-f]{64}$/);
  });
});

describe("WEBMAIL_PHP_INI (ajustes do PHP do webmail)", () => {
  it("desliga session.upload_progress numa linha ativa (não comentada), e não religa em lugar nenhum", () => {
    const active = WEBMAIL_PHP_INI.split("\n").filter((l) => l.trim() !== "" && !l.trim().startsWith(";"));
    expect(active).toEqual(["session.upload_progress.enabled = 0"]);
  });

  it("revisão: 16 hexadecimais, a mesma para o mesmo texto e outra quando o texto muda", () => {
    expect(WEBMAIL_PHP_INI_REVISION).toMatch(/^[0-9a-f]{16}$/);
    expect(webmailPhpIniRevision(WEBMAIL_PHP_INI)).toBe(WEBMAIL_PHP_INI_REVISION);
    expect(webmailPhpIniRevision(`${WEBMAIL_PHP_INI}; outro\n`)).not.toBe(WEBMAIL_PHP_INI_REVISION);
  });

  it("nome do arquivo vem depois dos .ini que a imagem traz na pasta (ordem alfabética): o ajuste do painel vence", () => {
    // os .ini da imagem 1.7.6 nessa pasta; na variante nonroot o entrypoint roda como 33:33 e não escreve nela
    const names = ["roundcube-defaults.ini", "docker-php-ext-intl.ini", "docker-php-ext-sodium.ini", WEBMAIL_PHP_INI_FILE].sort();
    expect(names.at(-1)).toBe(WEBMAIL_PHP_INI_FILE);
  });
});

describe("phpString", () => {
  it("aspas simples com \\ e ' escapados", () => {
    expect(phpString("a'b\\c")).toBe("'a\\'b\\\\c'");
    expect(phpString("simples")).toBe("'simples'");
  });
});

describe("generateDesKey", () => {
  it("32 caracteres (AES-256), diferentes a cada chamada, sem aspas nem barra", () => {
    const a = generateDesKey();
    const b = generateDesKey();
    expect(a).toHaveLength(32);
    expect(a).not.toBe(b);
    expect(a).toMatch(/^[A-Za-z0-9_-]{32}$/);
  });
});

describe("renderRoundcubeConfig", () => {
  const php = renderRoundcubeConfig(BASE);

  it("fala só com o servidor de e-mail do painel, por TLS implícito (993 e 465)", () => {
    expect(php.startsWith("<?php\n")).toBe(true);
    expect(php).toContain("$config['imap_host'] = 'ssl://mail.exemplo.com:993';");
    expect(php).toContain("$config['smtp_host'] = 'ssl://mail.exemplo.com:465';");
    // mesmo login do IMAP no SMTP
    expect(php).toContain("$config['smtp_user'] = '%u';");
    expect(php).toContain("$config['smtp_pass'] = '%p';");
  });

  it("confere o certificado pelo nome quando ele já foi instalado", () => {
    expect(php).toContain("'verify_peer' => true");
    expect(php).toContain("'verify_peer_name' => true");
    expect(php).toContain("'peer_name' => 'mail.exemplo.com'");
    expect(php).not.toContain("allow_self_signed");
  });

  it("sem certificado ainda: cifra a conexão interna sem conferir o nome", () => {
    const self = renderRoundcubeConfig({ ...BASE, verifyTls: false });
    expect(self).toContain("'verify_peer' => false");
    expect(self).toContain("'verify_peer_name' => false");
    expect(self).toContain("'allow_self_signed' => true");
  });

  it("sem instalador, sem cadastro, plugins mínimos, português", () => {
    expect(php).toContain("$config['enable_installer'] = false;");
    // paas_identity: o plugin do painel que dá o nome de exibição à caixa (ver abaixo)
    expect(php).toContain("$config['plugins'] = ['archive', 'zipdownload', 'paas_identity'];");
    expect(php).toContain("$config['language'] = 'pt_BR';");
    expect(php).toContain("$config['enable_spellcheck'] = false;");
    // uma identidade, sem trocar o endereço: ninguém envia "como" outra caixa
    expect(php).toContain("$config['identities_level'] = 3;");
    expect(php).toContain("$config['login_username_filter'] = 'email';");
    // não diz a versão na tela de login
    expect(php).toContain("$config['display_product_info'] = 0;");
  });

  it("sessão curta, cookie seguro e limites de tentativa", () => {
    expect(php).toContain("$config['session_lifetime'] = 10;");
    expect(php).toContain("$config['session_samesite'] = 'Strict';");
    expect(php).toContain("$config['use_https'] = true;");
    expect(php).toContain("$config['x_frame_options'] = 'deny';");
    expect(php).toContain("$config['login_rate_limit'] = 3;");
  });

  it("aceita só os nomes do webmail no Host e confia no IP do proxy interno", () => {
    expect(php).toContain("$config['trusted_host_patterns'] = ['mail.exemplo.com', 'mail.outro.com.br'];");
    expect(php).toContain("$config['proxy_whitelist'] = ['10.0.0.0/8', '172.16.0.0/12', '192.168.0.0/16'];");
  });

  it("chave de cifra AES-256 da sessão", () => {
    expect(php).toContain(`$config['des_key'] = '${"k".repeat(32)}';`);
    expect(php).toContain("$config['cipher_method'] = 'AES-256-CBC';");
  });

  it("recusa nome de host fora do formato (vira texto de configuração)", () => {
    expect(() => renderRoundcubeConfig({ ...BASE, imapHost: "mail.x'; system('id');" })).toThrow(/inválido/);
    expect(() => renderRoundcubeConfig({ ...BASE, trustedHosts: ["ok.com", "a b"] })).toThrow(/inválido/);
  });

  it("recusa chave curta", () => {
    expect(() => renderRoundcubeConfig({ ...BASE, desKey: "curta" })).toThrow(/chave/);
  });
});

/**
 * Pedido do dono do produto (04/10/2026, validação na VPS): um e-mail
 * enviado pelo webmail a partir da caixa do projeto saiu com
 * "From: contato@<domínio>", sem nome. A caixa do projeto passa a entrar no
 * webmail com o nome de exibição do e-mail do projeto (ex.: "Contato -
 * Loja"); a pessoa ainda pode mudar no Roundcube. O painel grava um JSON
 * {endereço: nome} e um plugin mínimo do Roundcube o lê no primeiro login
 * (user_create) e, para quem já entrou antes, só preenche um nome VAZIO
 * (login_after) — nunca sobrescreve o que a pessoa escolheu.
 */
describe("nome de exibição das caixas no webmail", () => {
  it("a configuração diz ao plugin onde está o arquivo (e só isso)", () => {
    const php = renderRoundcubeConfig(BASE);
    expect(WEBMAIL_IDENTITIES_PATH).toBe("/var/roundcube/config/paas-identities.json");
    expect(php).toContain("$config['paas_identities_file'] = '/var/roundcube/config/paas-identities.json';");
  });

  it("arquivo {endereço: nome}: endereço em minúsculas, ordem fixa, JSON válido", () => {
    const json = renderWebmailIdentities({ "suporte@exemplo.com.br": "Suporte", "Contato@Exemplo.com.br": "Contato - Loja" });
    expect(json.endsWith("\n")).toBe(true);
    expect(JSON.parse(json)).toEqual({ "contato@exemplo.com.br": "Contato - Loja", "suporte@exemplo.com.br": "Suporte" });
    expect(Object.keys(JSON.parse(json) as object)).toEqual(["contato@exemplo.com.br", "suporte@exemplo.com.br"]);
    expect(renderWebmailIdentities({})).toBe("{}\n");
  });

  it("nome limpo: sem quebra de linha nem caractere de controle, sem espaço sobrando, até 100 caracteres", () => {
    const parsed = JSON.parse(
      renderWebmailIdentities({
        "a@x.com": "  Loja\r\nBcc: alguem@x.com\u0000 ",
        "b@x.com": "N".repeat(150),
        "c@x.com": "Ação & \"aspas\" <tag> 'simples'",
      }),
    ) as Record<string, string>;
    expect(parsed["a@x.com"]).toBe("Loja Bcc: alguem@x.com");
    expect(parsed["b@x.com"]).toHaveLength(100);
    // o resto vai como texto: o JSON escapa e o Roundcube grava com parâmetro
    expect(parsed["c@x.com"]).toBe("Ação & \"aspas\" <tag> 'simples'");
  });

  it("ignora endereço fora do formato e nome vazio", () => {
    expect(JSON.parse(renderWebmailIdentities({ "sem-arroba": "X", "a b@x.com": "Y", "ok@x.com": "   ", "z@x.com": "Z" }))).toEqual({
      "z@x.com": "Z",
    });
  });

  describe("plugin paas_identity (PHP)", () => {
    const php = ROUNDCUBE_IDENTITY_PLUGIN;

    it("classe com o nome do plugin, carregada só na tela de login", () => {
      expect(php.startsWith("<?php\n")).toBe(true);
      expect(php).toContain("class paas_identity extends rcube_plugin");
      expect(php).toMatch(/public \$task = 'login';/);
      expect(php).toContain("$this->add_hook('user_create', [$this, 'user_create']);");
      expect(php).toContain("$this->add_hook('login_after', [$this, 'login_after']);");
    });

    it("lê só o arquivo da configuração, e só lê", () => {
      expect(php).toContain("->config->get('paas_identities_file')");
      expect(php).toContain("file_get_contents($file)");
      expect(php.match(/file_get_contents/g)).toHaveLength(1);
      const proibidos = ["file_put_contents", "fopen", "unlink", "exec(", "shell_exec", "system(", "passthru", "proc_open", "popen", "curl_", "eval(", "include", "require", "$_GET", "$_POST", "$_REQUEST", "$_COOKIE"];
      for (const proibido of proibidos) {
        expect(php, proibido).not.toContain(proibido);
      }
    });

    it("primeiro login: nome da identidade criada vem do arquivo, só se o Roundcube não tiver um", () => {
      expect(php).toMatch(/function user_create\(\$args\)/);
      expect(php).toContain("empty($args['user_name'])");
      expect(php).toContain("$args['user_name'] = $name;");
    });

    it("quem já entrou antes: preenche a identidade padrão só se o nome estiver vazio", () => {
      expect(php).toMatch(/function login_after\(\$args\)/);
      expect(php).toContain("$user->get_identity()");
      expect(php).toContain("trim((string) ($identity['name'] ?? '')) !== ''");
      expect(php).toContain("$user->update_identity($identity['identity_id'], ['name' => $name]);");
      // devolve os argumentos do Roundcube como vieram (o redirecionamento depois do login)
      expect(php.match(/return \$args;/g)!.length).toBeGreaterThanOrEqual(3);
    });

    it("endereço comparado em minúsculas, como o painel grava", () => {
      expect(php).toContain("strtolower(trim((string) $email))");
    });
  });
});

describe("parseFailedLogins", () => {
  const line = (user: string, from: string) =>
    `[03-Oct-2026 23:10:00 +0000]: <abcd1234> Failed login for ${user} from ${from} in session abcd1234abcd1234 (error: 0)`;

  it("usa o IP real do visitante (X-Forwarded-For do proxy)", () => {
    const log = [
      line("contato@exemplo.com", "172.18.0.5 (X-Forwarded-For: 203.0.113.7)"),
      "[03-Oct-2026 23:10:01 +0000]: <x> Successful login for contato@exemplo.com (ID: 1) from 172.18.0.5",
      line("x@exemplo.com", "172.18.0.5 (X-Real-IP: 198.51.100.2,X-Forwarded-For: 198.51.100.9, 203.0.113.8)"),
    ].join("\n");
    expect(parseFailedLogins(log)).toEqual([
      { ip: "203.0.113.7", user: "contato@exemplo.com" },
      { ip: "203.0.113.8", user: "x@exemplo.com" },
    ]);
  });

  it("sem cabeçalho do proxy, o endereço da conexão; IPv6 também", () => {
    const log = [line("a@b.com", "198.51.100.4"), line("a@b.com", "2001:db8::1")].join("\n");
    expect(parseFailedLogins(log).map((f) => f.ip)).toEqual(["198.51.100.4", "2001:db8::1"]);
  });

  it("ignora linhas sem IP válido e o resto do log", () => {
    const log = [line("a@b.com", "nao-e-ip"), "qualquer coisa", "", line("a@b.com", "172.18.0.5 (X-Forwarded-For: lixo)")].join("\n");
    expect(parseFailedLogins(log)).toEqual([]);
  });
});

describe("isPublicIp", () => {
  it("IP da internet: sim; rede interna, loopback, link-local e CGNAT: não", () => {
    for (const ip of ["203.0.113.7", "8.8.8.8", "2001:db8::1", "2804:14c::1"]) expect(isPublicIp(ip)).toBe(true);
    for (const ip of ["10.1.2.3", "172.18.0.1", "192.168.0.10", "127.0.0.1", "169.254.1.1", "100.64.0.1", "::1", "fd00::1", "fe80::1", "::ffff:10.0.0.1"])
      expect(isPublicIp(ip)).toBe(false);
    expect(isPublicIp("nao-e-ip")).toBe(false);
  });
});

/**
 * A troca segura falhou: exige a mensagem EXATA (para que era a troca, a
 * causa e como ficou o webmail), o código estável que a tela traduz e o motivo.
 */
async function expectRecreateError(
  promise: Promise<unknown>,
  message: string,
  code: "webmail_recreate_failed" | "webmail_recreate_unrestored",
  trigger: "image" | "log-limits" | "php-ini",
): Promise<void> {
  const err = await promise.then(
    () => null,
    (e: unknown) => e,
  );
  expect(err).toBeInstanceOf(WebmailRecreateError);
  expect(err).toMatchObject({ message, code, trigger, statusCode: 500 });
}

describe("WebmailManager", () => {
  const manager = (extra: Record<string, string> = {}) => new WebmailManager({ config: "<?php // cfg", settleMs: 0, ...extra });

  function daemon(state: { running: boolean } | null, extra: (a: string[]) => Result | undefined = () => undefined) {
    return (args: string[]): Result => {
      const r = extra(args);
      if (r) return r;
      if (args[0] === "network") return ok();
      // redes do container: já nas duas redes novas (e o Caddy na dele com o webmail)
      if (args[0] === "inspect" && (args[2] ?? "").includes("Networks")) {
        if (args.at(-1) === "paas-caddy") return ok(JSON.stringify({ "paas-net": {}, "paas-mailfront": {} }));
        return state ? ok(JSON.stringify({ "paas-mailfront": {}, "paas-mailweb": {} })) : fail("No such object");
      }
      if (args[0] === "inspect" && args[2] === "{{.State.Status}}") return state ? ok(`${stateStatus}\n`) : fail("No such object");
      if (args[0] === "inspect" && args[2] === "{{.Config.Image}}") return state ? ok(`${imageInUse}\n`) : fail("No such object");
      if (args[0] === "inspect" && args[2] === "{{json .HostConfig.LogConfig}}") return state ? ok(`${logConfigInUse}\n`) : fail("No such object");
      if (args[0] === "inspect" && args[2] === '{{index .Config.Labels "paas.webmail.php-ini"}}') return state ? ok(`${phpIniInUse}\n`) : fail("No such object");
      if (args[0] === "inspect") return state ? ok(`${state.running}\n`) : fail("No such object");
      return ok();
    };
  }

  it("cria sem porta publicada, na paas-mailfront e na paas-mailweb (nunca na paas-panel, na paas-net nem na paas-mail), com volume, limites e a config antes do start", async () => {
    responder = daemon(null);
    await manager().start();
    // o plugin vai para a fonte da imagem (o entrypoint o copia ao subir pela 1ª vez); depois config e nomes
    expect(calls.map((c) => c[0])).toEqual(["network", "network", "rm", "inspect", "create", "network", "inspect", "<cp>", "<cp>", "<cp>", "start"]);
    const create = calls.find((c) => c[0] === "create")!;
    expect(create).not.toContain("-p");
    expect(create.join(" ")).toContain("--network paas-mailfront");
    expect(JSON.stringify(calls)).not.toContain('"paas-panel"');
    expect(calls).toContainEqual(["network", "connect", "paas-mailweb", "paas-webmail"]);
    expect(JSON.stringify(calls)).not.toContain('"paas-net"');
    expect(JSON.stringify(calls)).not.toContain('"paas-mail"');
    expect(create.join(" ")).toContain("-v paas_webmail_data:/var/roundcube");
    expect(create).toEqual(expect.arrayContaining(["--cap-drop", "ALL", "--security-opt", "no-new-privileges"]));
    expect(create.join(" ")).toContain("--memory 256m");
    expect(create.join(" ")).toContain("--label paas.role=webmail");
    expect(create.at(-1)).toBe(ROUNDCUBE_IMAGE);
    expect(copies[1]).toEqual({
      container: "paas-webmail",
      dest: "/var/roundcube/config",
      files: [
        { name: "paas.php", content: "<?php // cfg", mode: 0o644 },
        { name: "paas-identities.json", content: "{}\n", mode: 0o644 },
      ],
    });
    expect(copies[0]).toEqual({
      container: "paas-webmail",
      dest: "/usr/src/roundcubemail/plugins",
      files: [
        { name: "paas_identity/", mode: 0o755 },
        { name: "paas_identity/paas_identity.php", content: ROUNDCUBE_IDENTITY_PLUGIN, mode: 0o644 },
      ],
    });
  });

  it("arquivo de nomes vem das opções", async () => {
    responder = daemon(null);
    await manager({ identities: '{"a@x.com":"A"}\n' }).start();
    expect(copies[1]!.files[1]).toEqual({ name: "paas-identities.json", content: '{"a@x.com":"A"}\n', mode: 0o644 });
  });

  it("container que já subiu: o plugin vai também para a pasta servida, antes da config que o liga", async () => {
    await manager().pushConfig();
    expect(copies.map((c) => c.dest)).toEqual(["/usr/src/roundcubemail/plugins", "/var/www/html/plugins", "/var/roundcube/config"]);
    expect(copies[1]!.files).toEqual(copies[0]!.files);
  });

  it("pasta servida ainda não existe (criado e nunca iniciado): sem erro; outra falha do plugin é erro", async () => {
    const { copyFilesToContainer } = await import("../src/container-files.js");
    const cp = vi.mocked(copyFilesToContainer);
    cp.mockImplementationOnce(async () => ok())
      .mockImplementationOnce(async () => fail("Error response from daemon: Could not find the file /var/www/html/plugins in container paas-webmail\n"))
      .mockImplementationOnce(async () => ok());
    await expect(manager().pushConfig()).resolves.toBeUndefined();
    cp.mockImplementationOnce(async () => fail("sem espaço\n"));
    await expect(manager().pushConfig()).rejects.toThrow(/falha ao instalar o plugin do webmail em paas-webmail: sem espaço$/);
    cp.mockImplementationOnce(async () => ok()).mockImplementationOnce(async () => fail("negado\n"));
    await expect(manager().pushConfig()).rejects.toThrow(/falha ao instalar o plugin do webmail em paas-webmail: negado$/);
  });

  it("cria a rede ausente; falha ao criá-la é erro claro", async () => {
    responder = daemon(null, (a) => (a[0] === "network" && a[1] === "inspect" ? fail("no") : undefined));
    await manager().start();
    expect(calls[1]).toEqual(["network", "create", "--internal", "--label", "paas.managed=true", "paas-mailfront"]);
    // a do webmail com o Stalwart é interna
    expect(calls[3]).toEqual(["network", "create", "--internal", "--label", "paas.managed=true", "paas-mailweb"]);
    responder = daemon(null, (a) => (a[0] === "network" ? fail("negado") : undefined));
    await expect(manager().start()).rejects.toThrow(/falha ao criar a rede paas-mailfront: negado/);
  });

  it("existente e parado: regrava a config e inicia; rodando: só regrava", async () => {
    responder = daemon({ running: false });
    await manager().start();
    expect(calls.map((c) => c[0])).toEqual(["network", "network", "rm", "inspect", "inspect", "inspect", "inspect", "inspect", "<cp>", "<cp>", "<cp>", "inspect", "inspect", "start"]);
    calls.length = 0;
    responder = daemon({ running: true });
    await manager().start();
    expect(calls.map((c) => c[0])).toEqual(["network", "network", "rm", "inspect", "inspect", "inspect", "inspect", "<cp>", "<cp>", "<cp>", "inspect", "inspect"]);
  });

  it("não inicia o existente: remove e recria", async () => {
    let starts = 0;
    responder = daemon({ running: false }, (a) => (a[0] === "start" && starts++ === 0 ? fail("quebrado") : undefined));
    await manager().start();
    expect(calls.map((c) => c[0])).toEqual(["network", "network", "rm", "inspect", "inspect", "inspect", "inspect", "inspect", "<cp>", "<cp>", "<cp>", "inspect", "inspect", "start", "rm", "create", "network", "inspect", "<cp>", "<cp>", "<cp>", "start"]);
    expect(calls.filter((c) => c[0] === "rm")).toContainEqual(["rm", "-f", "paas-webmail"]);
  });

  describe("imagem diferente da esperada (atualização do painel)", () => {
    const OLD = "roundcube/roundcubemail:1.7.4-apache-nonroot@sha256:" + "a".repeat(64);

    it("recria: baixa a nova com o antigo no ar, para e guarda o antigo, cria o novo no mesmo volume e só então remove o antigo", async () => {
      imageInUse = OLD;
      responder = daemon({ running: true }, (a) => (a[0] === "image" ? fail("No such image") : undefined));
      await manager().start();
      expect(calls).toContainEqual(["pull", ROUNDCUBE_IMAGE]);
      const order = calls.map((c) => c[0]);
      expect(order.indexOf("pull")).toBeLessThan(order.indexOf("stop"));
      expect(order.indexOf("stop")).toBeLessThan(order.indexOf("rename"));
      expect(order.indexOf("rename")).toBeLessThan(order.indexOf("create"));
      expect(calls).toContainEqual(["rename", "paas-webmail", "paas-webmail-prev"]);
      const create = calls.find((c) => c[0] === "create")!;
      expect(create.join(" ")).toContain("-v paas_webmail_data:/var/roundcube");
      expect(create.at(-1)).toBe(ROUNDCUBE_IMAGE);
      expect(calls.at(-1)).toEqual(["rm", "-f", "paas-webmail-prev"]);
      expect(calls.at(-2)![0]).toBe("inspect"); // confirmou que o novo segue de pé antes de remover o antigo
      expect(calls.at(-3)![0]).toBe("start");
    });

    it("o novo sobe mas cai logo depois: não remove o antigo; devolve o nome e religa o anterior", async () => {
      imageInUse = OLD;
      let statusReads = 0;
      responder = daemon({ running: true }, (a) => {
        if (a[0] === "inspect" && a[2] === "{{.State.Running}}" && ++statusReads > 1) return ok("false\n");
        if (a[0] === "logs") return { code: 0, stdout: "", stderr: "AH00526: erro de sintaxe\n" };
        return undefined;
      });
      await expectRecreateError(
        manager().start(),
        "falha ao recriar o webmail para trocar a imagem (o container novo parou logo após iniciar: AH00526: erro de sintaxe); o container anterior foi restaurado",
        "webmail_recreate_failed",
        "image",
      );
      expect(calls.some((c) => c[0] === "rm" && c[2] === "paas-webmail-prev" && calls.indexOf(c) > calls.findIndex((x) => x[0] === "create"))).toBe(false);
      expect(calls.slice(-3)).toEqual([
        ["rm", "-f", "paas-webmail"],
        ["rename", "paas-webmail-prev", "paas-webmail"],
        ["start", "paas-webmail"],
      ]);
    });

    it("espera 5 s por padrão antes de dar o novo como bom", async () => {
      vi.useFakeTimers();
      try {
        imageInUse = OLD;
        responder = daemon({ running: true });
        const done = manager({ settleMs: undefined as never }).start();
        await vi.advanceTimersByTimeAsync(4_999);
        expect(calls.some((c) => c[0] === "rm" && c[2] === "paas-webmail-prev" && calls.at(-1) === c)).toBe(false);
        await vi.advanceTimersByTimeAsync(2);
        await done;
        expect(calls.at(-1)).toEqual(["rm", "-f", "paas-webmail-prev"]);
      } finally {
        vi.useRealTimers();
      }
    });

    it("sobra de troca interrompida (paas-webmail-prev): removida em todo start", async () => {
      responder = daemon({ running: true });
      await manager().start();
      expect(calls).toContainEqual(["rm", "-f", "paas-webmail-prev"]);
      expect(calls.findIndex((c) => c[0] === "rm")).toBeLessThan(calls.findIndex((c) => c[0] === "<cp>"));
    });

    it("criado e nunca iniciado (painel interrompido): recria em vez de copiar para dentro dele", async () => {
      stateStatus = "created";
      responder = daemon({ running: false });
      await manager().start();
      expect(calls).toContainEqual(["rm", "-f", "paas-webmail"]);
      const order = calls.map((c) => c[0]);
      expect(order.indexOf("rm", order.indexOf("rm") + 1)).toBeLessThan(order.indexOf("create"));
      expect(calls.filter((c) => c[0] === "<cp>").map((c) => c[2])).toEqual(["/usr/src/roundcubemail/plugins", "/var/roundcube/config", "/usr/local/etc/php/conf.d"]);
      expect(calls.at(-1)![0]).toBe("start");
    });

    it("imagem nova já local: não baixa de novo", async () => {
      imageInUse = OLD;
      responder = daemon({ running: true });
      await manager().start();
      expect(calls.some((c) => c[0] === "pull")).toBe(false);
      expect(calls.some((c) => c[0] === "create")).toBe(true);
    });

    it("não conseguiu baixar: erro claro e o antigo nem é tocado", async () => {
      imageInUse = OLD;
      responder = daemon({ running: true }, (a) => (a[0] === "image" ? fail("No such image") : a[0] === "pull" ? fail("sem rede\n") : undefined));
      await expectRecreateError(
        manager().start(),
        "falha ao recriar o webmail para trocar a imagem (não deu para baixar a imagem: sem rede); o webmail segue como estava",
        "webmail_recreate_failed",
        "image",
      );
      expect(calls.some((c) => ["stop", "rename", "create"].includes(c[0]))).toBe(false);
      expect(calls.filter((c) => c[0] === "rm")).toEqual([["rm", "-f", "paas-webmail-prev"]]);
    });

    it("não consegue parar o antigo: erro e nada renomeado", async () => {
      imageInUse = OLD;
      responder = daemon({ running: true }, (a) => (a[0] === "stop" ? fail("busy") : undefined));
      await expectRecreateError(
        manager().start(),
        "falha ao recriar o webmail para trocar a imagem (não deu para parar paas-webmail: busy); o webmail segue como estava",
        "webmail_recreate_failed",
        "image",
      );
      expect(calls.some((c) => c[0] === "rename")).toBe(false);
    });

    it("não consegue renomear: religa o antigo e avisa", async () => {
      imageInUse = OLD;
      responder = daemon({ running: true }, (a) => (a[0] === "rename" ? fail("conflito") : undefined));
      await expectRecreateError(
        manager().start(),
        "falha ao recriar o webmail para trocar a imagem (não deu para guardar o container anterior: conflito); o container anterior foi religado",
        "webmail_recreate_failed",
        "image",
      );
      expect(calls.at(-1)).toEqual(["start", "paas-webmail"]);
      // e se nem religar: o webmail ficou fora do ar, o código é outro
      responder = daemon({ running: true }, (a) => (a[0] === "rename" ? fail("conflito") : a[0] === "start" ? fail("sem memória\n") : undefined));
      await expectRecreateError(
        manager().start(),
        "falha ao recriar o webmail para trocar a imagem (não deu para guardar o container anterior: conflito); não deu para religar o anterior (sem memória); ative o webmail de novo",
        "webmail_recreate_unrestored",
        "image",
      );
    });

    it("o novo não sobe: remove o novo, devolve o nome ao antigo e o religa (rollback)", async () => {
      imageInUse = OLD;
      let creates = 0;
      responder = daemon({ running: true }, (a) => (a[0] === "create" && creates++ === 0 ? fail("sem memória") : undefined));
      await expectRecreateError(
        manager().start(),
        "falha ao recriar o webmail para trocar a imagem (falha ao criar paas-webmail: sem memória); o container anterior foi restaurado",
        "webmail_recreate_failed",
        "image",
      );
      const tail = calls.slice(-3);
      expect(tail).toEqual([
        ["rm", "-f", "paas-webmail"],
        ["rename", "paas-webmail-prev", "paas-webmail"],
        ["start", "paas-webmail"],
      ]);
    });

    it("rollback que também falha: o erro diz para ativar de novo", async () => {
      imageInUse = OLD;
      responder = daemon({ running: true }, (a) =>
        a[0] === "create" ? fail("x") : a[0] === "rename" && a[1] === "paas-webmail-prev" ? fail("sumiu") : undefined,
      );
      await expectRecreateError(
        manager().start(),
        "falha ao recriar o webmail para trocar a imagem (falha ao criar paas-webmail: x); não deu para restaurar o anterior (sumiu); ative o webmail de novo",
        "webmail_recreate_unrestored",
        "image",
      );
    });

    it("mesma imagem, mas criado sem o limite do log: a mesma troca segura, e o novo nasce com o limite", async () => {
      logConfigInUse = JSON.stringify({ Type: "json-file", Config: {} });
      responder = daemon({ running: true });
      await manager().start();
      expect(calls).toContainEqual(["rename", "paas-webmail", "paas-webmail-prev"]);
      const create = calls.find((c) => c[0] === "create")!;
      expect(create.join(" ")).toContain("--log-driver json-file --log-opt max-size=10m --log-opt max-file=3");
      expect(calls.at(-1)).toEqual(["rm", "-f", "paas-webmail-prev"]);
    });

    it("troca pelo limite do log que falha: o erro diz que era para aplicar o limite do log, com a causa", async () => {
      logConfigInUse = JSON.stringify({ Type: "json-file", Config: {} });
      let creates = 0;
      responder = daemon({ running: true }, (a) => (a[0] === "create" && creates++ === 0 ? fail("sem memória") : undefined));
      await expectRecreateError(
        manager().start(),
        "falha ao recriar o webmail para aplicar o limite do log (falha ao criar paas-webmail: sem memória); o container anterior foi restaurado",
        "webmail_recreate_failed",
        "log-limits",
      );
    });

    it("não consegue ler o log do existente: mantém o container (não recria à toa)", async () => {
      responder = daemon({ running: true }, (a) => (a[0] === "inspect" && a[2] === "{{json .HostConfig.LogConfig}}" ? fail("erro") : undefined));
      await manager().start();
      expect(calls.some((c) => c[0] === "create" || c[0] === "rename")).toBe(false);
      responder = daemon({ running: true }, (a) => (a[0] === "inspect" && a[2] === "{{json .HostConfig.LogConfig}}" ? ok("\n") : undefined));
      await manager().start();
      expect(calls.some((c) => c[0] === "create" || c[0] === "rename")).toBe(false);
    });

    it("não consegue ler a imagem do existente: mantém o container (não recria à toa)", async () => {
      responder = daemon({ running: true }, (a) => (a[0] === "inspect" && a[2] === "{{.Config.Image}}" ? fail("erro") : undefined));
      await manager().start();
      expect(calls.some((c) => c[0] === "create" || c[0] === "rename")).toBe(false);
    });
  });

  describe("ajuste do PHP: barra de progresso de upload desligada (CVE-2026-115560)", () => {
    const INI_DIR = "/usr/local/etc/php/conf.d";

    it("o container nasce com o .ini da mitigação, entregue ANTES do start (o mod_php só lê a pasta ao subir), e com o rótulo da revisão", async () => {
      responder = daemon(null);
      await manager().start();
      const ini = copies.find((c) => c.dest === INI_DIR)!;
      expect(ini).toEqual({
        container: "paas-webmail",
        dest: INI_DIR,
        files: [{ name: "zzz-paas.ini", content: WEBMAIL_PHP_INI, mode: 0o644 }],
      });
      expect(String(ini.files[0]!.content)).toMatch(/^session\.upload_progress\.enabled = 0$/m);
      const order = calls.map((c) => (c[0] === "<cp>" ? c[2] : c[0]));
      expect(order.indexOf(INI_DIR)).toBeLessThan(order.indexOf("start"));
      const create = calls.find((c) => c[0] === "create")!;
      expect(create.join(" ")).toContain(`--label paas.webmail.php-ini=${WEBMAIL_PHP_INI_REVISION}`);
    });

    it("rótulo com outro texto que não é a revisão de hoje ('<no value>'): a troca segura recria com o .ini, no mesmo volume, e só então remove o antigo", async () => {
      phpIniInUse = "<no value>";
      responder = daemon({ running: true });
      await manager().start();
      expect(calls).toContainEqual(["rename", "paas-webmail", "paas-webmail-prev"]);
      const create = calls.find((c) => c[0] === "create")!;
      expect(create.join(" ")).toContain("-v paas_webmail_data:/var/roundcube");
      expect(create.join(" ")).toContain(`--label paas.webmail.php-ini=${WEBMAIL_PHP_INI_REVISION}`);
      expect(copies.some((c) => c.dest === INI_DIR)).toBe(true);
      expect(calls.at(-1)).toEqual(["rm", "-f", "paas-webmail-prev"]);
      // mesma imagem: nada para baixar
      expect(calls.some((c) => c[0] === "pull")).toBe(false);
    });

    it("webmail existente sem o rótulo (o Docker devolve texto VAZIO para chave ausente): recria — vazio não é 'não deu para ler'", async () => {
      phpIniInUse = "";
      responder = daemon({ running: true });
      await manager().start();
      expect(calls).toContainEqual(["rename", "paas-webmail", "paas-webmail-prev"]);
      const create = calls.find((c) => c[0] === "create")!;
      expect(create.join(" ")).toContain(`--label paas.webmail.php-ini=${WEBMAIL_PHP_INI_REVISION}`);
      expect(copies.some((c) => c.dest === INI_DIR)).toBe(true);
      expect(calls.at(-1)).toEqual(["rm", "-f", "paas-webmail-prev"]);
    });

    it("conteúdo do .ini mudou (outra revisão no rótulo): recria também", async () => {
      phpIniInUse = webmailPhpIniRevision("session.upload_progress.enabled = 1\n");
      responder = daemon({ running: true });
      await manager().start();
      expect(calls).toContainEqual(["rename", "paas-webmail", "paas-webmail-prev"]);
    });

    it("rótulo já na revisão de hoje: não recria (só regrava a config do Roundcube)", async () => {
      responder = daemon({ running: true });
      await manager().start();
      expect(calls.some((c) => c[0] === "create" || c[0] === "rename" || c[0] === "stop")).toBe(false);
      expect(calls).toContainEqual(["inspect", "-f", '{{index .Config.Labels "paas.webmail.php-ini"}}', "paas-webmail"]);
    });

    it("não consegue ler o rótulo do existente: mantém o container (não recria à toa)", async () => {
      responder = daemon({ running: true }, (a) => (a[0] === "inspect" && a[2]?.includes("php-ini") ? fail("erro") : undefined));
      await manager().start();
      expect(calls.some((c) => c[0] === "create" || c[0] === "rename")).toBe(false);
    });

    it("falha ao gravar o .ini DURANTE a troca segura: o novo sai sem nunca iniciar e o antigo volta com o nome original e religado", async () => {
      phpIniInUse = "";
      responder = daemon({ running: true });
      const { copyFilesToContainer } = await import("../src/container-files.js");
      // na troca, o novo recebe plugin, config e .ini (nessa ordem); o .ini falha
      vi.mocked(copyFilesToContainer)
        .mockImplementationOnce(async () => ok())
        .mockImplementationOnce(async () => ok())
        .mockImplementationOnce(async () => fail("negado\n"));
      await expectRecreateError(
        manager().start(),
        "falha ao recriar o webmail para aplicar o ajuste do PHP (falha ao gravar o ajuste do PHP em paas-webmail: negado); o container anterior foi restaurado",
        "webmail_recreate_failed",
        "php-ini",
      );
      expect(calls).toContainEqual(["rename", "paas-webmail", "paas-webmail-prev"]);
      expect(calls.slice(-3)).toEqual([
        ["rm", "-f", "paas-webmail"],
        ["rename", "paas-webmail-prev", "paas-webmail"],
        ["start", "paas-webmail"],
      ]);
      // o único start é o do antigo de volta; o antigo não foi removido
      expect(calls.filter((c) => c[0] === "start")).toEqual([["start", "paas-webmail"]]);
      expect(calls.filter((c) => c[0] === "rm" && c[2] === "paas-webmail-prev")).toEqual([["rm", "-f", "paas-webmail-prev"]]);
      expect(calls.findIndex((c) => c[0] === "rm" && c[2] === "paas-webmail-prev")).toBe(calls.findIndex((c) => c[0] === "rm"));
    });

    it("falha ao gravar o .ini: erro claro e o container não sobe sem a mitigação", async () => {
      responder = daemon(null);
      const { copyFilesToContainer } = await import("../src/container-files.js");
      vi.mocked(copyFilesToContainer)
        .mockImplementationOnce(async () => ok())
        .mockImplementationOnce(async () => ok())
        .mockImplementationOnce(async () => fail("negado\n"));
      await expect(manager().start()).rejects.toThrow(/falha ao gravar o ajuste do PHP em paas-webmail: negado$/);
      expect(calls.some((c) => c[0] === "start")).toBe(false);
    });
  });

  it("propaga falhas de create, cp e start", async () => {
    responder = daemon(null, (a) => (a[0] === "create" ? fail("conflito") : undefined));
    await expect(manager().start()).rejects.toThrow(/falha ao criar paas-webmail: conflito/);
    responder = daemon(null);
    copyResult = fail("sem espaço\n");
    await expect(manager().start()).rejects.toThrow(/falha ao instalar o plugin do webmail em paas-webmail: sem espaço$/);
    copyResult = ok();
    // o plugin passou; a configuração não
    const { copyFilesToContainer } = await import("../src/container-files.js");
    vi.mocked(copyFilesToContainer)
      .mockImplementationOnce(async () => ok())
      .mockImplementationOnce(async () => fail("sem espaço\n"));
    await expect(manager().start()).rejects.toThrow(/falha ao gravar a configuração em paas-webmail: sem espaço$/);
    responder = daemon(null, (a) => (a[0] === "start" ? fail("erro") : undefined));
    await expect(manager().start()).rejects.toThrow(/falha ao iniciar paas-webmail: erro/);
  });

  it("aceita nome, rede, volume e imagem configuráveis", async () => {
    responder = daemon(null);
    await manager({ containerName: "x-web", network: "x-net", dataVolume: "x_vol", image: "img:1" }).start();
    const create = calls.find((c) => c[0] === "create")!;
    expect(create).toEqual(expect.arrayContaining(["x-web", "x-net", "x_vol:/var/roundcube", "img:1"]));
  });

  it("pushConfig com o container rodando (a config vale na próxima requisição)", async () => {
    await manager().pushConfig();
    expect(copies).toHaveLength(3);
  });

  it("status: instalado/rodando", async () => {
    responder = daemon({ running: true });
    await expect(manager().status()).resolves.toEqual({ installed: true, running: true });
    responder = daemon({ running: false });
    await expect(manager().status()).resolves.toEqual({ installed: true, running: false });
    responder = daemon(null);
    await expect(manager().status()).resolves.toEqual({ installed: false, running: false });
  });

  it("stop e remove: ausência não é erro; outra falha é", async () => {
    responder = () => fail("Error: No such container: paas-webmail");
    await manager().stop();
    await manager().remove();
    responder = () => fail("daemon fora");
    await expect(manager().stop()).rejects.toThrow(/falha ao parar paas-webmail: daemon fora/);
    await expect(manager().remove()).rejects.toThrow(/falha ao remover paas-webmail: daemon fora/);
    responder = () => ok();
    await manager().remove();
    expect(calls.at(-1)).toEqual(["rm", "-f", "paas-webmail"]);
  });

  it("internalIp: o IP na paas-mailweb (o que o Stalwart enxerga, para a isenção)", async () => {
    responder = () => ok(JSON.stringify({ "paas-panel": { IPAddress: "172.19.0.3" }, "paas-mail": { IPAddress: "172.18.0.4" }, "paas-mailweb": { IPAddress: "172.18.0.9" }, bridge: { IPAddress: "172.17.0.2" } }));
    await expect(manager().internalIp()).resolves.toBe("172.18.0.9");
    responder = () => ok(JSON.stringify({ bridge: { IPAddress: "172.17.0.2" } }));
    await expect(manager().internalIp()).resolves.toBeNull();
    responder = () => ok(JSON.stringify({ "paas-mailweb": { IPAddress: "" } }));
    await expect(manager().internalIp()).resolves.toBeNull();
    responder = () => ok("não é json");
    await expect(manager().internalIp()).resolves.toBeNull();
    responder = () => fail("no such");
    await expect(manager().internalIp()).resolves.toBeNull();
  });

  it("logsSince: junta stdout e stderr a partir do horário; sem container, vazio", async () => {
    responder = () => ({ code: 0, stdout: "a\n", stderr: "b\n" });
    await expect(manager().logsSince(1_700_000_000)).resolves.toBe("a\n\nb\n");
    expect(calls.at(-1)).toEqual(["logs", "--since", "1700000000", "paas-webmail"]);
    responder = () => fail("no such");
    await expect(manager().logsSince(1)).resolves.toBe("");
  });

  it("instalação antiga (paas-net): entra na paas-mailfront e na paas-mailweb e sai da paas-net", async () => {
    responder = daemon({ running: true }, (a) => (a[0] === "inspect" && (a[2] ?? "").includes("Networks") ? ok(JSON.stringify({ "paas-net": {} })) : undefined));
    await manager().start();
    expect(calls).toContainEqual(["network", "connect", "paas-mailfront", "paas-webmail"]);
    expect(calls).toContainEqual(["network", "connect", "paas-mailweb", "paas-webmail"]);
    expect(calls).toContainEqual(["network", "disconnect", "paas-net", "paas-webmail"]);
  });

  it("rede por projeto: sai da paas-mail (dividida com os projetos) só depois de o Stalwart estar na paas-mailweb", async () => {
    const redes = (stalwart: Record<string, unknown>) => (a: string[]) =>
      a[0] === "inspect" && (a[2] ?? "").includes("Networks")
        ? a.at(-1) === "paas-stalwart"
          ? ok(JSON.stringify(stalwart))
          : ok(JSON.stringify({ "paas-mailfront": {}, "paas-mail": {} }))
        : undefined;
    // o Stalwart ainda não entrou na rede nova: o webmail entra nela, mas fica na paas-mail (senão perderia o IMAP)
    responder = daemon({ running: true }, redes({ "paas-mail": {} }));
    await manager().start();
    expect(calls).toContainEqual(["network", "connect", "paas-mailweb", "paas-webmail"]);
    expect(calls.some((c) => c[1] === "disconnect")).toBe(false);
    // com o Stalwart lá: sai da paas-mail
    calls.length = 0;
    responder = daemon({ running: true }, redes({ "paas-mail": {}, "paas-mailweb": {} }));
    await manager().start();
    expect(calls).toContainEqual(["network", "disconnect", "paas-mail", "paas-webmail"]);
    // inspeção do Stalwart que falha: fica onde está
    calls.length = 0;
    responder = daemon({ running: true }, (a) => (a[0] === "inspect" && a.at(-1) === "paas-stalwart" ? fail("No such object") : redes({})(a)));
    await manager().start();
    expect(calls.some((c) => c[1] === "disconnect")).toBe(false);
    // rede do webmail configurada como a própria paas-mail (compatibilidade): nunca sai dela
    calls.length = 0;
    responder = daemon({ running: true }, redes({ "paas-mail": {} }));
    await manager({ mailNetwork: "paas-mail" }).start();
    expect(calls.some((c) => c[1] === "disconnect" || c[1] === "connect")).toBe(false);
  });

  describe("sai da paas-panel (nela um webmail invadido alcançaria o painel)", () => {
    const redes = (caddy: Record<string, unknown> | null) => (a: string[]) => {
      if (a[0] !== "inspect" || !(a[2] ?? "").includes("Networks")) return undefined;
      if (a.at(-1) === "paas-caddy") return caddy ? ok(JSON.stringify(caddy)) : fail("No such object");
      return ok(JSON.stringify({ "paas-panel": {}, "paas-mailweb": {} }));
    };
    const pos = (acao: string, rede: string, quem: string) => calls.findIndex((c) => c[1] === acao && c[2] === rede && c[3] === quem);

    it("só depois de o webmail e o Caddy estarem na paas-mailfront", async () => {
      responder = daemon({ running: true }, redes({ "paas-net": {}, "paas-panel": {} }));
      await manager().start();
      const sai = pos("disconnect", "paas-panel", "paas-webmail");
      expect(pos("connect", "paas-mailfront", "paas-webmail")).toBeGreaterThan(-1);
      expect(pos("connect", "paas-mailfront", "paas-caddy")).toBeGreaterThan(-1);
      expect(sai).toBeGreaterThan(pos("connect", "paas-mailfront", "paas-webmail"));
      expect(sai).toBeGreaterThan(pos("connect", "paas-mailfront", "paas-caddy"));
      // o Caddy continua na paas-panel: é por ela que ele serve o painel
      expect(pos("disconnect", "paas-panel", "paas-caddy")).toBe(-1);
    });

    it("o Caddy não entrou na rede nova: erro claro e o webmail fica na antiga (segue no ar)", async () => {
      responder = daemon({ running: true }, (a) => redes({ "paas-panel": {} })(a) ?? (a[1] === "connect" && a[3] === "paas-caddy" ? fail("sem endereço") : undefined));
      await expect(manager().start()).rejects.toThrow(/falha ao conectar paas-caddy à rede paas-mailfront: sem endereço/);
      expect(calls.some((c) => c[1] === "disconnect")).toBe(false);
    });

    it("sem o container do Caddy: não é erro (ele entra na rede quando subir)", async () => {
      responder = daemon({ running: true }, (a) => redes(null)(a) ?? (a[1] === "connect" && a[3] === "paas-caddy" ? fail("No such container: paas-caddy") : undefined));
      await manager().start();
      expect(pos("disconnect", "paas-panel", "paas-webmail")).toBeGreaterThan(-1);
    });
  });

  it("migração: falha ao conectar ou ao sair da paas-net é erro claro; 'not connected' é tolerado", async () => {
    const antigo = (a: string[]) => (a[0] === "inspect" && (a[2] ?? "").includes("Networks") ? ok(JSON.stringify({ "paas-net": {} })) : undefined);
    responder = daemon({ running: true }, (a) => antigo(a) ?? (a[1] === "connect" ? fail("negado") : undefined));
    await expect(manager().start()).rejects.toThrow(/falha ao conectar paas-webmail à rede paas-mailfront: negado/);
    responder = daemon({ running: true }, (a) => antigo(a) ?? (a[1] === "disconnect" ? fail("is not connected to network paas-net") : undefined));
    await expect(manager().start()).resolves.toBeUndefined();
    responder = daemon({ running: true }, (a) => antigo(a) ?? (a[1] === "disconnect" ? fail("busy") : undefined));
    await expect(manager().start()).rejects.toThrow(/falha ao tirar paas-webmail da rede paas-net: busy/);
    // saída ilegível: tenta conectar nas duas (o daemon recusa se já estiver)
    calls.length = 0;
    responder = daemon({ running: true }, (a) => (a[0] === "inspect" && (a[2] ?? "").includes("Networks") ? ok("ilegível") : undefined));
    await manager().start();
    // as duas do webmail e a do Caddy com ele
    expect(calls.filter((c) => c[1] === "connect")).toHaveLength(3);
  });

  it("criado novo: falha ao ligar a paas-mailweb antes do start é erro claro", async () => {
    responder = daemon(null, (a) => (a[1] === "connect" ? fail("negado") : undefined));
    await expect(manager().start()).rejects.toThrow(/falha ao conectar paas-webmail à rede paas-mailweb: negado/);
  });
});
