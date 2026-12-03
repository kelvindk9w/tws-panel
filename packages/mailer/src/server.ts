/**
 * server.ts — ciclo de vida do Stalwart Mail Server em container Docker.
 *
 * Mesmo padrão do Caddy central (packages/deploy/src/caddy.ts): container
 * dedicado na rede paas-net, volume persistente, labels do painel.
 *
 * NOTA DE VERSÃO: a imagem é `stalwartlabs/stalwart` na linha v0.15.x, a última
 * com a API REST de gerenciamento (/api/principal, /api/dkim, /api/queue) e o
 * bootstrap determinístico por config.toml (entregue ao container com `docker cp`).
 * A linha 0.16+/1.x trocou a API REST e o TOML por JMAP e um config.json e só migra
 * a partir da 0.15 (UPGRADING/v0_16.md do Stalwart): fica para depois. A troca das
 * instalações que ainda rodam a v0.11.8 (`stalwartlabs/mail-server`) está em
 * upgradeIfNeeded() e em upgrade.ts.
 */
import { createHash } from "node:crypto";
import { mkdir, writeFile } from "node:fs/promises";
import path from "node:path";
import {
  STALWART_IMAGE_REF,
  PAAS_LABEL_MANAGED,
  PAAS_LABEL_MAIL_PROJECT,
  PAAS_MAIL_ADMIN_NETWORK,
  PAAS_MAIL_NETWORK,
  PAAS_MAIL_WEBMAIL_NETWORK,
  PAAS_NETWORK,
  PAAS_STALWART_CONTAINER,
  PAAS_STALWART_VOLUME,
  type MailServerPorts,
  type MailServerStatus,
  isProjectMailNetworkName,
  dockerLogArgs,
} from "@paas/core";
import {
  copyFilesToContainer,
  hasLegacyConfigBind,
  INSPECT_RUNNING_AND_MOUNTS,
  parseContainerInspect,
} from "./container-files.js";
import {
  adminAccessSection,
  decideAdminAccess,
  normalizeAdminAccess,
  parseIpamConfig,
  type AdminAccessDecision,
  type IpamEntry,
  type StalwartAdminAccess,
} from "./admin-access.js";
import { run } from "./exec.js";
import {
  MAIL_MEMORY_LIMIT_DEFAULT_MB,
  memoryLimitArgs,
  memoryLimitPlan,
  parseMemoryInspect,
  type MemoryLimitOutcome,
} from "./memory-limit.js";
import { senderPolicyKeys, senderPolicySection } from "./sender-policy.js";
import { certificateId, type MailCertificate } from "./tls-certificates.js";
import {
  BACKUP_MARKER,
  COPY_SCRIPT,
  PREFLIGHT_SCRIPT,
  STALWART_LEGACY_BASE_DIR,
  backupVolumeName,
  formatBytes,
  isLegacyStalwartImage,
  parseCopyResult,
  parsePreflight,
  spaceNeeded,
  type CopyResult,
  type StalwartUpgradeOutcome,
  type UpgradeBlockReason,
} from "./upgrade.js";

export const STALWART_IMAGE = STALWART_IMAGE_REF;

/**
 * Raiz do Stalwart na imagem (VOLUME anônimo da imagem; `data` recebe o
 * volume nomeado). Por isso a remoção usa `rm -f -v`: descarta só o volume
 * anônimo (que guarda apenas etc/, regravado a cada start), nunca o nomeado.
 * Na imagem antiga (linha 0.11) era `/opt/stalwart-mail` (STALWART_LEGACY_BASE_DIR).
 */
export const STALWART_BASE_DIR = "/opt/stalwart";
/** Onde o volume nomeado dos dados é montado (e o caminho do RocksDB no config.toml). */
export const STALWART_DATA_DIR = `${STALWART_BASE_DIR}/data`;
/** Diretório lido pelo entrypoint da imagem (`--config etc/config.toml`). */
export const STALWART_ETC_DIR = `${STALWART_BASE_DIR}/etc`;
/** Certificados copiados do Caddy (ver tls-certificates.ts). */
export const STALWART_CERTS_DIR = `${STALWART_ETC_DIR}/certs`;

/**
 * Pastas de dados e de configuração DENTRO do container que existe agora, para o backup do e-mail: com a troca de
 * versão pendente (bloqueada por espaço, sem internet, cópia que falhou), o container ainda é o da v0.11 e guarda
 * tudo em /opt/stalwart-mail; nesse estado o backup é a única proteção dos dados e não pode falhar por procurar a
 * pasta nova. Sem dar para ler a imagem (container ausente, Docker com erro): as pastas desta versão.
 */
export async function stalwartBackupPaths(container: string): Promise<{ dataPath: string; etcPath: string }> {
  const out = await run("docker", ["inspect", "-f", "{{.Config.Image}}", container]);
  const base = out.code === 0 && isLegacyStalwartImage(out.stdout.trim()) ? STALWART_LEGACY_BASE_DIR : STALWART_BASE_DIR;
  return { dataPath: `${base}/data`, etcPath: `${base}/etc` };
}

/**
 * O container existe numa imagem diferente da fixada e ainda não foi atualizado (o MailService chama
 * upgradeIfNeeded antes). Nenhuma operação grava a configuração nova num container de outra versão: na imagem antiga
 * ela apontaria os dados para a pasta errada.
 */
export class StalwartUpgradePendingError extends Error {
  constructor(readonly currentImage: string) {
    super(`o servidor de e-mail ainda roda outra versão (${currentImage}); a atualização para a versão nova está pendente`);
    this.name = "StalwartUpgradePendingError";
  }
}

/** Atualizações em curso, uma por container (entre todas as instâncias do gerenciador). */
const upgradeLocks = new Map<string, Promise<unknown>>();

/** Par certificado + chave entregue ao Stalwart. */
export type StalwartCertificate = Pick<MailCertificate, "host" | "cert" | "key">;

