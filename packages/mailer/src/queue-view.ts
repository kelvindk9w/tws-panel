/**
 * queue-view.ts — a fila do Stalwart como a página Envios mostra.
 *
 * Fonte: GET /api/queue/messages?values=1 (crates/http/src/management/queue.rs
 * na v0.15.5). Formato (por destinatário na v0.15, por domínio na v0.11) em
 * delivery-status.ts. Dois cuidados:
 *  - o `id` é um u64 (ex.: 333028896599011329), maior que o inteiro seguro do
 *    JavaScript: o JSON.parse comum arredonda e "Tentar agora"/"Cancelar"
 *    acertariam outra mensagem (ou nenhuma). Por isso o id é lido como texto;
 *  - na v0.11, o motivo da falha pode estar no destinatário ou só no domínio
 *    (quando a conexão nem chegou ao RCPT TO).
 */
import type { MailQueueRecipient } from "@paas/core";
import { cleanSmtpResponse, queueRecipients, type QueuedMessage } from "./delivery-status.js";

/** Mensagem da fila com o id preservado como texto. */
export type QueueMessageRaw = Omit<QueuedMessage, "id"> & { id: string };

/** Id da fila: só dígitos (u64 tem até 20). */
export function isQueueId(id: string): boolean {
  return /^\d{1,20}$/.test(id);
}

/**
 * Lê a resposta da listagem preservando o id. Os textos do JSON escapam as
 * aspas (\"), então `"id":<número>` só casa com a chave de verdade.
 */
export function parseQueueResponse(body: string): { items: QueueMessageRaw[]; total: number } {
  const quoted = body.replace(/"id":(\d+)/g, '"id":"$1"');
  const data = (JSON.parse(quoted) as { data?: { items?: unknown[]; total?: number } }).data;
  const items = (data?.items ?? []).filter(
    (item): item is QueueMessageRaw => typeof item === "object" && item !== null,
  );
  return { items, total: data?.total ?? items.length };
}

export interface QueueItemView {
  id: string;
  from: string;
  createdAt: string | null;
  size: number;
  recipients: MailQueueRecipient[];
  attempts: number;
  nextRetryAt: string | null;
  expiresAt: string | null;
  lastError: string | null;
}

function iso(value: string | null | undefined): string | null {
  if (!value) return null;
  const d = new Date(value);
  return Number.isNaN(d.getTime()) ? null : d.toISOString();
}

const STATE = { scheduled: "waiting", completed: "delivered", temp_fail: "deferred", perm_fail: "bounced" } as const;

/** Uma mensagem da fila: estado de cada destinatário, tentativas e o último motivo. */
export function queueItemFromMessage(message: QueueMessageRaw): QueueItemView {
  const states = queueRecipients(message);
  const recipients: MailQueueRecipient[] = states.map((r) => ({
    address: r.address,
    domain: r.address.slice(r.address.lastIndexOf("@") + 1).toLowerCase(),
    state: STATE[r.kind],
    detail: r.text ? cleanSmtpResponse(r.text) : null,
  }));
  const pending = states.filter((r) => r.kind === "scheduled" || r.kind === "temp_fail");
  const earliest = (values: Array<string | null>) =>
    values
      .map(iso)
      .filter((v): v is string => v !== null)
      .sort()[0] ?? null;
  return {
    id: message.id,
    from: message.return_path,
    createdAt: iso(message.created),
    size: message.size,
    recipients,
    attempts: Math.max(0, ...states.map((r) => r.retryNum)),
    nextRetryAt: earliest(pending.map((r) => r.nextRetry)),
    expiresAt: earliest(pending.map((r) => r.expires)),
    lastError: recipients.find((r) => r.state === "deferred" || r.state === "bounced")?.detail ?? null,
  };
}
