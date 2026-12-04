/**
 * "Cancelar backup": o botão junto da barra de progresso do último backup
 * (aba Backups do projeto; Configurações → Backups: painel, e-mail e a linha
 * de cada projeto), também para backup na fila; a confirmação que diz o que
 * acontece NA ETAPA ATUAL; e a nota de um backup cancelado (CancelNote, que
 * também aparece nas linhas do histórico).
 *
 * O servidor decide o que dá para cancelar (backupCancellable, no core): só
 * backup, na fila ou rodando, sem cancelamento já pedido e fora do ponto sem
 * volta (apagar as cópias externas antigas). A etapa vem em `record.stage`,
 * que a consulta do backup em andamento atualiza a cada 1,5 s: a confirmação
 * aberta acompanha a etapa.
 */
import { useRef, useState } from "react";
import { backupCancellable, type BackupRecord, type BackupStage } from "@paas/core";
import { apiErrorText, useI18n, type Key, type TFunction } from "@/i18n";
import { apiFetch, ApiRequestError } from "@/lib/api";
import { Button } from "@/components/ui/button";
import { Modal } from "@/components/ui/modal";
import { cn } from "@/lib/utils";
import { Ban, Loader2 } from "lucide-react";

/** O que o cancelamento faz em cada etapa (texto da confirmação). */
const STAGE_EFFECT: Record<BackupStage, Key> = {
  queued: "backups.cancel.effect.queued",
  waiting_deploy: "backups.cancel.effect.waiting_deploy",
  checks: "backups.cancel.effect.checks",
  dump: "backups.cancel.effect.dump",
  files: "backups.cancel.effect.files",
  email_stopped: "backups.cancel.effect.email_stopped",
  compress_local: "backups.cancel.effect.compress_local",
  local_saved: "backups.cancel.effect.local_saved",
  compress_remote: "backups.cancel.effect.compress_remote",
  upload: "backups.cancel.effect.upload",
  remote_verify: "backups.cancel.effect.remote_verify",
  remote_cleanup: "backups.cancel.effect.remote_cleanup",
};

/** Nome curto da etapa ("Agora: copiando os bancos de dados"). */
const STAGE_NAME: Record<BackupStage, Key> = {
  queued: "backups.cancel.stage.queued",
  waiting_deploy: "backups.cancel.stage.waiting_deploy",
  checks: "backups.cancel.stage.checks",
  dump: "backups.cancel.stage.dump",
  files: "backups.cancel.stage.files",
  email_stopped: "backups.cancel.stage.email_stopped",
  compress_local: "backups.cancel.stage.compress_local",
  local_saved: "backups.cancel.stage.local_saved",
  compress_remote: "backups.cancel.stage.compress_remote",
  upload: "backups.cancel.stage.upload",
  remote_verify: "backups.cancel.stage.remote_verify",
  remote_cleanup: "backups.cancel.stage.remote_cleanup",
};

/** Etapa atual para o cancelamento: na fila é "queued"; rodando sem etapa ainda, a primeira (conferências). */
export function cancelStageOf(record: Pick<BackupRecord, "status" | "stage">): BackupStage {
  if (record.status === "queued") return "queued";
  return record.stage ?? "checks";
}

/** Backup na fila ou rodando (o botão aparece; pode estar desabilitado). */
function isActiveBackup(record: BackupRecord | null | undefined): record is BackupRecord {
  return Boolean(record && record.operation === "backup" && (record.status === "running" || record.status === "queued"));
}

/**
 * Botão "Cancelar backup" de um backup na fila ou rodando, com a confirmação.
 * - Cancelamento já pedido: "Cancelando…" desabilitado (o backup para no próximo ponto seguro).
 * - Apagando as cópias externas antigas: aviso de que não dá mais para cancelar.
 * - Confirmado: POST /api/backups/records/:id/cancel e `onCancelled` (recarregar a tela).
 *   Se o backup terminou nesse meio-tempo (409), a confirmação mostra o motivo e a tela recarrega também.
 */