export interface StalwartManagerOptions {
  /**
   * Diretório data/mail/stalwart: espelho local do config.toml, só para
   * inspeção. O Stalwart NUNCA lê daqui — o arquivo é entregue ao container
   * pelo daemon (`docker cp`), sem bind mount (ver start()).
   */
  configDir: string;
  /** Hostname do servidor (ex.: mail.exemplo.com) — vai no HELO/banner. */
  hostname: string;
  /** Secret do fallback-admin (gerado e persistido pelo MailService). */
  adminSecret: string;
  ports: MailServerPorts;
  image?: string;
  containerName?: string;
  /**
   * Rede da administração (padrão paas-mail-admin): só o Stalwart e o painel.
   * Os projetos hospedados NÃO a alcançam (A4).
   */
  network?: string;
  /**
   * Rede própria do Stalwart (padrão paas-mail): saída para a internet. Os projetos NÃO entram nela: cada um tem a
   * sua (`paas-mail-<slug>`, achada pela label), e o Stalwart entra em todas com os mesmos aliases.
   */
  mailNetwork?: string;
  /** Rede só do webmail com o Stalwart (padrão paas-mailweb, interna). */
  webmailNetwork?: string;
  /** Volume nomeado dos dados (padrão paas_stalwart_data). */
  dataVolume?: string;
  /**
   * Nomes extras do container na rede (mail.<domínio>): o projeto conecta
   * pelo nome do certificado e a conexão fica dentro da rede Docker.
   */
  aliases?: string[];
  /** Certificados emitidos pelo Caddy para os mail.<domínio> (ausente = autoassinado). */
  certificates?: StalwartCertificate[];
  /**
   * Domínio dos avisos de entrega e relatórios que o próprio Stalwart envia
   * (`report.domain`). Ausente = padrão do Stalwart (domínio registrável do
   * hostname). Ver renderConfigToml.
   */
  reportDomain?: string | null;
  /**
   * Onde a API HTTP do Stalwart responde. Padrão: 127.0.0.1:<porta http>
   * (painel fora de container). Com o painel em container, 127.0.0.1 é o
   * próprio painel — o MailService passa http://paas-stalwart:8080.
   */
  apiBaseUrl?: string;
  /** Aviso de cada envio SMTP autenticado ao painel (ver SendHookConfig). */
  sendHook?: SendHookConfig | null;
  /**
   * Quem pode usar a administração HTTP (API e console, porta 8080): ausente/null = qualquer rede (como antes). Ver
   * admin-access.ts e resolveAdminAccess().
   */
  adminAccess?: StalwartAdminAccess | null;
  /**
   * Teto de memória do container, em MiB (ver memory-limit.ts). Ausente = padrão (1024); null = sem teto. Vale no
   * `docker create` e, no container que já existe, por `ensureMemoryLimit()` (sem reiniciar).
   */
  memoryLimitMb?: number | null;
}

/**
 * Mudanças de rede do container do Stalwart, uma por vez (por container, entre todas as instâncias do gerenciador): o
 * deploy de um projeto ligando-o à rede dele e a manutenção do e-mail religando-o com aliases novos (desconecta e
 * reconecta) não podem se cruzar — o segundo `network connect` falharia ("already exists") e o deploy pararia.
 */
const networkLocks = new Map<string, Promise<unknown>>();
async function withNetworkLock<T>(container: string, fn: () => Promise<T>): Promise<T> {
  const before = networkLocks.get(container) ?? Promise.resolve();
  const task = before.then(fn, fn);
  const tail = task.catch(() => undefined);
  networkLocks.set(container, tail);
  try {
    return await task;
  } finally {
    if (networkLocks.get(container) === tail) networkLocks.delete(container);
  }
}

async function withUpgradeLock<T>(container: string, fn: () => Promise<T>): Promise<T> {
  const before = upgradeLocks.get(container) ?? Promise.resolve();
  const task = before.then(fn, fn);
  const tail = task.catch(() => undefined);
  upgradeLocks.set(container, tail);
  try {
    return await task;
  } finally {
    if (upgradeLocks.get(container) === tail) upgradeLocks.delete(container);
  }
}

export class StalwartManager {
  readonly image: string;
  readonly containerName: string;
  private readonly network: string;
  private readonly mailNetwork: string;
  private readonly webmailNetwork: string;

  constructor(private readonly opts: StalwartManagerOptions) {
    this.image = opts.image ?? STALWART_IMAGE;
    this.containerName = opts.containerName ?? PAAS_STALWART_CONTAINER;
    this.network = opts.network ?? PAAS_MAIL_ADMIN_NETWORK;
    this.mailNetwork = opts.mailNetwork ?? PAAS_MAIL_NETWORK;
    this.webmailNetwork = opts.webmailNetwork ?? PAAS_MAIL_WEBMAIL_NETWORK;
  }

  /** Redes fixas do Stalwart: administração, a própria (saída) e a do webmail. */
  private ownNetworks(): string[] {
    return [this.network, this.mailNetwork, this.webmailNetwork];
  }

  /** Garante as redes do Stalwart (idempotente): administração, e-mail e webmail (esta interna: só os dois). */
  private async ensureNetwork(): Promise<void> {
    for (const name of this.ownNetworks()) {
      const inspect = await run("docker", ["network", "inspect", name]);
      if (inspect.code === 0) continue;
      const internal = name === this.webmailNetwork ? ["--internal"] : [];
      const create = await run("docker", ["network", "create", ...internal, "--label", `${PAAS_LABEL_MANAGED}=true`, name]);
      if (create.code !== 0) throw new Error(`falha ao criar a rede ${name}: ${create.stderr}`);
    }
  }

  /** Renderiza o config.toml do Stalwart (idempotente, sobrescreve). */
  async writeConfig(): Promise<string> {
    await mkdir(this.opts.configDir, { recursive: true });
    const file = path.join(this.opts.configDir, "config.toml");
    await writeFile(file, this.renderConfig(), {
      encoding: "utf8",
      mode: 0o600,
    });
    return file;
  }

  private certificates(): StalwartCertificate[] {
    return this.opts.certificates ?? [];
  }

  private renderConfig(): string {
    return renderConfigToml(
      this.opts.hostname,
      this.opts.adminSecret,
      this.certificates().map((c) => c.host),
      {
        reportDomain: this.opts.reportDomain ?? null,
        sendHook: this.opts.sendHook ?? null,
        adminAccess: this.opts.adminAccess ?? null,
      },
    );
  }

  /** Base da API HTTP do Stalwart (ver StalwartManagerOptions.apiBaseUrl). */
  apiBaseUrl(): string {
    return this.opts.apiBaseUrl ?? `http://127.0.0.1:${this.opts.ports.http}`;
  }

  async status(): Promise<MailServerStatus> {
    const inspect = await run("docker", [
      "inspect",
      "-f",
      "{{.State.Running}}|{{.Config.Image}}",
      this.containerName,
    ]);
    const installed = inspect.code === 0;
    const [state, containerImage] = inspect.stdout.split("|");
    const running = installed && state?.trim() === "true";

    let version: string | null = null;
    if (running) {
      // O binário é `stalwart` na imagem nova e `stalwart-mail` na antiga (enquanto a atualização estiver pendente).
      for (const bin of ["stalwart", "stalwart-mail"]) {
        const v = await run("docker", ["exec", this.containerName, bin, "--version"], {
          timeoutMs: 15_000,
        });
        if (v.code === 0 && v.stdout.trim()) {
          version = /v?([0-9]+\.[0-9.]+)/.exec(v.stdout.trim())?.[1] ?? v.stdout.trim();
          break;
        }
      }
    }

    return {
      installed,
      running,
      version,
      // a do container que existe (a antiga enquanto a troca de versão está pendente); sem container, a que será criada
      image: (installed && containerImage?.trim()) || this.image,
      containerName: this.containerName,
      hostname: this.opts.hostname,
      ports: this.opts.ports,
      message: running
        ? null
        : installed
          ? "Servidor de e-mail parado. Inicie para provisionar domínios e caixas."
          : "Servidor de e-mail ainda não foi criado. Clique em iniciar para provisionar o container.",
    };
  }

