/**
 * Barra de progresso do backup em andamento (record.progress): o nome da
 * fase, a barra (determinada ou indeterminada), os bytes, a taxa e a previsão
 * de término; e a consulta a cada 1,5 s do registro que está rodando.
 *
 * O servidor atualiza o progresso no máximo a cada 500 ms; os bytes são da
 * FASE atual (voltam a zero quando a fase muda). Com a cópia externa cifrada,
 * a compactação roda duas vezes: a segunda já faz parte de "Cifrar e enviar"
 * (record.remote = "uploading" com record.remoteEncrypted = true) e aparece
 * com o nome dessa etapa.
 */
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { backupProgressFraction, type BackupProgress, type BackupRecord } from "@paas/core";
import { formatNumber, t, useI18n, type Key } from "@/i18n";
import { apiFetch, ApiRequestError } from "@/lib/api";
import { useAutoRefresh, type RefreshPhase } from "@/lib/auto-refresh";
import { cn } from "@/lib/utils";

/** Intervalo da consulta do backup em andamento. */
export const BACKUP_PROGRESS_POLL_MS = 1_500;

const KB = 1024;
const MB = 1024 ** 2;
const GB = 1024 ** 3;
const TB = 1024 ** 4;

/** Bytes legíveis no idioma da interface ("1,2 GB", "18 MB", "512 bytes"). */
export function formatProgressBytes(bytes: number, perSecond = false): string {
  const n = Number.isFinite(bytes) && bytes > 0 ? bytes : 0;
  const [value, unit, digits] =
    n >= TB ? [n / TB, "terabyte", 1] : n >= GB ? [n / GB, "gigabyte", 1] : n >= MB ? [n / MB, "megabyte", n >= 10 * MB ? 0 : 1] : n >= KB ? [n / KB, "kilobyte", 0] : [n, "byte", 0];
  return formatNumber(value, {
    style: "unit",
    unit: perSecond ? `${unit}-per-second` : unit,
    unitDisplay: "short",
    maximumFractionDigits: digits,
  });
}

/** Tempo que falta, arredondado ("45 s", "2 min", "1 h 5 min"). */
export function formatEta(seconds: number): string {
  const unit = (value: number, name: "second" | "minute" | "hour") => formatNumber(value, { style: "unit", unit: name, unitDisplay: "short" });
  const s = Math.max(1, Math.round(seconds));
  if (s < 60) return unit(s, "second");
  const minutes = Math.round(s / 60);
  if (minutes < 60) return unit(minutes, "minute");
  const hours = Math.floor(minutes / 60);
  const rest = minutes % 60;
  return rest === 0 ? unit(hours, "hour") : `${unit(hours, "hour")} ${unit(rest, "minute")}`;
}

/** Backup (não restauração nem conferência) rodando agora. */
export function isRunningBackup(record: BackupRecord | null | undefined): record is BackupRecord {
  return Boolean(record && record.operation === "backup" && record.status === "running");
}

type PhaseKey = "dump" | "compress" | "encrypt" | "upload" | "verify";

const PHASE_TEXT: Record<PhaseKey, Key> = {
  dump: "backups.progress.phase.dump",
  compress: "backups.progress.phase.compress",
  encrypt: "backups.progress.phase.encrypt",
  upload: "backups.progress.phase.upload",
  verify: "backups.progress.phase.verify",
};

/**
 * Nome da fase. A segunda compactação da cópia cifrada roda depois de a etapa
 * "Cifrar e enviar" começar (remote = "uploading" e remoteEncrypted = true,
 * gravados juntos): é a cifra, não a cópia da VPS. Sem cifra não há segunda
 * compactação; uma leitura de "compress" com o envio já marcado (o servidor
 * ainda calcula o hash e lista o destino) continua sendo "Compactando".
 */
export function progressPhase(record: Pick<BackupRecord, "remote" | "remoteEncrypted">, progress: Pick<BackupProgress, "phase">): PhaseKey {
  if (progress.phase === "compress" && record.remote === "uploading" && record.remoteEncrypted === true) return "encrypt";
  return progress.phase;
}

