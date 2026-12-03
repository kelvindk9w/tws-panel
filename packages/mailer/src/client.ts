/**
 * client.ts — cliente da API REST de gerenciamento do Stalwart (linha v0.11).
 *
 * Endpoints usados (verificados contra o código-fonte v0.11.8):
 *  - POST   /api/principal          cria domínio ({"type":"domain"}) ou caixa
 *                                   ({"type":"individual", roles:["user"]} — o
 *                                   papel "user" é obrigatório p/ SMTP/IMAP)
 *  - GET    /api/principal?type=... lista
 *  - DELETE /api/principal/{nome}   remove
 *  - POST   /api/dkim               gera par de chaves ({"algorithm":"Rsa"} → RSA 2048)
 *  - GET    /api/dkim/{id}          chave pública (base64 do parâmetro p=)
 *  - GET    /api/queue/messages?values=1&text=…
 *                                   fila de saída, com o estado de cada
 *                                   destinatário (formato em delivery-status.ts)
 *  - GET    /api/queue/messages?values=1&limit=N   fila inteira (página Envios)
 *  - PATCH  /api/queue/messages/{id}  tenta de novo agora (ver retryQueuedMessage)
 *  - DELETE /api/queue/messages/{id}  tira da fila (cancela)
 * Auth: HTTP Basic com o fallback-admin (admin:<secret>).
 */
import { isIP } from "node:net";
import { DKIM_SELECTOR } from "@paas/core";
import type { QueuedMessage } from "./delivery-status.js";
import { isQueueId, parseQueueResponse, type QueueMessageRaw } from "./queue-view.js";

export class StalwartApiError extends Error {
  constructor(
    public readonly status: number,
    message: string,
  ) {
    super(message);
    this.name = "StalwartApiError";
  }
}

/** O que o painel guarda de um principal do Stalwart: nunca senhas. */
export interface StalwartPrincipalSummary {
  name: string;
  emails: string[];
  /** Nome de exibição (campo `description` do principal); ausente = sem nome. */
  description?: string;
}

function assertIp(ip: string): void {
  if (!isIP(ip)) throw new StalwartApiError(400, `IP inválido: ${JSON.stringify(ip)}`);
}

interface ApiEnvelope {
  data?: unknown;
  status?: number;
  title?: string;
  detail?: string;
}

/** Páginas lidas por listPrincipals (500 por página): acima de PRINCIPAL_LIST_MAX a lista vem cortada. */
const PRINCIPAL_LIST_PAGES = 40;
export const PRINCIPAL_LIST_MAX = PRINCIPAL_LIST_PAGES * 500;

/** Cara de hash (crypt "$6$", "$argon2id$", "$app$"; "{SHA}"): não dá para comparar com a senha em texto. */
const HASHED_SECRET_RE = /^(\$[0-9a-z]+\$|\{[A-Za-z0-9-]+\})/;

/**
 * Entradas do mesmo campo `secrets` que NÃO são a senha principal: senhas de app ("$app$…") e o segredo da
 * verificação em duas etapas ("otpauth://…"). Não entram na comparação e são preservadas ao trocar a senha.
 */
const EXTRA_SECRET_RE = /^(\$app\$|otpauth:\/\/)/;

type PrincipalEnvelope = { data?: { secrets?: string | string[] } | null; error?: string };

function parseEnvelope(text: string): PrincipalEnvelope | null {
  try {
    return JSON.parse(text) as PrincipalEnvelope | null;
  } catch {
    return null; // resposta sem corpo JSON: não dá para comparar
  }
}

export class StalwartClient {
  private readonly authHeader: string;

  constructor(
    private readonly baseUrl: string,
    user: string,
    secret: string,
  ) {
    this.authHeader = `Basic ${Buffer.from(`${user}:${secret}`).toString("base64")}`;
  }