  /**
   * Entrega o config.toml (e os certificados) ao container, parado ou
   * rodando, pelo daemon. A chave privada só existe aqui e dentro do
   * container (0600) — nunca no espelho local do config.
   */
  private async pushConfig(): Promise<void> {
    const certs = this.certificates();
    const cp = await copyFilesToContainer(this.containerName, STALWART_BASE_DIR, [
      { name: "etc/", mode: 0o755 },
      { name: "etc/config.toml", content: this.renderConfig(), mode: 0o600 },
      ...(certs.length > 0 ? [{ name: "etc/certs/", mode: 0o700 }] : []),
      ...certs.flatMap((c) => [
        { name: `etc/certs/${certificateId(c.host)}.crt`, content: c.cert, mode: 0o600 },
        { name: `etc/certs/${certificateId(c.host)}.key`, content: c.key, mode: 0o600 },
      ]),
    ]);
    if (cp.code !== 0) {
      throw new Error(`falha ao gravar a configuração em ${this.containerName}: ${cp.stderr.trim()}`);
    }
  }

  /**
   * Sobe (ou garante) o container do Stalwart com config renderizada.
   *
   * A configuração vai para dentro do container via `docker cp` antes do
   * start. Antes ela era um bind mount de `configDir`, caminho que só existe
   * onde o painel roda: com o painel em container (produção), o daemon do
   * host montava um diretório vazio e o entrypoint da imagem caía no
   * `--init` com configuração padrão. Um container existente com essa
   * montagem antiga é removido e recriado (os dados ficam no volume nomeado).
   */
  async start(): Promise<void> {
    await this.ensureNetwork();
    await this.writeConfig();

    const inspect = await run("docker", ["inspect", "-f", INSPECT_RUNNING_AND_MOUNTS, this.containerName]);
    if (inspect.code === 0) {
      await this.assertCurrentImage();
      const { running, mounts } = parseContainerInspect(inspect.stdout);
      if (hasLegacyConfigBind(mounts, STALWART_ETC_DIR)) {
        await run("docker", ["rm", "-f", "-v", this.containerName]);
      } else {
        // Rodando: o arquivo novo vale a partir do próximo restart (como antes).
        await this.pushConfig();
        await this.ensureAliases();
        if (running) return;
        const start = await run("docker", ["start", this.containerName]);
        if (start.code === 0 || /already in use/i.test(start.stderr)) return;
        // Container existe mas pode estar com config/versão antiga: recria.
        await run("docker", ["rm", "-f", "-v", this.containerName]);
      }
    }
    await this.createAndStart();
  }

  /**
   * Imagem do container que existe (null = não existe). Erro de leitura que não seja "não existe" sobe: decidir uma
   * troca sem saber a versão poderia migrar dados sem cópia.
   */
  async containerImage(): Promise<string | null> {
    const out = await run("docker", ["inspect", "-f", "{{.Config.Image}}", this.containerName]);
    if (out.code !== 0) {
      if (/no such (object|container)/i.test(out.stderr)) return null;
      throw new Error(`falha ao ler a versão de ${this.containerName}: ${out.stderr.trim()}`);
    }
    return out.stdout.trim();
  }

  /** Recusa mexer num container de outra versão (ver StalwartUpgradePendingError). */
  private async assertCurrentImage(): Promise<void> {
    const image = await this.containerImage();
    if (image !== null && image !== this.image) throw new StalwartUpgradePendingError(image);
  }

  /**
   * O config.toml DENTRO do container é o desta versão (dados em STALWART_DATA_DIR)? false = é de outra (pasta etc/
   * restaurada de um backup feito na v0.11: aponta os dados para /opt/stalwart-mail/data, e o servidor sobe vazio).
   * null = não dá para saber agora (container ausente, de outra imagem ou parado).
   */
  async configUsesCurrentLayout(): Promise<boolean | null> {
    let image: string | null;
    try {
      image = await this.containerImage();
    } catch {
      return null;
    }
    if (image !== this.image) return null;
    const out = await run("docker", ["exec", this.containerName, "cat", `${STALWART_ETC_DIR}/config.toml`]);
    if (out.code !== 0) return null;
    return out.stdout.includes(`path = "${STALWART_DATA_DIR}"`);
  }

  /**
   * O container precisa ser trocado de versão? `legacy` = roda a imagem antiga (linha 0.11): a troca migra os dados e
   * exige a cópia antes. null = já está na imagem fixada ou não existe.
   */
  async upgradeNeeded(): Promise<{ image: string; legacy: boolean } | null> {
    const image = await this.containerImage();
    if (image === null || image === this.image) return null;
    return { image, legacy: isLegacyStalwartImage(image) };
  }

  /**
   * Troca o container para a imagem fixada, se ele roda outra (ver upgrade.ts). Idempotente e uma por vez:
   *  1. baixa a imagem nova ANTES de parar qualquer coisa (sem internet, nada muda);
   *  2. imagem antiga (0.11): mede a pasta do Stalwart e o espaço livre com ele rodando; sem espaço, para aqui;
   *  3. para o container (SEMPRE, antes de copiar ou de remover), copia a pasta inteira (etc/ e data/) para o volume da
   *     cópia e confere; a cópia guardada antes só é aproveitada se for igual aos dados de agora; falhou → a cópia
   *     parcial é apagada e o container antigo volta a rodar;
   *  4. remove o container antigo (os dados ficam no volume nomeado) e cria o novo com o mesmo nome, redes, aliases,
   *     portas, teto de memória e etiquetas, já com a configuração nova. Falha antes de remover → o antigo volta a
   *     rodar (`swap_failed`). A migração dos dados roda na partida do novo.
   * `startOld`: num bloqueio, o antigo fica RODANDO mesmo que agora esteja parado — quem clicou em Iniciar quer o
   * e-mail no ar, e uma troca interrompida pode tê-lo deixado parado. Sem ela, fica como estava.
   * Quem chama espera a API responder (waitReady), reaplica o que a migração perde e guarda o resultado.
   */
  async upgradeIfNeeded(opts: { startOld?: boolean } = {}): Promise<StalwartUpgradeOutcome> {
    return withUpgradeLock(this.containerName, async () => {
      const backupVolume = this.backupVolume();
      const blocked = async (reason: UpgradeBlockReason, detail: string, restore: boolean): Promise<StalwartUpgradeOutcome> => {
        if (restore) await run("docker", ["start", this.containerName]);
        return { kind: "blocked", reason, detail, backupVolume };
      };
      const startOld = opts.startOld === true;
      let needed: Awaited<ReturnType<StalwartManager["upgradeNeeded"]>>;
      try {
        const image = await this.containerImage();
        if (image === null) return { kind: "missing" };
        if (image === this.image) return { kind: "current" };
        needed = { image, legacy: isLegacyStalwartImage(image) };
      } catch (err) {
        return blocked("inspect_failed", err instanceof Error ? err.message : String(err), startOld);
      }

      const wasRunning = (await run("docker", ["inspect", "-f", "{{.State.Running}}", this.containerName])).stdout.trim() === "true";
      // em qualquer bloqueio: o antigo fica rodando se estava rodando ou se foi pedido (Iniciar, troca interrompida)
      const restoreOld = wasRunning || startOld;
      const pulled = await this.ensureImage();
      if (pulled) return blocked("pull_failed", pulled, restoreOld);

      let copied: CopyResult | null = null;
      if (needed.legacy) {
        const backup = await this.backupLegacy(backupVolume, needed.image, restoreOld);
        if ("blocked" in backup) return { kind: "blocked", reason: backup.blocked, detail: backup.detail, backupVolume };
        copied = backup.copied;
      } else {
        await run("docker", ["stop", this.containerName], { timeoutMs: 120_000 });
      }

      // o antigo está parado e a cópia pronta: qualquer falha ANTES de removê-lo o religa (nada se perdeu)
      try {
        await this.ensureNetwork();
        await this.writeConfig();
        const rm = await run("docker", ["rm", "-f", "-v", this.containerName]);
        if (rm.code !== 0 && !/no such container/i.test(rm.stderr)) {
          throw new Error(`não deu para remover o container antigo ${this.containerName}: ${rm.stderr.trim()}`);
        }
      } catch (err) {
        return blocked("swap_failed", err instanceof Error ? err.message : String(err), restoreOld);
      }
      await this.createAndStart();
      return { kind: "upgraded", from: needed.image, backupVolume: needed.legacy ? backupVolume : null, copied };
    });
  }