/** "1,2 GB de cerca de 3,4 GB", "1,2 GB de 3,4 GB", "1,2 GB" (total desconhecido). */
export function progressBytesText(progress: BackupProgress): string {
  const done = formatProgressBytes(progress.bytesDone);
  if (progress.bytesTotal === null || !(progress.bytesTotal > 0)) return done;
  const total = formatProgressBytes(progress.bytesTotal);
  if (!progress.totalEstimated) return t("backups.progress.bytesOf", { done, total });
  if (progress.bytesDone > progress.bytesTotal) return t("backups.progress.bytesOverEstimate", { done, total });
  return t("backups.progress.bytesOfAbout", { done, total });
}

/**
 * Fração para a barra; null = barra indeterminada (total desconhecido ou
 * estimativa já ultrapassada: a barra cheia diria "acabou" sem ter acabado).
 */
export function progressFraction(progress: BackupProgress): number | null {
  if (progress.totalEstimated && progress.bytesTotal !== null && progress.bytesDone > progress.bytesTotal) return null;
  return backupProgressFraction(progress);
}

/**
 * A barra do backup em andamento. Não mostra nada fora de um backup rodando
 * ou sem medição (o selo "Rodando" continua dizendo que está andando).
 */
export function BackupProgressBar({ record, className }: { record: BackupRecord | null | undefined; className?: string }) {
  const { t } = useI18n();
  if (!isRunningBackup(record) || !record.progress) return null;
  const progress = record.progress;
  const phase = t(PHASE_TEXT[progressPhase(record, progress)]);
  const fraction = progressFraction(progress);
  const percent = fraction === null ? null : Math.round(fraction * 100);
  const details = [
    progressBytesText(progress),
    progress.bytesPerSecond !== null && progress.bytesPerSecond > 0 ? formatProgressBytes(progress.bytesPerSecond, true) : null,
    progress.etaSeconds !== null ? t("backups.progress.eta", { time: formatEta(progress.etaSeconds) }) : null,
  ].filter((x): x is string => x !== null);
  const percentText = fraction === null ? null : formatNumber(fraction, { style: "percent", maximumFractionDigits: 0 });
  const valueText = [percentText, ...details].filter(Boolean).join(" · ");
  return (
    <div data-testid="backup-progress" data-phase={progressPhase(record, progress)} className={cn("flex w-full min-w-0 flex-col gap-1 text-xs", className)}>
      <div className="flex items-baseline justify-between gap-2">
        <span className="font-medium text-sky-300" data-testid="backup-progress-phase">
          {phase}
        </span>
        {percentText && (
          <span className="tabular-nums text-muted-foreground" data-testid="backup-progress-percent">
            {percentText}
          </span>
        )}
      </div>
      <div
        role="progressbar"
        aria-label={phase}
        aria-valuemin={0}
        aria-valuemax={100}
        {...(percent === null ? {} : { "aria-valuenow": percent })}
        aria-valuetext={valueText}
        data-state={percent === null ? "indeterminate" : "determinate"}
        className="relative h-2 w-full overflow-hidden rounded-full bg-secondary"
      >
        {percent === null ? (
          <div className="absolute inset-y-0 left-0 w-1/3 rounded-full bg-sky-500 motion-safe:animate-backup-indeterminate motion-reduce:w-full motion-reduce:opacity-40" />
        ) : (
          <div className="h-full rounded-full bg-sky-500 motion-safe:transition-[width] motion-safe:duration-500" style={{ width: `${percent}%` }} />
        )}
      </div>
      <p className="break-words text-muted-foreground" data-testid="backup-progress-details">
        {details.join(" · ")}
      </p>
    </div>
  );
}

/** Recuo máximo entre consultas depois de falhas seguidas. */
export const BACKUP_PROGRESS_MAX_BACKOFF_MS = 30_000;
/** Falhas seguidas (fora o 404) até a barra desistir e devolver a tela à consulta dela. */
export const BACKUP_PROGRESS_MAX_FAILURES = 5;