  /** Chamada crua: devolve o corpo como texto (erros já viram StalwartApiError). */
  private async call(method: string, path: string, body?: unknown): Promise<string> {
    let res: Response;
    try {
      res = await fetch(`${this.baseUrl}/api${path}`, {
        method,
        headers: {
          authorization: this.authHeader,
          ...(body !== undefined ? { "content-type": "application/json" } : {}),
        },
        body: body !== undefined ? JSON.stringify(body) : undefined,
        signal: AbortSignal.timeout(15_000),
      });
    } catch (err) {
      throw new StalwartApiError(
        0,
        `Sem conexão com o Stalwart (${err instanceof Error ? err.message : String(err)}).`,
      );
    }

    const text = await res.text().catch(() => "");
    if (!res.ok) {
      let payload: ApiEnvelope | null = null;
      try {
        payload = JSON.parse(text) as ApiEnvelope;
      } catch {
        // resposta sem corpo JSON
      }
      const detail = payload?.detail ?? payload?.title ?? `HTTP ${res.status}`;
      throw new StalwartApiError(res.status, `Stalwart: ${detail}`);
    }
    return text;
  }

  private async request(
    method: string,
    path: string,
    body?: unknown,
  ): Promise<unknown> {
    const text = await this.call(method, path, body);
    try {
      return (JSON.parse(text) as ApiEnvelope | null)?.data;
    } catch {
      // resposta sem corpo JSON
      return undefined;
    }
  }

  // -------------------------------------------------------------------------
  // Domínios
  // -------------------------------------------------------------------------

  async createDomain(domain: string): Promise<void> {
    await this.request("POST", "/principal", { type: "domain", name: domain });
  }

  async deleteDomain(domain: string): Promise<void> {
    await this.request("DELETE", `/principal/${encodeURIComponent(domain)}`);
  }

  /** Gera o par DKIM RSA 2048 no servidor. Idempotente por domínio. */
  async createDkimSignature(domain: string, selector = DKIM_SELECTOR): Promise<string> {
    const id = `rsa-${domain}`;
    try {
      await this.request("POST", "/dkim", { algorithm: "Rsa", domain, selector, id });
    } catch (err) {
      // Já existe (ex.: domínio recriado) — segue com a chave existente.
      if (!(err instanceof StalwartApiError && err.status === 400)) throw err;
    }
    return id;
  }

  /** Chave pública DKIM em base64 (valor do parâmetro p= do TXT). */
  async getDkimPublicKey(signatureId: string): Promise<string> {
    const data = await this.request("GET", `/dkim/${encodeURIComponent(signatureId)}`);
    if (typeof data !== "string" || data.length < 100) {
      throw new StalwartApiError(500, "Stalwart retornou uma chave DKIM inválida.");
    }
    return data;
  }

  /**
   * Como getDkimPublicKey, mas devolve null quando o Stalwart diz que a
   * assinatura NÃO existe (404, ou resposta sem chave). Qualquer outra falha
   * (401, rede, 5xx) sobe: quem lê não deve criar uma chave por causa dela.
   */
  async findDkimPublicKey(signatureId: string): Promise<string | null> {
    let text: string;
    try {
      text = await this.call("GET", `/dkim/${encodeURIComponent(signatureId)}`);
    } catch (err) {
      if (err instanceof StalwartApiError && err.status === 404) return null;
      throw err;
    }
    let data: unknown;
    try {
      data = (JSON.parse(text) as ApiEnvelope | null)?.data;
    } catch {
      data = undefined;
    }
    if (data === undefined || data === null) return null;
    if (typeof data !== "string" || data.length < 100) {
      throw new StalwartApiError(500, "Stalwart retornou uma chave DKIM inválida.");
    }
    return data;
  }

  // -------------------------------------------------------------------------
  // Caixas (principals "individual")
  // -------------------------------------------------------------------------

  async createMailbox(
    email: string,
    password: string,
    extraEmails: string[] = [],
    displayName?: string,
  ): Promise<void> {
    await this.request("POST", "/principal", {
      type: "individual",
      name: email,
      secrets: [password],
      emails: [email, ...extraEmails],
      // nome de exibição: campo `description` do principal (sempre dentro do JSON)
      ...(displayName ? { description: displayName } : {}),
      quota: 0,
      // Sem o papel "user" o Stalwart autentica mas nega SMTP/IMAP
      // ("Your account is not authorized to use this service").
      roles: ["user"],
    });
  }

  /** Troca a senha da caixa (PATCH set secrets). */
  async setMailboxPassword(email: string, password: string): Promise<void> {
    await this.request("PATCH", `/principal/${encodeURIComponent(email)}`, [
      { action: "set", field: "secrets", value: [password] },
    ]);
  }