  /** Volume da cópia do Stalwart antigo (derivado do volume de dados). */
  backupVolume(): string {
    return backupVolumeName(this.opts.dataVolume ?? PAAS_STALWART_VOLUME);
  }

  /**
   * A cópia do Stalwart antigo está completa (marca COPIA-COMPLETA no volume da cópia)? Não precisa do container (serve
   * quando ele foi removido). Qualquer erro (volume ausente, Docker com erro) = não está.
   */
  async backupComplete(): Promise<boolean> {
    // volume ausente: o `docker run -v` o criaria vazio (e sem as etiquetas do painel); confere antes
    if ((await run("docker", ["volume", "inspect", this.backupVolume()])).code !== 0) return false;
    const out = await run("docker", [
      "run", "--rm", "--network", "none",
      "-v", `${this.backupVolume()}:/copia:ro`,
      "--label", `${PAAS_LABEL_MANAGED}=true`,
      "--entrypoint", "sh",
      this.image,
      "-c", `test -f /copia/${BACKUP_MARKER}`,
    ]);
    return out.code === 0;
  }

  /** Garante a imagem fixada no daemon (baixa se faltar). Devolve o erro, ou null quando ela está lá. */
  private async ensureImage(): Promise<string | null> {
    const present = await run("docker", ["image", "inspect", "-f", "{{.Id}}", this.image]);
    if (present.code === 0) return null;
    const pull = await run("docker", ["pull", this.image], { timeoutMs: 15 * 60_000 });
    return pull.code === 0 ? null : `não deu para baixar a imagem nova: ${pull.stderr.trim() || "sem resposta do registro"}`;
  }

  /** Nome fixo do container auxiliar da cópia (um só por vez; o que sobrar de uma tentativa interrompida é removido). */
  private helperName(): string {
    return `${this.containerName}-copia`;
  }

  /**
   * Roda um script no container auxiliar: imagem nova (já baixada), sem rede, com a pasta do Stalwart antigo só para
   * leitura e o volume da cópia em /copia. Antes, remove um auxiliar que tenha sobrado (painel que caiu no meio: o
   * `docker run` morre com ele, o container não); depois de um prazo estourado, remove este (não fica copiando junto
   * com a tentativa seguinte).
   */
  private async runHelper(backupVolume: string, scriptArgs: string[], timeoutMs?: number) {
    await run("docker", ["rm", "-f", this.helperName()]);
    const out = await run(
      "docker",
      [
        "run", "--rm", "--name", this.helperName(), "--network", "none",
        "--volumes-from", `${this.containerName}:ro`,
        "-v", `${backupVolume}:/copia`,
        "--label", `${PAAS_LABEL_MANAGED}=true`,
        "--entrypoint", "sh",
        this.image,
        "-c",
        ...scriptArgs,
      ],
      timeoutMs === undefined ? undefined : { timeoutMs },
    );
    if (out.code !== 0) await run("docker", ["rm", "-f", this.helperName()]);
    return out;
  }

  /**
   * Cópia da pasta do Stalwart antigo antes da troca (ver upgrade.ts). Sempre para o servidor antigo antes; a cópia
   * guardada antes só é aproveitada se for igual aos dados de agora (o script confere). Devolve a contagem copiada, ou
   * o motivo de não seguir (o container antigo volta a rodar se `restoreOld`).
   */
  private async backupLegacy(
    backupVolume: string,
    legacyImage: string,
    restoreOld: boolean,
  ): Promise<{ copied: CopyResult } | { blocked: "no_space" | "copy_failed"; detail: string }> {
    const blocked = async (reason: "no_space" | "copy_failed", detail: string) => {
      if (restoreOld) await run("docker", ["start", this.containerName]);
      return { blocked: reason, detail };
    };
    const create = await run("docker", ["volume", "create", "--label", `${PAAS_LABEL_MANAGED}=true`, "--label", "paas.role=stalwart-backup", backupVolume]);
    if (create.code !== 0) return blocked("copy_failed", `não deu para criar o volume da cópia: ${create.stderr.trim()}`);

    const preflight = await this.runHelper(backupVolume, [PREFLIGHT_SCRIPT, "sh", STALWART_LEGACY_BASE_DIR], 10 * 60_000);
    const measured = preflight.code === 0 ? parsePreflight(preflight.stdout) : null;
    if (!measured) {
      return blocked("copy_failed", `não deu para medir os dados antes da cópia: ${preflight.stderr.trim() || "resposta inesperada"}`);
    }
    // a cópia guardada antes é apagada antes de copiar de novo: o espaço dela conta como disponível
    const needed = spaceNeeded(measured.bytes);
    if (measured.available + measured.existing < needed) {
      return blocked(
        "no_space",
        `a cópia precisa de ${formatBytes(needed)} livres (dados: ${formatBytes(measured.bytes)}) e há ${formatBytes(measured.available + measured.existing)}`,
      );
    }

    const stop = await run("docker", ["stop", this.containerName], { timeoutMs: 120_000 });
    if (stop.code !== 0) return blocked("copy_failed", `não deu para parar o servidor antigo para copiar: ${stop.stderr.trim()}`);
    const copy = await this.runHelper(backupVolume, [COPY_SCRIPT, "sh", STALWART_LEGACY_BASE_DIR, legacyImage], 60 * 60_000);
    const copied = copy.code === 0 ? parseCopyResult(copy.stdout) : null;
    if (copied) {
      // a marca é a última coisa gravada pelo script: relê para não trocar com uma cópia que não terminou
      const check = await this.runHelper(backupVolume, [`test -f /copia/${BACKUP_MARKER}`]);
      if (check.code === 0) return { copied };
    }
    const reason = (copy.stderr.trim() || copy.stdout.trim()).split("\n").pop() || "resposta inesperada";
    return blocked("copy_failed", reason);
  }

