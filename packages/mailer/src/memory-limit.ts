/**
 * memory-limit.ts — teto de memória do container do Stalwart.
 *
 * Por quê: falhas do tipo "memória sem limite" no Stalwart (ex.: CVE-2025-61600, IMAP, corrigida na 0.13.4) deixam
 * um cliente sem login fazer o servidor alocar memória até a VPS inteira ficar sem. Com o teto no container, o pior
 * caso vira o Stalwart morto pelo kernel (OOM) e reiniciado pelo Docker (`--restart unless-stopped`), e o painel e os
 * projetos continuam de pé. O teto não corrige a falha: só limita o estrago.
 *
 * Valor: PAAS_MAIL_MEMORY_LIMIT no .env (ex.: 768m, 1g, 1.5g, 2g). Vazio = 1 GiB. "0" ou "off" = sem teto (o
 * container novo nasce sem limite; um que já tem limite o mantém, porque o Docker não tira o limite de um container
 * existente — `docker update --memory 0` é ignorado, conferido no Docker 29). A documentação do Stalwart diz que 1 GB
 * de RAM costuma bastar para 5 a 10 usuários (https://stalw.art/docs/0.15/install/requirements/); o servidor do
 * painel é pequeno (caixas dos projetos), então 1 GiB sobra no uso normal e ainda corta um ataque.
 * Swap: o mesmo valor em `--memory-swap` (o container não usa swap além do teto), como os outros containers do painel.
 */

/** Teto padrão, em MiB. */
export const MAIL_MEMORY_LIMIT_DEFAULT_MB = 1024;
/** Menor teto aceito (abaixo disso o Stalwart nem termina de subir com folga). */
export const MAIL_MEMORY_LIMIT_MIN_MB = 256;
/** Maior teto aceito (64 GiB): acima disso é engano de unidade. */
export const MAIL_MEMORY_LIMIT_MAX_MB = 64 * 1024;

export interface MailMemoryLimit {
  /** Teto em MiB; null = sem teto. */
  limitMb: number | null;
  /** Aviso para o log quando o valor do .env foi trocado pelo padrão ou pelo limite mais próximo. */
  warning?: string;
}

const UNIT_MB: Record<string, number> = { m: 1, mb: 1, mi: 1, mib: 1, g: 1024, gb: 1024, gi: 1024, gib: 1024 };
const VALUE_RE = /^(\d{1,6}(?:[.,]\d{1,3})?)\s*([a-z]{1,3})$/;

/**
 * Lê o valor da variável (nunca impede o painel de subir: valor inválido usa o padrão, fora da faixa vai para o
 * limite mais próximo, os dois com aviso). Número sem unidade é recusado: para o Docker seria byte, para quem
 * escreve quase sempre seria MB.
 */
export function parseMailMemoryLimit(raw: string | undefined, name = "PAAS_MAIL_MEMORY_LIMIT"): MailMemoryLimit {
  const value = raw?.trim().toLowerCase() ?? "";
  if (value === "") return { limitMb: MAIL_MEMORY_LIMIT_DEFAULT_MB };
  if (value === "0" || value === "off") return { limitMb: null };
  const match = VALUE_RE.exec(value);
  const unit = match ? UNIT_MB[match[2]!] : undefined;
  if (!match || unit === undefined) {
    return {
      limitMb: MAIL_MEMORY_LIMIT_DEFAULT_MB,
      warning: `${name}=${JSON.stringify(raw)} não é um tamanho válido (use, por exemplo, 768m ou 1g): usando o padrão (${MAIL_MEMORY_LIMIT_DEFAULT_MB}m).`,
    };
  }
  const mb = Math.round(Number(match[1]!.replace(",", ".")) * unit);
  if (mb < MAIL_MEMORY_LIMIT_MIN_MB || mb > MAIL_MEMORY_LIMIT_MAX_MB) {
    const near = Math.min(Math.max(mb, MAIL_MEMORY_LIMIT_MIN_MB), MAIL_MEMORY_LIMIT_MAX_MB);
    return {
      limitMb: near,
      warning: `${name}=${JSON.stringify(raw)} fora da faixa de ${MAIL_MEMORY_LIMIT_MIN_MB}m a ${MAIL_MEMORY_LIMIT_MAX_MB}m: usando ${near}m.`,
    };
  }
  return { limitMb: mb };
}

/** Argumentos do `docker create`/`docker update` para o teto (vazio = sem teto). */
export function memoryLimitArgs(limitMb: number | null): string[] {
  if (limitMb === null) return [];
  return ["--memory", `${limitMb}m`, "--memory-swap", `${limitMb}m`];
}

/** O que `ensureMemoryLimit` fez no container. */
export type MemoryLimitOutcome =
  /** já estava com o teto pedido (ou sem teto, quando é o pedido) */
  | "unchanged"
  /** teto aplicado ou trocado sem reiniciar (`docker update`) */
  | "applied"
  /** pedido "sem teto", mas o container tem um: o Docker não tira; fica o que está até o container ser recriado */
  | "kept"
  /** o container não existe (ainda não foi criado) */
  | "missing";

/**
 * Decide o que fazer a partir de `{{.HostConfig.Memory}}|{{.HostConfig.MemorySwap}}` (bytes; 0 = sem teto).
 * Devolve null quando a saída não é desse formato (quem chama trata como erro de leitura).
 */
export function memoryLimitPlan(inspectOut: string, limitMb: number | null): "unchanged" | "update" | "kept" | null {
  const match = /^(\d+)\|(-?\d+)$/.exec(inspectOut.trim());
  if (!match) return null;
  const memory = Number(match[1]);
  const swap = Number(match[2]);
  if (limitMb === null) return memory === 0 ? "unchanged" : "kept";
  const bytes = limitMb * 1024 * 1024;
  return memory === bytes && swap === bytes ? "unchanged" : "update";
}