  /**
   * Nome de exibição da caixa (PATCH set description). Só esse campo: senha,
   * 2FA, senhas de app, aliases e mensagens não são tocados. Vazio remove o nome.
   */
  async setMailboxDisplayName(email: string, displayName: string): Promise<void> {
    await this.request("PATCH", `/principal/${encodeURIComponent(email)}`, [
      { action: "set", field: "description", value: displayName },
    ]);
  }

  /**
   * Troca SÓ a senha principal da caixa: as senhas de app ("$app$…") e o 2FA ("otpauth://…") que estão no mesmo
   * campo são preservadas. Se não for possível ler o que a caixa tem, falha sem trocar nada (trocar às cegas
   * apagaria o 2FA e as senhas de app).
   */
  async setMailboxMainPassword(email: string, password: string): Promise<void> {
    const envelope = parseEnvelope(await this.call("GET", `/principal/${encodeURIComponent(email)}`));
    if (envelope?.error === "notFound") throw new StalwartApiError(404, "Stalwart: caixa não encontrada.");
    const raw = envelope?.data?.secrets;
    const all = typeof raw === "string" ? [raw] : Array.isArray(raw) ? raw : [];
    const extras = all.filter((s) => EXTRA_SECRET_RE.test(s));
    await this.request("PATCH", `/principal/${encodeURIComponent(email)}`, [
      { action: "set", field: "secrets", value: [password, ...extras] },
    ]);
  }

  /**
   * Endereço extra da caixa (alias). O Stalwart só deixa a caixa autenticada
   * enviar como endereços que são dela — é assim que o projeto envia como
   * "nao-responda@" usando a caixa técnica.
   */
  async addMailboxAlias(email: string, alias: string): Promise<void> {
    await this.request("PATCH", `/principal/${encodeURIComponent(email)}`, [
      { action: "addItem", field: "emails", value: alias },
    ]);
  }

  /**
   * Endereços da caixa (o principal e os aliases), em minúsculas. O Stalwart
   * devolve `emails` como lista ou, com um endereço só, como texto.
   */
  async mailboxEmails(email: string): Promise<string[]> {
    const data = (await this.request("GET", `/principal/${encodeURIComponent(email)}`)) as {
      emails?: string | string[];
    } | null;
    const emails = data?.emails;
    const list = typeof emails === "string" ? [emails] : Array.isArray(emails) ? emails : [];
    return list.map((e) => e.toLowerCase());
  }

  /**
   * A senha guardada pelo painel é a que a caixa tem no Stalwart? A comparação é feita aqui, em memória: a senha
   * que o servidor devolve nunca sai deste método. `true`/`false` quando o servidor devolve a senha em texto
   * (v0.11.8); `null` quando não dá para comparar (sem o campo, lista vazia ou só hash). Erro HTTP sobe, e caixa inexistente (HTTP 200 com `error: "notFound"`, formato do v0.11.8) sobe como StalwartApiError 404.
   */
  async mailboxPasswordMatches(email: string, password: string): Promise<boolean | null> {
    const text = await this.call("GET", `/principal/${encodeURIComponent(email)}`);
    const envelope = parseEnvelope(text);
    // v0.11.8: caixa inexistente responde HTTP 200 com {"error":"notFound","item":"..."}
    if (envelope?.error === "notFound") throw new StalwartApiError(404, "Stalwart: caixa não encontrada.");
    const raw = envelope?.data?.secrets;
    const all = typeof raw === "string" ? [raw] : Array.isArray(raw) ? raw : [];
    // senha de app e 2FA ficam no mesmo campo, mas não são a senha da caixa: ignora-as, senão uma senha
    // ERRADA virava "não deu para conferir"
    const secrets = all.filter((s) => !EXTRA_SECRET_RE.test(s));
    if (secrets.includes(password)) return true;
    if (secrets.length === 0 || secrets.some((s) => HASHED_SECRET_RE.test(s))) return null;
    return false;
  }

  async removeMailboxAlias(email: string, alias: string): Promise<void> {
    await this.request("PATCH", `/principal/${encodeURIComponent(email)}`, [
      { action: "removeItem", field: "emails", value: alias },
    ]);
  }