  /** Cria o container na imagem fixada (redes, aliases, portas, teto de memória), entrega a configuração e inicia. */
  private async createAndStart(): Promise<void> {
    const { ports } = this.opts;
    const create = await run("docker", [
      "create",
      "--name",
      this.containerName,
      "--restart",
      "unless-stopped",
      "--network",
      this.network,
      ...this.allAliases().flatMap((a) => ["--network-alias", a]),
      "-p",
      `${ports.smtp}:25`,
      "-p",
      `${ports.submission}:587`,
      "-p",
      `${ports.submissions}:465`,
      "-p",
      `${ports.imap}:143`,
      "-p",
      `${ports.imaps}:993`,
      // administração só no 127.0.0.1 do host (o Docker publica por cima do UFW): é para o túnel SSH ver o console e
      // para o painel fora de container (dev). Em container, o painel fala com ela pela paas-mail-admin; projetos e
      // webmail recebem 403 (server.http.allowed-endpoint, ver admin-access.ts)
      "-p",
      `127.0.0.1:${ports.http}:8080`,
      "-v",
      `${this.opts.dataVolume ?? PAAS_STALWART_VOLUME}:${STALWART_DATA_DIR}`,
      "--label",
      `${PAAS_LABEL_MANAGED}=true`,
      "--label",
      "paas.role=stalwart",
      // teto de memória: um ataque de "memória sem limite" derruba só o Stalwart (o Docker o reinicia), não a VPS
      ...memoryLimitArgs(this.memoryLimitMb()),
      // limite do log (json-file com rotação): vale ao criar; o Stalwart que já existe só ganha quando for recriado
      ...dockerLogArgs(),
      this.image,
    ]);
    if (create.code !== 0) {
      throw new Error(`falha ao criar ${this.containerName}: ${create.stderr}`);
    }
    // O Docker só aceita uma rede no create: a de e-mail, a do webmail e as dos projetos entram antes do start (a de um
    // projeto que falhar é tentada de novo na próxima rodada da manutenção do e-mail; o servidor sobe do mesmo jeito).
    await withNetworkLock(this.containerName, async () => {
      await this.connectWithAliases(this.mailNetwork);
      await this.connectWithAliases(this.webmailNetwork);
      await this.joinProjectNetworks();
    });
    await this.pushConfig();
    const start = await run("docker", ["start", this.containerName]);
    if (start.code !== 0) {
      throw new Error(`falha ao iniciar ${this.containerName}: ${start.stderr}`);
    }
  }

  private memoryLimitMb(): number | null {
    return this.opts.memoryLimitMb === undefined ? MAIL_MEMORY_LIMIT_DEFAULT_MB : this.opts.memoryLimitMb;
  }

  /**
   * Garante o teto de memória no container que já existe (instalação anterior ao teto, ou valor trocado no .env).
   * `docker update` vale na hora, com o container rodando ou parado, sem reiniciar e sem mexer nos dados.
   * Idempotente: só chama o update quando o teto atual é outro. Falha de leitura ou do update vira erro. Depois do
   * update relê: memória ainda 0 = kernel sem controle de memória ("unsupported"; quem chama não insiste).
   */
  async ensureMemoryLimit(): Promise<MemoryLimitOutcome> {
    const inspect = await run("docker", [
      "inspect",
      "-f",
      "{{.HostConfig.Memory}}|{{.HostConfig.MemorySwap}}",
      this.containerName,
    ]);
    if (inspect.code !== 0) {
      if (/no such (object|container)/i.test(inspect.stderr)) return "missing";
      throw new Error(`falha ao ler o limite de memória de ${this.containerName}: ${inspect.stderr.trim()}`);
    }
    const limitMb = this.memoryLimitMb();
    const plan = memoryLimitPlan(inspect.stdout, limitMb);
    if (plan === null) {
      throw new Error(`resposta inesperada ao ler o limite de memória de ${this.containerName}: ${inspect.stdout.trim()}`);
    }
    // "update" só sai com teto pedido (sem teto é "unchanged" ou "kept")
    if (plan !== "update") return plan;
    const update = await run("docker", ["update", ...memoryLimitArgs(limitMb), this.containerName]);
    if (update.code !== 0) {
      throw new Error(`falha ao aplicar o limite de memória em ${this.containerName}: ${update.stderr.trim()}`);
    }
    // kernel sem controle de memória: o Docker aceita o update, avisa e grava memória 0 (moby,
    // verifyPlatformContainerResources). Relê para não dizer "aplicado" sem teto nenhum.
    const after = await run("docker", ["inspect", "-f", "{{.HostConfig.Memory}}|{{.HostConfig.MemorySwap}}", this.containerName]);
    const reread = after.code === 0 ? parseMemoryInspect(after.stdout) : null;
    return reread?.memory === 0 ? "unsupported" : "applied";
  }

  private allAliases(): string[] {
    return [...new Set(["paas-stalwart", ...(this.opts.aliases ?? [])])];
  }

  /** Liga o container a `network` com todos os aliases (sem desconectar nada). */
  private async connectWithAliases(network: string): Promise<void> {
    const connect = await run("docker", [
      "network",
      "connect",
      ...this.allAliases().flatMap((a) => ["--alias", a]),
      network,
      this.containerName,
    ]);
    if (connect.code !== 0) {
      throw new Error(
        `falha ao conectar ${this.containerName} à rede ${network} com os aliases: ${connect.stderr.trim()}`,
      );
    }
  }

  /** Redes do container e os aliases de cada uma (null = container sem leitura). */
  private async networksOfContainer(): Promise<Record<string, { Aliases?: string[] | null }> | null> {
    const inspect = await run("docker", ["inspect", "-f", "{{json .NetworkSettings.Networks}}", this.containerName]);
    try {
      return JSON.parse(inspect.stdout.trim() || "{}") as Record<string, { Aliases?: string[] | null }>;
    } catch {
      return null;
    }
  }

  /**
   * Garante o container nas redes dele (administração, e-mail e webmail), em
   * cada rede de e-mail de projeto e com os aliases mail.<domínio> em todas
   * (devolve os erros das de projeto, que não param as outras). O Docker não
   * acrescenta alias a uma conexão existente: desconecta e reconecta com a
   * lista completa (segundos sem rede interna; as portas publicadas no host
   * não caem). Instalação antiga (só na paas-net dos projetos) entra nas
   * redes novas aqui; a saída da paas-net é leaveProjectNetwork, depois de o
   * webmail mudar de rede.
   */
  private async ensureAliases(): Promise<string[]> {
    return withNetworkLock(this.containerName, async () => {
      const networks = await this.networksOfContainer();
      for (const network of this.ownNetworks()) await this.ensureAliasesOn(network, networks);
      return this.joinProjectNetworks(networks);
    });
  }

  /** Liga (ou religa, se faltar alias) o container a `network` com todos os aliases. */
  private async ensureAliasesOn(network: string, networks: Record<string, { Aliases?: string[] | null }> | null): Promise<void> {
    const wanted = this.allAliases();
    const net = networks?.[network];
    const current = net ? (net.Aliases ?? []) : null;
    if (current && wanted.every((a) => current.includes(a) || a === this.containerName)) return;
    if (current) await run("docker", ["network", "disconnect", network, this.containerName]);
    await this.connectWithAliases(network);
  }