/** Intervalo depois de `failures` falhas seguidas: 1,5 s sem falha, dobrando a cada uma, até 30 s. */
export function backupProgressDelay(failures: number): number {
  if (failures <= 0) return BACKUP_PROGRESS_POLL_MS;
  return Math.min(BACKUP_PROGRESS_MAX_BACKOFF_MS, BACKUP_PROGRESS_POLL_MS * 2 ** failures);
}

/**
 * Consulta o backup `recordId` (rodando) pelo mecanismo comum das telas
 * (useAutoRefresh): nada com a aba oculta (volta na hora ao mostrar), uma
 * consulta por vez e nenhum temporizador depois de desmontar.
 * - A cada 1,5 s; falha (fora o 404: 429, 5xx, servidor fora) dobra o intervalo
 *   até 30 s, e o primeiro sucesso volta a 1,5 s.
 * - Cada resposta ainda rodando vai para `onRecord`.
 * - Backup terminado (ou registro sumido, 404): chama `onFinished` UMA vez e para.
 * - Depois de 5 falhas seguidas, para de consultar esse registro.
 * Devolve se está acompanhando: quando não está, a tela volta à consulta dela
 * (ex.: desistiu depois das falhas, ou a recarga do fim ainda mostrou o backup rodando).
 */
export function useBackupProgressPoll(recordId: string | null, onRecord: (record: BackupRecord) => void, onFinished: () => void): boolean {
  const [finishedId, setFinishedId] = useState<string | null>(null);
  const [gaveUpId, setGaveUpId] = useState<string | null>(null);
  const idRef = useRef(recordId);
  idRef.current = recordId;
  const onRecordRef = useRef(onRecord);
  onRecordRef.current = onRecord;
  const onFinishedRef = useRef(onFinished);
  onFinishedRef.current = onFinished;
  const mounted = useRef(true);
  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);
  // Falhas seguidas do registro acompanhado (zeram com um sucesso ou com outro registro).
  const failures = useRef({ id: recordId, count: 0 });
  if (failures.current.id !== recordId) failures.current = { id: recordId, count: 0 };
  // A agenda do useAutoRefresh lê o intervalo a cada volta: o recuo entra sem recriar o efeito.
  const schedule = useMemo<readonly RefreshPhase[]>(
    () => [
      {
        untilMs: Infinity,
        get everyMs() {
          return backupProgressDelay(failures.current.count);
        },
      },
    ],
    [],
  );

  const refresh = useCallback(async () => {
    const id = idRef.current;
    if (!id) return;
    const current = () => mounted.current && idRef.current === id;
    const finish = () => {
      if (!current()) return;
      setFinishedId(id);
      onFinishedRef.current();
    };
    let record: BackupRecord;
    try {
      record = await apiFetch<BackupRecord>(`/api/backups/records/${encodeURIComponent(id)}`);
    } catch (err) {
      if (err instanceof ApiRequestError && err.status === 404) finish();
      else if (current() && failures.current.id === id) {
        failures.current.count += 1;
        if (failures.current.count >= BACKUP_PROGRESS_MAX_FAILURES) setGaveUpId(id);
      }
      throw err;
    }
    if (!current()) return;
    if (failures.current.id === id) failures.current.count = 0;
    if (record.status === "running" || record.status === "queued") onRecordRef.current(record);
    else finish();
  }, []);

  const watching = recordId !== null && recordId !== finishedId && recordId !== gaveUpId;
  useAutoRefresh(watching, refresh, schedule);
  return watching;
}

/** Troca, numa lista, o registro de mesmo id pelo que acabou de chegar (mantém o que a lista já tinha a mais). */
export function withLiveRecord<T extends BackupRecord | null | undefined>(current: T, fresh: BackupRecord): T {
  if (!current || current.id !== fresh.id) return current;
  return { ...current, ...fresh, progress: fresh.progress ?? null } as T;
}