  async deleteMailbox(email: string): Promise<void> {
    await this.request("DELETE", `/principal/${encodeURIComponent(email)}`);
  }

  /** Lista endereços de e-mail de principals "individual" de um domínio. */
  async listMailboxes(domain: string): Promise<string[]> {
    const data = (await this.request(
      "GET",
      `/principal?type=individual&filter=${encodeURIComponent(`@${domain}`)}&limit=1000`,
    )) as { items?: Array<{ name?: string }> } | null;
    return (data?.items ?? [])
      .map((item) => item.name ?? "")
      .filter((name) => name.endsWith(`@${domain}`));
  }

  /**
   * Domínios ou caixas que o Stalwart tem (GET /api/principal?type=…), para o
   * painel cadastrar o que veio de um backup. Devolve só nome e endereços: a
   * resposta traz `secrets` (hash/senhas da caixa) e o resto, que NUNCA sai
   * daqui — cada item é montado campo a campo.
   */
  async listPrincipals(type: "domain" | "individual"): Promise<StalwartPrincipalSummary[]> {
    return (await this.listPrincipalsChecked(type)).items;
  }

  /** Como listPrincipals, e diz se havia MAIS que PRINCIPAL_LIST_MAX (a página seguinte ao teto não veio vazia). */
  async listPrincipalsChecked(type: "domain" | "individual"): Promise<{ items: StalwartPrincipalSummary[]; truncated: boolean }> {
    const limit = 500;
    const out: StalwartPrincipalSummary[] = [];
    for (let page = 1; page <= PRINCIPAL_LIST_PAGES + 1; page += 1) {
      const data = (await this.request("GET", `/principal?type=${type}&limit=${limit}&page=${page}`)) as {
        items?: unknown[];
      } | null;
      const items = Array.isArray(data?.items) ? data!.items : [];
      if (page > PRINCIPAL_LIST_PAGES) return { items: out, truncated: items.length > 0 };
      for (const item of items) {
        const raw = typeof item === "string" ? { name: item } : (item as { name?: unknown; emails?: unknown; description?: unknown } | null);
        const name = typeof raw?.name === "string" ? raw.name.trim().toLowerCase() : "";
        if (!name) continue;
        const emails = (raw as { emails?: unknown }).emails;
        const list = typeof emails === "string" ? [emails] : Array.isArray(emails) ? emails : [];
        const description = (raw as { description?: unknown }).description;
        out.push({
          name,
          emails: list.filter((e): e is string => typeof e === "string").map((e) => e.toLowerCase()),
          ...(typeof description === "string" && description.trim() ? { description: description.trim() } : {}),
        });
      }
      if (items.length < limit) break;
    }
    return { items: out, truncated: false };
  }

  // -------------------------------------------------------------------------
  // IP isento do bloqueio automático (webmail)
  // -------------------------------------------------------------------------

  /**
   * Isenta `ip` do bloqueio automático (server.allowed-ip), desfaz um
   * bloqueio já feito dele (server.blocked-ip) e tira a isenção do IP
   * anterior. Conferido no Stalwart v0.11.8 real: grava no banco e vale
   * depois de GET /api/reload, sem reiniciar. Usado para o webmail, de onde
   * chegam os logins de todos os visitantes (ver webmail.ts).
   */
  async exemptIp(ip: string, previousIp: string | null): Promise<void> {
    assertIp(ip);
    const remove = [
      ...(previousIp && previousIp !== ip && isIP(previousIp) ? [`server.allowed-ip.${previousIp}`] : []),
      `server.blocked-ip.${ip}`,
    ];
    await this.request("POST", "/settings", [
      { type: "delete", keys: remove },
      { type: "insert", prefix: null, values: [[`server.allowed-ip.${ip}`, ""]], assert_empty: false },
    ]);
    await this.request("GET", "/reload");
  }

  async removeIpExemption(ip: string): Promise<void> {
    assertIp(ip);
    await this.request("POST", "/settings", [{ type: "delete", keys: [`server.allowed-ip.${ip}`] }]);
    await this.request("GET", "/reload");
  }