  /**
   * Redes de e-mail dos projetos (`paas-mail-<slug>`): as que têm a label do painel E o nome no formato (rede de
   * compose de projeto nenhum tem esse nome, e o compose de um projeto não pode declarar rede `paas-mail*`).
   */
  async projectNetworks(): Promise<string[]> {
    const ls = await run("docker", ["network", "ls", "--filter", `label=${PAAS_LABEL_MAIL_PROJECT}`, "--format", "{{.Name}}"]);
    if (ls.code !== 0) throw new Error(`falha ao listar as redes de e-mail dos projetos: ${ls.stderr.trim()}`);
    return [...new Set(ls.stdout.split("\n").map((l) => l.trim()).filter(isProjectMailNetworkName))].sort();
  }

  /**
   * Liga o Stalwart a todas as redes de e-mail de projeto, com os aliases. Uma que falhar não impede as outras:
   * devolve os erros (texto) para quem chama registrar; a próxima rodada tenta de novo.
   */
  private async joinProjectNetworks(known?: Record<string, { Aliases?: string[] | null }> | null): Promise<string[]> {
    let names: string[];
    try {
      names = await this.projectNetworks();
    } catch (err) {
      return [err instanceof Error ? err.message : String(err)];
    }
    const errors: string[] = [];
    if (names.length === 0) return errors;
    const networks = known === undefined ? await this.networksOfContainer() : known;
    for (const network of names) {
      try {
        await this.ensureAliasesOn(network, networks);
      } catch (err) {
        errors.push(err instanceof Error ? err.message : String(err));
      }
    }
    return errors;
  }

  /**
   * Liga o Stalwart à rede de e-mail de UM projeto (deploy do projeto ou migração), com os aliases. Idempotente.
   * Container que não existe: nada a fazer (o start() o liga a todas as redes de projeto quando o criar).
   */
  async connectProjectNetwork(network: string): Promise<void> {
    if (!isProjectMailNetworkName(network)) throw new Error(`rede de e-mail de projeto inválida: ${network}`);
    await withNetworkLock(this.containerName, async () => {
      const exists = await run("docker", ["inspect", "-f", "{{.State.Running}}", this.containerName]);
      if (exists.code !== 0) return;
      await this.ensureAliasesOn(network, await this.networksOfContainer());
    });
  }

  /**
   * Migração de instalação antiga e conferência periódica, sem recriar nem
   * reiniciar o container: cria as redes do Stalwart e o liga a elas e a cada
   * rede de e-mail de projeto, com os aliases. Container que não existe: nada
   * a fazer (o start() já o cria certo). Devolve os erros das redes de projeto
   * que não deram certo agora (as do próprio Stalwart lançam).
   */
  async joinMailNetworks(): Promise<string[]> {
    const exists = await run("docker", ["inspect", "-f", "{{.State.Running}}", this.containerName]);
    if (exists.code !== 0) return [];
    await this.ensureNetwork();
    return this.ensureAliases();
  }

  /**
   * Tira o Stalwart da rede dos projetos (paas-net). Os projetos hospedados
   * não alcançam a administração do e-mail; o SMTP chega a cada um pela rede
   * de e-mail só dele, e só aos que têm e-mail habilitado (A4).
   */
  async leaveProjectNetwork(): Promise<void> {
    const networks = await this.networksOfContainer();
    if (!networks || !Object.prototype.hasOwnProperty.call(networks, PAAS_NETWORK)) return;
    const out = await run("docker", ["network", "disconnect", PAAS_NETWORK, this.containerName]);
    if (out.code !== 0 && !/is not connected/i.test(out.stderr)) {
      throw new Error(`falha ao tirar ${this.containerName} da rede ${PAAS_NETWORK}: ${out.stderr.trim()}`);
    }
  }

  /**
   * Lê no Docker quem pode usar a administração HTTP: a sub-rede da paas-mail-admin e o gateway dela e da paas-mail
   * (porta publicada em 127.0.0.1 do host). Garante as redes do Stalwart antes (idempotente). `transient` = o Docker
   * não respondeu agora (quem chama mantém o que já sabia); `unsafe` = restringir trancaria o painel (fica aberto).
   */
  async resolveAdminAccess(panelContainer: string): Promise<AdminAccessDecision | { transient: string }> {
    await this.ensureNetwork();
    const networksOf = async (container: string): Promise<string[] | null> => {
      const out = await run("docker", ["inspect", "-f", "{{json .NetworkSettings.Networks}}", container]);
      if (out.code !== 0) return null;
      try {
        const parsed = JSON.parse(out.stdout.trim()) as unknown;
        return parsed && typeof parsed === "object" ? Object.keys(parsed) : null;
      } catch {
        return null;
      }
    };
    const stalwartNetworks = await networksOf(this.containerName);
    if (!stalwartNetworks) return { transient: `não consegui ler as redes de ${this.containerName}` };
    const panelNetworks = await networksOf(panelContainer);
    if (!panelNetworks) return { transient: `não consegui ler as redes de ${panelContainer}` };
    const ipam = async (network: string): Promise<IpamEntry[] | null> => {
      const out = await run("docker", ["network", "inspect", "-f", "{{json .IPAM.Config}}", network]);
      return out.code === 0 ? parseIpamConfig(out.stdout) : null;
    };
    const adminIpam = await ipam(this.network);
    const mailIpam = await ipam(this.mailNetwork);
    if (!adminIpam || !mailIpam) return { transient: "não consegui ler a sub-rede das redes do servidor de e-mail" };
    return decideAdminAccess({
      adminNetwork: this.network,
      stalwartNetworks,
      panelNetworks,
      adminIpam,
      gatewayIpams: [adminIpam, mailIpam],
    });
  }

  /**
   * Liga outro container (o do painel) à rede da ADMINISTRAÇÃO do Stalwart —
   * de dentro dele é por ela que a API e o TLS do servidor de e-mail são
   * alcançados. É uma rede só dos dois: nenhum projeto entra nela.
   */
  async connectContainer(container: string): Promise<void> {
    const inspect = await run("docker", ["inspect", "-f", "{{json .NetworkSettings.Networks}}", container]);
    if (inspect.code === 0) {
      try {
        const networks = JSON.parse(inspect.stdout.trim() || "{}") as Record<string, unknown>;
        if (Object.prototype.hasOwnProperty.call(networks, this.network)) return;
      } catch {
        // saída inesperada: tenta conectar
      }
    }
    const connect = await run("docker", ["network", "connect", this.network, container]);
    if (connect.code !== 0) {
      throw new Error(`falha ao conectar ${container} à rede ${this.network}: ${connect.stderr.trim()}`);
    }
  }