export function BackupCancelButton({ record, onCancelled, className }: { record: BackupRecord | null | undefined; onCancelled: () => void; className?: string }) {
  const { t } = useI18n();
  const [open, setOpen] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const triggerRef = useRef<HTMLButtonElement>(null);
  if (!isActiveBackup(record)) return null;
  const stage = cancelStageOf(record);

  if (record.cancel) {
    return (
      <Button variant="outline" size="sm" disabled className={className} data-testid="backup-cancelling">
        <Loader2 className="h-4 w-4 animate-spin" /> {t("backups.cancel.cancelling")}
      </Button>
    );
  }
  if (!backupCancellable(record)) {
    return (
      <p className={cn("text-xs text-muted-foreground", className)} data-testid="backup-cancel-too-late">
        {t("backups.cancel.tooLate")}
      </p>
    );
  }

  async function confirm(id: string) {
    setBusy(true);
    setError(null);
    try {
      await apiFetch<BackupRecord>(`/api/backups/records/${encodeURIComponent(id)}/cancel`, { method: "POST", body: "{}" });
      setOpen(false);
      onCancelled();
    } catch (err) {
      setError(apiErrorText(err, "backups.error.generic"));
      // terminou (ou chegou ao fim) enquanto a confirmação estava aberta: a tela mostra a situação nova
      if (err instanceof ApiRequestError && err.status === 409) onCancelled();
    } finally {
      setBusy(false);
    }
  }

  return (
    <>
      <Button
        ref={triggerRef}
        variant="outline"
        size="sm"
        className={className}
        data-testid="backup-cancel"
        onClick={() => {
          setError(null);
          setOpen(true);
        }}
      >
        <Ban className="h-4 w-4" /> {t("backups.cancel.button")}
      </Button>
      {open && (
        <Modal
          title={t("backups.cancel.title", { name: record.targetName })}
          onClose={() => setOpen(false)}
          busy={busy}
          returnFocusRef={triggerRef}
          footer={
            <div className="flex flex-wrap justify-end gap-2">
              <Button variant="outline" onClick={() => setOpen(false)} disabled={busy}>
                {t("backups.cancel.keep")}
              </Button>
              <Button variant="danger" data-testid="backup-cancel-confirm" onClick={() => void confirm(record.id)} disabled={busy}>
                {busy ? <Loader2 className="h-4 w-4 animate-spin" /> : <Ban className="h-4 w-4" />} {t("backups.cancel.confirm")}
              </Button>
            </div>
          }
        >
          <div className="flex flex-col gap-2 text-sm" data-testid="backup-cancel-dialog" data-stage={stage}>
            <p className="text-muted-foreground" data-testid="backup-cancel-stage">
              {t("backups.cancel.now", { stage: t(STAGE_NAME[stage]) })}
            </p>
            <p data-testid="backup-cancel-effect">{t(STAGE_EFFECT[stage])}</p>
            <p className="text-muted-foreground">{t("backups.cancel.noFailure")}</p>
            {error && (
              <p role="alert" className="text-destructive">
                {error}
              </p>
            )}
          </div>
        </Modal>
      )}
    </>
  );
}

/** O que ficou de um backup cancelado (ou "parando…" enquanto o cancelamento pedido não termina). */
export function cancelNoteText(record: BackupRecord, t: TFunction): string | null {
  const c = record.cancel;
  if (!c) return null;
  if (record.status === "running") return t("backups.cancel.note.stopping", { by: c.by });
  if (record.status !== "cancelled") return null;
  if (c.stage === "queued") return t("backups.cancel.note.queued", { by: c.by });
  if (!c.localKept) return t("backups.cancel.note.nothing", { by: c.by });
  if (record.remote === "uploaded") return t("backups.cancel.note.remoteUnverified", { by: c.by });
  if (record.remote === "cancelled") return t("backups.cancel.note.remoteCancelled", { by: c.by });
  if (record.remote === "verified") return t("backups.cancel.note.remoteVerified", { by: c.by });
  return t("backups.cancel.note.localKept", { by: c.by });
}

/** Nota de um backup cancelado: neutra (não é falha). */
export function CancelNote({ record, className }: { record: BackupRecord | null | undefined; className?: string }) {
  const { t } = useI18n();
  if (!record) return null;
  const text = cancelNoteText(record, t);
  if (!text) return null;
  return (
    <span className={cn("block text-xs text-muted-foreground", className)} data-testid="backup-cancel-note">
      {text}
    </span>
  );
}