  // -------------------------------------------------------------------------
  // Regras do filtro de spam
  // -------------------------------------------------------------------------

  /**
   * Pede ao servidor que baixe as regras do filtro de spam do endereço do config.toml (spam-filter.resource, fixado
   * numa versão em server.ts) e as instale se forem mais novas que as dele. Sem `force`: regra que o administrador
   * desligou continua desligada (v0.15.5, crates/http/src/management/reload.rs → handle_manage_update e
   * crates/common/src/manager/config.rs → update_spam_rules). Devolve a versão instalada, ou null se nada mudou.
   */
  async updateSpamRules(): Promise<string | null> {
    const data = await this.request("GET", "/update/spam-filter");
    return typeof data === "string" ? data : null;
  }

  // -------------------------------------------------------------------------
  // Manutenção depois da troca de versão
  // -------------------------------------------------------------------------

  /**
   * Reconstrói o índice de busca dos e-mails de todas as contas. A migração da v0.15 não leva o índice antigo: sem
   * isso, a busca (IMAP SEARCH, webmail) não acha as mensagens de antes da troca (conferido em Docker real,
   * stalwart-upgrade.docker-real.test.ts; UPGRADING/v0_15.md, "Rebuild search indexes"). Rota da v0.15.5:
   * GET /api/store/reindex/email (crates/http/src/management/stores.rs); o trabalho roda em segundo plano no servidor.
   */
  async reindexEmailSearch(): Promise<void> {
    await this.request("GET", "/store/reindex/email");
  }

  /**
   * Recalcula a cota usada por uma conta (DELETE /api/store/quota/<conta>, crates/http/src/management/stores.rs da
   * v0.15.5). Recomendado depois da migração: a v0.15 conta metadados que a v0.11 não contava (UPGRADING/v0_15.md).
   */
  async recalculateQuota(account: string): Promise<void> {
    await this.request("DELETE", `/store/quota/${encodeURIComponent(account)}`);
  }

  // -------------------------------------------------------------------------
  // Fila de saída
  // -------------------------------------------------------------------------

  /**
   * Mensagens na fila cujo remetente ou destinatário contém `text`. O
   * Stalwart compara com o endereço do destinatário em minúsculas
   * (`address_lcase.contains`), por isso o texto vai em minúsculas.
   */
  async listQueuedMessages(text: string): Promise<QueuedMessage[]> {
    const data = (await this.request(
      "GET",
      `/queue/messages?values=1&text=${encodeURIComponent(text.toLowerCase())}`,
    )) as { items?: unknown[] } | null;
    return (data?.items ?? []).filter((item): item is QueuedMessage => typeof item === "object" && item !== null);
  }

  /**
   * A fila inteira (até `limit` mensagens), com o id preservado como texto
   * (u64 — o JSON.parse comum arredondaria). Página Envios → Fila agora.
   */
  async listQueue(limit = 200): Promise<{ items: QueueMessageRaw[]; total: number }> {
    return parseQueueResponse(await this.call("GET", `/queue/messages?values=1&limit=${limit}`));
  }

  /**
   * "Tentar agora": PATCH /api/queue/messages/{id}. Marca a tentativa de cada
   * destinatário pendente para agora e, se o prazo dele ainda não venceu, troca
   * o prazo por "mais 10 tentativas" (v0.15.5, crates/http/src/management/
   * queue.rs → QueueExpiry::Attempts(retry + 10)). Na v0.11 era diferente: o
   * prazo caía para 10 s e a tentativa era a última.
   * true = havia domínio pendente para tentar.
   */
  async retryQueuedMessage(id: string): Promise<boolean> {
    if (!isQueueId(id)) throw new StalwartApiError(400, "Id de fila inválido.");
    return (await this.request("PATCH", `/queue/messages/${id}`)) === true;
  }

  /**
   * "Cancelar": DELETE /api/queue/messages/{id} (sem filtro): a mensagem sai
   * da fila sem nova tentativa e sem aviso ao remetente.
   */
  async cancelQueuedMessage(id: string): Promise<boolean> {
    if (!isQueueId(id)) throw new StalwartApiError(400, "Id de fila inválido.");
    return (await this.request("DELETE", `/queue/messages/${id}`)) === true;
  }
}