  /**
   * Instala os certificados atuais no container que está rodando.
   *
   * Comportamento conferido no Stalwart v0.11.8 real (01/10/2026):
   *  - `GET /api/reload/certificate` relê os ARQUIVOS das seções que já
   *    existiam (o `%{file:...}%` é avaliado de novo): troca o certificado
   *    renovado sem derrubar conexão nenhuma;
   *  - nem ele nem `GET /api/reload` releem o config.toml local: uma seção
   *    [certificate.*] nova (primeiro certificado de um domínio) ou outro
   *    `server.hostname` só valem depois de reiniciar o container.
   * `restart: true` cobre o segundo caso; no primeiro, se a API falhar, o
   * container é reiniciado do mesmo jeito (o certificado novo precisa valer).
   */
  async applyTls(opts: { restart: boolean }): Promise<"reloaded" | "restarted"> {
    await this.assertCurrentImage();
    await this.pushConfig();
    await this.ensureAliases();
    if (!opts.restart && (await this.reloadCertificates())) return "reloaded";
    const restart = await run("docker", ["restart", this.containerName], { timeoutMs: 60_000 });
    if (restart.code !== 0) {
      throw new Error(`falha ao reiniciar ${this.containerName}: ${restart.stderr.trim()}`);
    }
    return "restarted";
  }

  private async reloadCertificates(): Promise<boolean> {
    try {
      const auth = Buffer.from(`admin:${this.opts.adminSecret}`).toString("base64");
      const res = await fetch(`${this.apiBaseUrl()}/api/reload/certificate`, {
        headers: { Authorization: `Basic ${auth}` },
        signal: AbortSignal.timeout(10_000),
      });
      return res.ok;
    } catch {
      return false;
    }
  }

  async stop(): Promise<void> {
    const stop = await run("docker", ["stop", this.containerName], { timeoutMs: 60_000 });
    if (stop.code !== 0 && !/no such container/i.test(stop.stderr)) {
      throw new Error(`falha ao parar ${this.containerName}: ${stop.stderr}`);
    }
  }

  /** Espera a API HTTP do Stalwart responder (pós-start). */
  async waitReady(timeoutMs = 60_000): Promise<void> {
    const deadline = Date.now() + timeoutMs;
    let lastError = "sem resposta";
    while (Date.now() < deadline) {
      try {
        const res = await fetch(`${this.apiBaseUrl()}/api/principal?limit=1`, {
          signal: AbortSignal.timeout(3_000),
        });
        // 401 = API no ar aguardando auth; 403 = no ar, barrado pela regra de rede da administração; 200 = ok
        if (res.status === 200 || res.status === 401 || res.status === 403) return;
        lastError = `HTTP ${res.status}`;
      } catch (err) {
        lastError = err instanceof Error ? err.message : String(err);
      }
      await new Promise((r) => setTimeout(r, 1_500));
    }
    throw new Error(`Stalwart não respondeu em ${this.apiBaseUrl()} após ${Math.round(timeoutMs / 1000)}s (${lastError}).`);
  }
}

/**
 * Seções [certificate.<id>] lidas de arquivo (sintaxe `%{file:...}%`,
 * conferida no Stalwart v0.11.8 real). O Stalwart escolhe o certificado pelo
 * nome pedido na conexão (SNI), a partir dos nomes do próprio certificado; o
 * marcado `default` atende quem não manda SNI — o do hostname do servidor.
 */
function certificateSections(hostname: string, hosts: string[]): string[] {
  if (hosts.length === 0) {
    return [
      "# Sem certificado emitido ainda: o Stalwart gera um autoassinado. O painel",
      "# instala o certificado de mail.<domínio> assim que o Caddy o emitir.",
      "",
    ];
  }
  const defaultHost = hosts.includes(hostname) ? hostname : hosts[0];
  return hosts.flatMap((host) => {
    const id = certificateId(host);
    return [
      `[certificate.${id}]`,
      `cert = "%{file:${STALWART_CERTS_DIR}/${id}.crt}%"`,
      `private-key = "%{file:${STALWART_CERTS_DIR}/${id}.key}%"`,
      ...(host === defaultHost ? ["default = true"] : []),
      "",
    ];
  });
}

/**
 * Aviso de envio (MTA hook do Stalwart, estágio `data`): a cada mensagem
 * submetida com login, o Stalwart faz um POST com envelope, cabeçalhos e
 * conteúdo para `url` (rede interna do Docker, nunca pública), com o segredo
 * no cabeçalho Authorization. Conferido na v0.11.8 real:
 *  - `enable` só é verdadeiro com `authenticated_as` preenchido: e-mail
 *    recebido de fora (porta 25 sem login) NUNCA é mandado ao painel;
 *  - `tempfail-on-error = false`: se o painel estiver fora do ar, lento ou
 *    recusar, o Stalwart aceita a mensagem do mesmo jeito (o envio nunca
 *    depende do registro); painel parado = recusa de conexão imediata (~0 ms);
 *    painel travado = no máximo `timeout` a mais naquela submissão.
 */
export interface SendHookConfig {
  /** Ex.: http://tws-panel:9100/mail-hook/send */
  url: string;
  /** Segredo compartilhado (hex), enviado como `Authorization: Bearer`. */
  secret: string;
}

const SEND_HOOK_URL = /^http:\/\/[a-z0-9]([a-z0-9.-]*[a-z0-9])?:\d{2,5}\/[A-Za-z0-9/_-]*$/;
const SEND_HOOK_SECRET = /^[0-9a-f]{32,128}$/;
/** Tempo máximo que o Stalwart espera o painel responder ao aviso. */
export const SEND_HOOK_TIMEOUT = "2s";

export interface RenderConfigOptions {
  /** `report.domain` (ver StalwartManagerOptions.reportDomain). */
  reportDomain?: string | null;
  /** Aviso de envio ao painel; ausente/null = sem captura. */
  sendHook?: SendHookConfig | null;
  /** Quem pode usar a administração HTTP; ausente/null = qualquer rede (ver admin-access.ts). */
  adminAccess?: StalwartAdminAccess | null;
}

function sendHookSection(hook: SendHookConfig | null | undefined): string[] {
  if (!hook) return [];
  // Nada de texto livre na configuração: endereço e segredo têm formato fixo.
  if (!SEND_HOOK_URL.test(hook.url)) throw new Error("endereço do aviso de envio inválido");
  if (!SEND_HOOK_SECRET.test(hook.secret)) throw new Error("segredo do aviso de envio inválido");
  return [
    '[session.hook."paas-send-log"]',
    'enable = [{if = "!is_empty(authenticated_as)", then = true}, {else = false}]',
    `url = "${hook.url}"`,
    `timeout = "${SEND_HOOK_TIMEOUT}"`,
    'stages = ["data"]',
    `headers = ["Authorization: Bearer ${hook.secret}"]`,
    "",
    '[session.hook."paas-send-log".options]',
    "tempfail-on-error = false",
    "max-response-size = 4096",
    "",
  ];
}

/**
 * Chaves de entregabilidade (conferidas no código das tags v0.11.8 e v0.15.5 do
 * Stalwart, em crates/common/src/config):
 *  - `session.data.add-headers.message-id` / `.date` (smtp/session.rs): o
 *    padrão é `local_port == 25`, ou seja, só a porta 25 completava esses
 *    cabeçalhos — e os projetos enviam por 465/587. `true` faz o servidor
 *    acrescentar quando a mensagem chega sem eles (nunca troca o que veio);
 *  - saída só por IPv4: o SPF do checklist só tem `ip4:` e não há PTR IPv6, e
 *    sair por IPv6 seria recusa certa no Gmail. Na v0.11 era
 *    `queue.outbound.ip-strategy`; a v0.13 trocou a fila por estratégias
 *    (UPGRADING/v0_13.md) e a escolha passou para a rota de entrega
 *    (`queue.route.<id>.ip-lookup`, smtp/queue.rs). Ver outboundRoute();
 *  - `report.domain` (network.rs): texto simples; o padrão é o domínio
 *    registrável do hostname (mail.envio.exemplo.com.br → exemplo.com.br),
 *    que não tem a chave DKIM `rsa-<domínio>` nem o SPF desta VPS. Os avisos
 *    de entrega (MAILER-DAEMON@) e os relatórios saem desse domínio e são
 *    assinados com `rsa-` + ele (report.dsn.sign, smtp/queue.rs).
 * Ficam antes da primeira seção `[..]`: depois dela, o TOML as poria dentro.
 */
function deliverabilityKeys(opts: RenderConfigOptions): string[] {
  return [
    "session.data.add-headers.message-id = true",
    "session.data.add-headers.date = true",
    `queue.strategy.route = [{if = "is_local_domain('*', rcpt_domain)", then = "'${LOCAL_ROUTE}'"}, {else = "'${MX_ROUTE}'"}]`,
    ...(opts.reportDomain ? [`report.domain = "${opts.reportDomain}"`] : []),
  ];
}

/** Rotas de entrega do painel (nomes próprios: as padrão `local`/`mx` vêm do banco e a 1ª partida as regrava). */
const LOCAL_ROUTE = "paas-local";
const MX_ROUTE = "paas-mx";

/**
 * Rotas usadas por `queue.strategy.route` (v0.15.5, crates/common/src/config/smtp/queue.rs → parse_route): entrega
 * local para os domínios do próprio servidor e pelo MX para o resto, só por IPv4 (`ip-lookup = "ipv4_only"`), com os
 * mesmos limites do padrão (5 MX, 2 IPs por host). Nomes próprios de propósito: as rotas padrão `local` e `mx` ficam no
 * banco do Stalwart e, na primeira partida de uma instalação nova, os valores padrão delas (DEFAULT_SETTINGS em
 * manager/boot.rs, `ip-lookup = "ipv4_then_ipv6"`) passam por cima do config.toml até reiniciar.
 */
function outboundRoute(): string[] {
  return [
    `[queue.route.${LOCAL_ROUTE}]`,
    'type = "local"',
    "",
    `[queue.route.${MX_ROUTE}]`,
    'type = "mx"',
    'ip-lookup = "ipv4_only"',
    "limits.mx = 5",
    "limits.multihomed = 2",
    "",
  ];
}

/**
 * Regras do filtro de spam fixadas na v2.0.5 (a última da linha 2.x, a que a v0.15.5 aceita: o arquivo traz
 * `version.server = "0.11.0"`). Sem isto, o Stalwart baixa `releases/latest` do repositório stalwartlabs/spam-filter
 * (manager/mod.rs → DEFAULT_SPAMFILTER_URL), que hoje é a linha 3.x, feita para a 1.x e sem o arquivo spam-filter.toml:
 * a instalação nova subiria sem regras e com erro no registro. `spam-filter.resource` é lido antes do padrão
 * (ConfigManager.fetch_resource) e `spam-filter.auto-update = false` impede a troca sozinha na partida.
 */
export const SPAM_FILTER_RULES_URL = "https://github.com/stalwartlabs/spam-filter/releases/download/v2.0.5/spam-filter.toml";

function spamFilterKeys(): string[] {
  return [`spam-filter.resource = "${SPAM_FILTER_RULES_URL}"`, "spam-filter.auto-update = false"];
}

/**
 * Impressão digital da configuração que o Stalwart lê ao iniciar (sem o
 * segredo do administrador, que não muda). O painel guarda a da última vez
 * que reiniciou o servidor: se a versão nova do painel gerar outra (chave
 * nova, outro report.domain), a sincronização reinicia o Stalwart uma vez —
 * o reload dele não relê o config.toml (conferido na v0.11.8 real).
 */
export function stalwartConfigFingerprint(input: {
  hostname: string;
  certificateHosts: string[];
  reportDomain?: string | null;
  sendHook?: SendHookConfig | null;
  adminAccess?: StalwartAdminAccess | null;
}): string {
  const toml = renderConfigToml(input.hostname, "", input.certificateHosts, {
    reportDomain: input.reportDomain ?? null,
    sendHook: input.sendHook ?? null,
    adminAccess: input.adminAccess ? normalizeAdminAccess(input.adminAccess) : null,
  });
  return createHash("sha256").update(toml).digest("hex");
}

/** Config TOML mínimo e determinístico (bootstrap sem wizard). */
export function renderConfigToml(
  hostname: string,
  adminSecret: string,
  certificateHosts: string[] = [],
  opts: RenderConfigOptions = {},
): string {
  return [
    "# Gerado pelo painel PaaS — não editar manualmente.",
    `server.hostname = "${hostname}"`,
    ...deliverabilityKeys(opts),
    // O remetente da mensagem é a própria caixa (envelope e cabeçalho; ver sender-policy.ts). Sempre presente:
    // a impressão digital muda e as instalações existentes reiniciam o Stalwart uma vez para aplicar.
    ...senderPolicyKeys(),
    ...spamFilterKeys(),
    "",
    "[server.listener.smtp]",
    'bind = ["[::]:25"]',
    'protocol = "smtp"',
    "",
    "[server.listener.submission]",
    'bind = ["[::]:587"]',
    'protocol = "smtp"',
    "",
    "[server.listener.submissions]",
    'bind = ["[::]:465"]',
    'protocol = "smtp"',
    "tls.implicit = true",
    "",
    "[server.listener.imap]",
    'bind = ["[::]:143"]',
    'protocol = "imap"',
    "",
    "[server.listener.imaptls]",
    'bind = ["[::]:993"]',
    'protocol = "imap"',
    "tls.implicit = true",
    "",
    "[server.listener.http]",
    'bind = ["[::]:8080"]',
    'protocol = "http"',
    "",
    ...adminAccessSection(opts.adminAccess ? normalizeAdminAccess(opts.adminAccess) : null),
    ...certificateSections(hostname, certificateHosts),
    "[authentication.fallback-admin]",
    'user = "admin"',
    `secret = "${adminSecret}"`,
    "",
    ...outboundRoute(),
    "[storage]",
    'data = "rocksdb"',
    'fts = "rocksdb"',
    'blob = "rocksdb"',
    'lookup = "rocksdb"',
    'directory = "internal"',
    "",
    "[directory.internal]",
    'type = "internal"',
    'store = "rocksdb"',
    "",
    "[store.rocksdb]",
    'type = "rocksdb"',
    `path = "${STALWART_DATA_DIR}"`,
    'compression = "lz4"',
    "",
    "[tracer.stdout]",
    'type = "stdout"',
    'level = "info"',
    "ansi = false",
    "enable = true",
    "",
    ...senderPolicySection(),
    ...sendHookSection(opts.sendHook),
  ].join("\n");
}
