import { useCallback, useEffect, useState } from "react";
import { Link } from "react-router";
import {
  BACKUP_ENGINE_LABELS,
  allDatabasesExcluded,
  allowsDatabaseChoice,
  backupScopeOf,
  type BackupExcludedDatabases,
  type BackupRecord,
  type BackupScope,
  type BackupsStatus,
  type DetectedDatabase,
  type ProjectBackupDetection,
  type ProjectBackupView,
  type ProjectEmailResponse,
} from "@paas/core";
import { Trans, useI18n } from "@/i18n";
import { apiFetch, ApiRequestError } from "@/lib/api";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { Input } from "@/components/ui/input";
import {
  Feedback,
  BackupTimezoneNote,
  HistoryList,
  RecordBadge,
  RestoreDialog,
  ScopeBadge,
  TargetSettings,
  VerifyAllButton,
  errorText,
  formatBytes,
  when,
} from "@/components/backups/backup-ui";
import { cn } from "@/lib/utils";
import { UploadRestoreDialog } from "@/components/backups/UploadRestoreDialog";
import { BackupProgressBar, isRunningBackup, useBackupProgressPoll, withLiveRecord } from "@/components/backups/BackupProgress";
import { BackupCancelButton, CancelNote } from "@/components/backups/BackupCancel";
import { RestoreCheckCard } from "@/components/project/RestoreCheckCard";
import { BackupRunDialog, choosableServers } from "@/components/project/BackupRunDialog";
import { AlertTriangle, Database, FolderPlus, HardDrive, Loader2, Mail, RefreshCw, RotateCcw, Trash2, Upload } from "lucide-react";

type EmailBackupState = "active" | "paused" | "off" | "unavailable" | "unknown";
const EMAIL_BADGE = {
  active: "backups.project.email.badgeOn",
  paused: "backups.project.email.badgePaused",
  off: "backups.project.email.badgeOff",
  unavailable: "backups.project.email.badgeUnavailable",
  unknown: "backups.project.email.badgeUnknown",
} as const;
const EMAIL_NOTE = {
  active: "backups.project.email.noteActive",
  paused: "backups.project.email.notePaused",
  off: "backups.project.email.noteOff",
  unavailable: "backups.project.email.noteUnavailable",
  unknown: "backups.project.email.noteUnknown",
} as const;

/** Por que o "Só o banco" não está disponível (null = disponível). */
type DbOnlyBlock = "noDetection" | "detectionError" | "noDatabases" | "noneMarked" | "allExcluded";
const DB_ONLY_BLOCK = {
  noDetection: "backups.project.dbOnly.unavailable.noDetection",
  detectionError: "backups.project.dbOnly.unavailable.detectionError",
  noDatabases: "backups.project.dbOnly.unavailable.noDatabases",
  noneMarked: "backups.project.dbOnly.unavailable.noneMarked",
  allExcluded: "backups.project.dbOnly.unavailable.allExcluded",
} as const;

/**
 * O backup só do banco usa a detecção e as escolhas GUARDADAS (as mesmas que o
 * servidor confere): precisa de pelo menos um banco marcado. Servidor com todos
 * os bancos desmarcados vale como desmarcado.
 */
export function dbOnlyBlock(
  detection: ProjectBackupDetection | null,
  savedChoices: Record<string, boolean>,
  savedExcluded: BackupExcludedDatabases = {},
): DbOnlyBlock | null {
  if (!detection) return "noDetection";
  if (detection.databases.length === 0) return detection.error ? "detectionError" : "noDatabases";
  const marked = detection.databases.filter((db) => savedChoices[db.id] ?? db.defaultSelected);
  if (marked.length === 0) return "noneMarked";
  return marked.every((db) => allDatabasesExcluded(db, savedExcluded[db.id])) ? "allExcluded" : null;
}

/** Desmarcados em ordem, sem repetidos (para comparar com o salvo). */
function normalizedExcluded(map: BackupExcludedDatabases): string {
  return JSON.stringify(
    Object.entries(map)
      .map(([k, v]) => [k, [...new Set(v)].sort()] as const)
      .filter(([, v]) => v.length > 0)
      .sort(([a], [b]) => a.localeCompare(b)),
  );
}


/** Backup deste escopo esperando ou rodando (o registro vivo ou o histórico). */
function scopeBusy(records: Array<BackupRecord | null | undefined>, scope: BackupScope): boolean {
  return records.some((r) => r && r.operation === "backup" && (r.status === "running" || r.status === "queued") && backupScopeOf(r) === scope);
}


/**
 * Aba Backups do projeto: o que o painel encontrou depois do deploy (bancos,
 * volumes e pastas, com tamanho e o motivo de vir marcado ou não), as pastas
 * adicionadas à mão, o aviso de arquivos gravados fora de volume, frequência
 * e cópias, "Fazer backup agora", o histórico e "Restaurar".
 */
export function ProjectBackupsCard({ projectId, projectName }: { projectId: string; projectName: string }) {
  const { t } = useI18n();
  const [view, setView] = useState<ProjectBackupView | null>(null);
  const [status, setStatus] = useState<BackupsStatus | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [choices, setChoices] = useState<Record<string, boolean>>({});
  const [excluded, setExcluded] = useState<BackupExcludedDatabases>({});
  // Janela de "Fazer backup agora" / "Só o banco" com a lista de bancos (só quando há o que escolher)
  const [runDialog, setRunDialog] = useState<BackupScope | null>(null);
  const [extras, setExtras] = useState<Array<{ service: string; path: string }>>([]);
  const [newService, setNewService] = useState("");
  const [newPath, setNewPath] = useState("");
  const [busy, setBusy] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  // "Fazer backup agora" e "Só o banco": avisos próprios, perto dos botões
  const [runError, setRunError] = useState<{ text: string; detail?: string } | null>(null);
  const [runNotice, setRunNotice] = useState<string | null>(null);
  const [restoring, setRestoring] = useState(false);
  const [uploading, setUploading] = useState(false);
  // O e-mail do projeto está ligado? (o backup dele é o do servidor de e-mail, não o deste projeto)
  const [emailOn, setEmailOn] = useState(false);
  const [emailRun, setEmailRun] = useState<{ state: "idle" | "running" | "ok" | "error"; error?: string }>({ state: "idle" });

  async function runEmailBackup() {
    setEmailRun({ state: "running" });
    try {
      await apiFetch("/api/backups/targets/email/run", { method: "POST" });
      setEmailRun({ state: "ok" });
      load();
    } catch (err) {
      setEmailRun({ state: "error", error: errorText(err) });
    }
  }

  const load = useCallback(() => {
    Promise.all([apiFetch<ProjectBackupView>(`/api/backups/projects/${projectId}`), apiFetch<BackupsStatus>("/api/backups")])
      .then(([v, s]) => {
        setView(v);
        setStatus(s);
        setChoices(v.choices);
        setExcluded(v.excludedDatabases ?? {});
        setExtras(v.extraFolders.map((f) => ({ service: f.service, path: f.path })));
        setLoadError(null);
      })
      .catch((err: unknown) => setLoadError(errorText(err)));
  }, [projectId]);

  useEffect(load, [load]);

  useEffect(() => {
    let cancelled = false;
    apiFetch<ProjectEmailResponse>(`/api/projects/${projectId}/email`)
      .then((r) => !cancelled && setEmailOn(r.email?.enabled === true))
      .catch(() => !cancelled && setEmailOn(false));
    return () => {
      cancelled = true;
    };
  }, [projectId]);

  const last = view?.target.lastBackup ?? null;
  const running = last !== null && (last.status === "running" || last.status === "queued");
  // conferências também entram na fila: acompanha enquanto houver algo andando
  const active = running || Boolean(view?.history.some((r) => r.status === "running" || r.status === "queued")) || view?.restoreCheck?.last?.status === "running";
  // Backup rodando: a barra consulta só o registro dele a cada 1,5 s e, quando ele termina, recarrega a aba uma vez.
  const liveId = (isRunningBackup(last) ? last : view?.history.find(isRunningBackup))?.id ?? null;
  const onLive = useCallback((fresh: BackupRecord) => {
    setView((v) =>
      v && {
        ...v,
        target: { ...v.target, lastBackup: withLiveRecord(v.target.lastBackup, fresh) },
        history: v.history.map((r) => withLiveRecord(r, fresh)),
      },
    );
  }, []);
  const watchingLive = useBackupProgressPoll(liveId, onLive, load);
  // O resto (fila, conferência, teste de restauração) segue a consulta da aba inteira a cada 3 s.
  useEffect(() => {
    if (!active || watchingLive) return;
    const t = setInterval(load, 3000);
    return () => clearInterval(t);
  }, [active, watchingLive, load]);

  if (loadError) {
    return (
      <div className="flex flex-wrap items-center gap-2 text-sm">
        <span className="text-destructive">{loadError}</span>
        <Button variant="outline" size="sm" onClick={load}>
          {t("backups.action.retry")}
        </Button>
      </div>
    );
  }
  if (!view || !status) return <Loader2 className="h-4 w-4 animate-spin text-muted-foreground" />;

  const d = view.detection;
  const emailTarget = status.targets?.find((x) => x.id === "email") ?? null;
  // Mesma regra do agendador: só copia com ligado, servidor de e-mail existente e sem pausa.
  const emailState: EmailBackupState = !emailTarget
    ? "unknown"
    : !emailTarget.available
      ? "unavailable"
      : !emailTarget.enabled
        ? "off"
        : emailTarget.pausedReason
          ? "paused"
          : "active";
  const nothingToCopy =
    d !== null && d.databases.length === 0 && d.mounts.length === 0 && d.sourceFolder === null && d.unsavedWrites.length === 0 && extras.length === 0;
  const chosen = (id: string, def: boolean) => choices[id] ?? def;
  const services = [...new Set([...(d?.databases.map((x) => x.service) ?? []), ...(d?.mounts.map((x) => x.service) ?? []), ...(d?.unsavedWrites.map((x) => x.service) ?? [])])];
  const savedExcluded = view.excludedDatabases ?? {};
  const dirty =
    JSON.stringify(choices) !== JSON.stringify(view.choices) ||
    normalizedExcluded(excluded) !== normalizedExcluded(savedExcluded) ||
    JSON.stringify(extras) !== JSON.stringify(view.extraFolders.map((f) => ({ service: f.service, path: f.path })));

  async function act(key: string, fn: () => Promise<unknown>, ok?: string) {
    setBusy(key);
    setError(null);
    setNotice(null);
    try {
      await fn();
      if (ok) setNotice(ok);
      load();
    } catch (err) {
      setError(errorText(err));
    } finally {
      setBusy(null);
    }
  }

  const fullBusy = scopeBusy([last, ...view.history], "full");
  const dbBusy = scopeBusy([last, ...view.history], "database");
  const dbBlock = dbOnlyBlock(d, view.choices, savedExcluded);
  const lastIsDatabase = last !== null && backupScopeOf(last) === "database";
  // Último completo de verdade: o lastSuccessAt do item. O servidor só o atualiza com um completo íntegro (nunca
  // com um "concluído com avisos" incompleto, um agendado sem nada a copiar ou um só do banco); o histórico não basta.
  const fullAt = lastIsDatabase ? view.target.lastSuccessAt : null;

  /**
   * Fazer backup agora (completo) ou Só o banco. Com outro backup rodando, o
   * pedido entra na fila (o servidor devolve o registro "Na fila").
   */
  /** "Detectar de novo" do atalho perto dos botões: o retorno aparece ali mesmo. */
  async function detectFromRun() {
    setBusy("detect");
    setRunError(null);
    setRunNotice(null);
    try {
      await apiFetch(`/api/backups/projects/${projectId}/detect`, { method: "POST" });
      setRunNotice(t("backups.project.detectionUpdated"));
    } catch (err) {
      setRunError({ text: errorText(err) });
    } finally {
      setBusy(null);
      load();
    }
  }

  /** Com bancos para escolher (lista conhecida num servidor marcado), abre a janela; senão, começa direto. */
  function askBackup(scope: BackupScope) {
    if (choosableServers(d, view!.choices).length > 0) setRunDialog(scope);
    else void runBackup(scope, null);
  }

  async function runBackup(scope: BackupScope, override: BackupExcludedDatabases | null) {
    const key = scope === "database" ? "runDb" : "run";
    setRunDialog(null);
    setBusy(key);
    setRunError(null);
    setRunNotice(null);
    try {
      const body = { ...(scope === "database" ? { scope } : {}), ...(override ? { excludedDatabases: override } : {}) };
      const record = await apiFetch<BackupRecord>(`/api/backups/targets/project:${projectId}/run`, {
        method: "POST",
        ...(Object.keys(body).length > 0 ? { body: JSON.stringify(body) } : {}),
      });
      const queuedBehind = record?.status === "queued";
      setRunNotice(
        t(
          scope === "database"
            ? queuedBehind
              ? "backups.project.dbOnly.queued"
              : "backups.project.dbOnly.started"
            : queuedBehind
              ? "backups.project.queuedBehind"
              : "backups.project.queued",
        ),
      );
    } catch (err) {
      const code = err instanceof ApiRequestError ? err.code : null;
      if (scope === "database" && code === "detection_failed") {
        setRunError({ text: t("backups.project.dbOnly.detectionFailed"), detail: err instanceof Error && err.message ? err.message : undefined });
      } else if (scope === "database" && code === "no_databases") {
        setRunError({ text: t("backups.project.dbOnly.noDatabases") });
      } else {
        setRunError({ text: errorText(err) });
      }
    } finally {
      setBusy(null);
      // o servidor pode ter detectado de novo (só do banco): a aba mostra o que ele encontrou
      load();
    }
  }

  // Bancos desmarcados: só dos servidores com lista conhecida (o resto fica como está no servidor); nomes que não
  // existem mais na lista saem da escolha ao salvar.
  const excludedPayload = (): BackupExcludedDatabases | undefined => {
    const out: BackupExcludedDatabases = {};
    for (const db of d?.databases ?? []) {
      if (!allowsDatabaseChoice(db.engine) || !Array.isArray(db.databases)) continue;
      const known = new Set(db.databases.map((x) => x.name));
      out[db.id] = [...new Set(excluded[db.id] ?? [])].filter((n) => known.has(n)).sort();
    }
    return Object.keys(out).length > 0 ? out : undefined;
  };
  const saveItems = () =>
    act(
      "save",
      () => {
        const excludedDatabases = excludedPayload();
        return apiFetch(`/api/backups/targets/project:${projectId}`, {
          method: "PUT",
          body: JSON.stringify({ choices, ...(excludedDatabases ? { excludedDatabases } : {}), extraFolders: extras }),
        });
      },
      t("backups.project.itemsSaved"),
    );

  function toggleDatabase(serverId: string, name: string, on: boolean) {
    const cur = new Set(excluded[serverId] ?? []);
    if (on) cur.delete(name);
    else cur.add(name);
    setExcluded({ ...excluded, [serverId]: [...cur].sort() });
  }

  return (
    <div className="flex flex-col gap-6" data-testid="project-backups">
      {emailOn && (
        <section data-testid="project-email-backup" aria-labelledby="bk-email-title" className="flex flex-col gap-3 rounded-lg border p-4 text-sm">
          <div className="flex flex-wrap items-center gap-2">
            <h2 id="bk-email-title" className="flex items-center gap-2 text-base font-semibold">
              <Mail className="h-4 w-4 text-violet-400" aria-hidden /> {t("backups.project.email.title")}
            </h2>
            <Badge data-testid="project-email-backup-badge" variant={emailState === "active" ? "success" : "outline"}>
              {t(EMAIL_BADGE[emailState])}
            </Badge>
          </div>
          <p>{t("backups.project.email.scope")}</p>
          <p
            data-testid={emailState === "active" ? "project-email-backup-note" : "project-email-backup-off"}
            role="note"
            className={emailState === "active" ? undefined : "flex items-start gap-2 rounded-md border border-amber-500/30 bg-amber-500/5 px-3 py-2 text-amber-400"}
          >
            {emailState !== "active" && <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0" aria-hidden />}
            <span>
              <Trans
                k={EMAIL_NOTE[emailState]}
                params={{ reason: emailTarget?.pausedReason ?? "" }}
                components={{ link: <Link to={emailState === "unavailable" ? "/mail" : "/settings/backups"} className="underline underline-offset-2" /> }}
              />
            </span>
          </p>
          <p className="text-muted-foreground">{t("backups.project.email.independent")}</p>
          {emailTarget && emailTarget.enabled && emailTarget.available && (
            <ul data-testid="project-email-backup-details" className="flex flex-col gap-0.5 text-muted-foreground">
              <li>{t("backups.project.email.frequency", { hours: emailTarget.frequencyHours })}</li>
              <li>{emailTarget.lastSuccessAt ? t("backups.project.email.last", { when: when(emailTarget.lastSuccessAt) }) : t("backups.project.email.lastNever")}</li>
              <li>
                {emailTarget.lastRemoteVerifiedAt
                  ? t("backups.project.email.remoteChecked", { when: when(emailTarget.lastRemoteVerifiedAt) })
                  : t("backups.project.email.remoteNever")}
              </li>
            </ul>
          )}
          <div className="flex flex-wrap gap-2">
            <Button asChild variant="outline" size="sm">
              <Link to="/settings/backups">{t("backups.project.email.open")}</Link>
            </Button>
            {emailTarget?.available && (
              <Button size="sm" variant="outline" disabled={emailRun.state === "running" || !status.archiverAvailable} onClick={() => void runEmailBackup()}>
                {emailRun.state === "running" ? <Loader2 className="h-4 w-4 animate-spin" /> : <HardDrive className="h-4 w-4" />} {t("backups.project.email.runNow")}
              </Button>
            )}
          </div>
          {emailRun.state === "running" && <p role="status" className="text-muted-foreground">{t("backups.project.email.running")}</p>}
          {emailRun.state === "ok" && <p role="status" data-testid="project-email-run-ok" className="text-emerald-400">{t("backups.project.email.queued")}</p>}
          {emailRun.state === "error" && <p role="alert" data-testid="project-email-run-error" className="text-destructive">{t("backups.project.email.runError", { error: emailRun.error ?? "" })}</p>}
        </section>
      )}
      <section data-testid="project-backup-section" aria-labelledby="bk-project-title" className="flex flex-col gap-4">
        <div className="flex flex-col gap-1">
          <div className="flex flex-wrap items-center gap-2">
            <h2 id="bk-project-title" className="text-base font-semibold">
              {t("backups.project.projectSection.title")}
            </h2>
            <Badge data-testid="project-backup-badge" variant={view.target.enabled ? "success" : "outline"}>
              {view.target.enabled ? t("backups.project.projectSection.on") : t("backups.project.projectSection.off")}
            </Badge>
          </div>
          <p className="text-sm text-muted-foreground">
            {t("backups.project.projectSection.description")}
            {emailOn && <> {t("backups.project.projectSection.emailNote")}</>}
          </p>
        </div>
      <Card>
        <CardHeader>
          <CardTitle className="flex items-center gap-2 text-base">
            <Database className="h-4 w-4 text-sky-400" /> {t("backups.project.items.title")}
          </CardTitle>
          <CardDescription>{t("backups.project.items.description")}</CardDescription>
        </CardHeader>
        <CardContent className="flex flex-col gap-4 text-sm">
          {!d && <p className="text-muted-foreground">{t("backups.project.notDetected")}</p>}
          {nothingToCopy && (
            <p data-testid="project-nothing-to-copy" className="text-muted-foreground">
              {t(!emailOn ? "backups.project.nothingToCopy" : emailState === "active" ? "backups.project.nothingToCopyEmailActive" : "backups.project.nothingToCopyEmailInactive")}
            </p>
          )}
          {d?.error && (
            <p className="flex items-start gap-2 text-amber-400">
              <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0" /> {d.error}
            </p>
          )}
          {d && (
            <>
              <section className="flex flex-col gap-2">
                <h3 className="font-medium">{t("backups.project.databases")}</h3>
                {d.databases.length === 0 && <p className="text-muted-foreground">{t("backups.project.noDatabases")}</p>}
                {d.databases.map((db) => (
                  <div key={db.id} className="flex flex-col gap-1.5">
                  <label className="flex items-start gap-2">
                    <input
                      type="checkbox"
                      className="mt-1 h-4 w-4 shrink-0 accent-sky-600"
                      checked={chosen(db.id, db.defaultSelected)}
                      onChange={(e) => setChoices({ ...choices, [db.id]: e.target.checked })}
                    />
                    <span className="min-w-0">
                      <span className="font-medium">
                        {t("backups.project.dbService", { engine: BACKUP_ENGINE_LABELS[db.engine], service: db.service })}
                      </span>
                      {db.databaseName && <span className="text-muted-foreground">{t("backups.project.dbName", { name: db.databaseName })}</span>}
                      <span className="block text-muted-foreground">{db.method}</span>
                      {db.engine === "redis" && (
                        <span className="block text-muted-foreground">{t("backups.project.redisHint")}</span>
                      )}
                      {db.detectedBy && db.detectedBy !== "image" && (
                        <span className="block text-muted-foreground">{t(db.detectedBy === "probe" ? "backups.project.detectedByProbe" : "backups.project.detectedBySignals")}</span>
                      )}
                    </span>
                  </label>
                  {allowsDatabaseChoice(db.engine) && chosen(db.id, db.defaultSelected) && (
                    <ServerDatabases db={db} excluded={excluded[db.id] ?? []} onToggle={(name, on) => toggleDatabase(db.id, name, on)} />
                  )}
                  </div>
                ))}
              </section>

              <section className="flex flex-col gap-2">
                <h3 className="font-medium">{t("backups.project.mounts")}</h3>
                {d.mounts.length === 0 && !d.sourceFolder && <p className="text-muted-foreground">{t("backups.project.noMounts")}</p>}
                {d.sourceFolder && (
                  <label className="flex items-start gap-2">
                    <input
                      type="checkbox"
                      className="mt-1 h-4 w-4 shrink-0 accent-sky-600"
                      checked={chosen("src", true)}
                      onChange={(e) => setChoices({ ...choices, src: e.target.checked })}
                    />
                    <span className="min-w-0 break-words">
                      <span className="font-medium">{t("backups.project.sourceCode")}</span> <span className="text-muted-foreground">· {formatBytes(d.sourceFolder.sizeBytes)}</span>
                      <span className="block text-muted-foreground">{t("backups.project.sourceHint")}</span>
                    </span>
                  </label>
                )}
                {d.mounts.map((m) => (
                  <label key={m.id} className="flex items-start gap-2">
                    <input
                      type="checkbox"
                      className="mt-1 h-4 w-4 shrink-0 accent-sky-600"
                      disabled={m.coveredByDump}
                      checked={m.coveredByDump ? false : chosen(m.id, m.defaultSelected)}
                      onChange={(e) => setChoices({ ...choices, [m.id]: e.target.checked })}
                    />
                    <span className="min-w-0 break-words">
                      <span className="font-medium">{m.destination}</span>{" "}
                      <span className="text-muted-foreground">
                        {t(m.type === "volume" ? "backups.project.mountVolume" : "backups.project.mountFolder", {
                          service: m.service,
                          source: m.source,
                          size: formatBytes(m.sizeBytes),
                        })}
                      </span>
                      <span className={cn("block", m.suspectedDatabase ? "text-amber-400" : "text-muted-foreground")}>{m.reason}</span>
                    </span>
                  </label>
                ))}
              </section>

              <section className="flex flex-col gap-2">
                <h3 className="font-medium">{t("backups.project.extras")}</h3>
                {extras.length === 0 && <p className="text-muted-foreground">{t("backups.project.noExtras")}</p>}
                {extras.map((x, i) => (
                  <div key={`${x.service}:${x.path}`} className="flex items-center gap-2">
                    <span className="min-w-0 flex-1 break-words">
                      <code>{x.path}</code> <span className="text-muted-foreground">{t("backups.project.extraService", { service: x.service })}</span>
                    </span>
                    <Button variant="ghost" size="sm" aria-label={t("backups.project.removeExtra", { path: x.path })} onClick={() => setExtras(extras.filter((_, j) => j !== i))}>
                      <Trash2 className="h-4 w-4" />
                    </Button>
                  </div>
                ))}
                {services.length > 0 && (
                  <div className="flex flex-col gap-2 sm:flex-row sm:items-end">
                    <div className="flex flex-col gap-1.5">
                      <label htmlFor="bk-extra-service" className="text-muted-foreground">
                        {t("backups.project.service")}
                      </label>
                      <select
                        id="bk-extra-service"
                        className="h-9 rounded-md border border-input bg-transparent px-2 text-sm"
                        value={newService || services[0]}
                        onChange={(e) => setNewService(e.target.value)}
                      >
                        {services.map((s) => (
                          <option key={s} value={s} className="bg-background">
                            {s}
                          </option>
                        ))}
                      </select>
                    </div>
                    <div className="flex min-w-0 flex-1 flex-col gap-1.5">
                      <label htmlFor="bk-extra-path" className="text-muted-foreground">
                        {t("backups.project.containerPath")}
                      </label>
                      <Input id="bk-extra-path" placeholder="/app/storage" value={newPath} onChange={(e) => setNewPath(e.target.value)} spellCheck={false} />
                    </div>
                    <Button
                      variant="outline"
                      disabled={!newPath.trim().startsWith("/")}
                      onClick={() => {
                        setExtras([...extras, { service: newService || services[0]!, path: newPath.trim() }]);
                        setNewPath("");
                      }}
                    >
                      <FolderPlus className="h-4 w-4" /> {t("backups.project.addFolder")}
                    </Button>
                  </div>
                )}
              </section>

              {d.unsavedWrites.length > 0 && (
                <div data-testid="unsaved-writes" className="flex flex-col gap-1 rounded-md border border-amber-500/40 bg-amber-500/10 p-3 text-amber-200">
                  <p className="flex items-start gap-2 font-medium">
                    <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0" /> {t("backups.project.unsavedTitle")}
                  </p>
                  {d.unsavedWrites.map((u) => (
                    <p key={u.service}>
                      <Trans
                        k="backups.project.unsavedLine"
                        params={{ service: u.service, count: u.count, samples: u.samples.slice(0, 3).join(", ") }}
                        components={{ code: <code /> }}
                      />
                    </p>
                  ))}
                  <p className="text-amber-200/80">{t("backups.project.unsavedHint")}</p>
                </div>
              )}
              <p className="text-xs text-muted-foreground">{t("backups.project.detectedAt", { when: when(d.detectedAt) })}</p>
            </>
          )}
          <Feedback error={error} notice={notice} />
          <div className="flex flex-wrap gap-2">
            {d && (
              <Button onClick={() => void saveItems()} disabled={!dirty || busy !== null}>
                {busy === "save" && <Loader2 className="h-4 w-4 animate-spin" />} {t("backups.project.saveItems")}
              </Button>
            )}
            <Button
              variant="outline"
              onClick={() => void act("detect", () => apiFetch(`/api/backups/projects/${projectId}/detect`, { method: "POST" }), t("backups.project.detectionUpdated"))}
              disabled={busy !== null}
            >
              {busy === "detect" ? <Loader2 className="h-4 w-4 animate-spin" /> : <RefreshCw className="h-4 w-4" />} {t("backups.project.detectAgain")}
            </Button>
          </div>
        </CardContent>
      </Card>

      {view.restoreCheck && <RestoreCheckCard projectId={projectId} view={view.restoreCheck} onChanged={load} />}

      <Card>
        <CardHeader>
          <CardTitle className="flex items-center gap-2 text-base">
            <HardDrive className="h-4 w-4 text-violet-400" /> {t("backups.project.frequency.title")}
          </CardTitle>
          <CardDescription>
            {view.destinationConnected ? (
              t("backups.project.frequency.connected")
            ) : (
              <>
                {t("backups.project.frequency.vpsOnly")}{" "}
                <Link to="/settings/backups" className="underline underline-offset-2">
                  {t("backups.project.frequency.connect")}
                </Link>
              </>
            )}
          </CardDescription>
        </CardHeader>
        <CardContent className="flex flex-col gap-4 text-sm">
          {view.target.pausedReason && (
            <p className="text-xs text-amber-400" data-testid="project-paused">
              {view.target.pausedReason}
            </p>
          )}
          <div className="flex flex-wrap items-center gap-2" data-testid="project-settings-source">
            {view.target.followsDefaults !== false ? (
              <>
                <Badge variant="secondary">{t("backups.project.followsDefaults")}</Badge>
                <span className="text-muted-foreground">
                  <Trans
                    k="backups.project.followsDefaultsHelp"
                    components={{
                      link: (children) => (
                        <Link to="/settings/backups" className="underline underline-offset-2">
                          {children}
                        </Link>
                      ),
                    }}
                  />
                </span>
              </>
            ) : (
              <>
                <Badge variant="outline">{t("backups.project.ownSettings")}</Badge>
                <Button
                  variant="outline"
                  size="sm"
                  disabled={busy !== null}
                  onClick={() =>
                    void act(
                      "defaults",
                      () => apiFetch(`/api/backups/targets/project:${projectId}/use-defaults`, { method: "POST" }),
                      t("backups.project.backToDefaultsDone"),
                    )
                  }
                >
                  {busy === "defaults" && <Loader2 className="h-4 w-4 animate-spin" />} {t("backups.project.backToDefaults")}
                </Button>
              </>
            )}
          </div>
          <TargetSettings
            key={`${view.target.enabled}-${view.target.frequencyHours}-${view.target.localKeep}-${view.target.remoteKeep}`}
            target={view.target}
            remote={view.destinationConnected}
            timezone={status.timezone}
            backupHour={status.backupHour}
            onSaved={load}
          />
          <div className="flex flex-wrap items-center gap-2">
            <span className="text-muted-foreground">{t("backups.lastBackup.label")}</span>
            {last ? (
              <>
                <ScopeBadge scope={last.scope} />
                <RecordBadge record={last} /> <span>{when(last.finishedAt ?? last.queuedAt)}</span>
              </>
            ) : (
              <span>{t("backups.lastBackup.none")}</span>
            )}
            {view.target.lastRemoteVerifiedAt && <Badge variant="success">{t("backups.project.remoteVerifiedAt", { when: when(view.target.lastRemoteVerifiedAt) })}</Badge>}
          </div>
          <BackupProgressBar record={last} className="-mt-1" />
          <CancelNote record={last} className="-mt-1" />
          <BackupCancelButton record={last} onCancelled={load} className="-mt-1 self-start" />
          {lastIsDatabase && (
            <p data-testid="project-last-full" className="-mt-2 text-muted-foreground">
              {fullAt ? t("backups.project.lastFull", { when: when(fullAt) }) : t("backups.project.lastFullNone")}
            </p>
          )}
          <div className="flex flex-wrap gap-2">
            <Button variant="info" disabled={busy !== null || fullBusy || !status.archiverAvailable} onClick={() => askBackup("full")}>
              {busy === "run" || fullBusy ? <Loader2 className="h-4 w-4 animate-spin" /> : <HardDrive className="h-4 w-4" />} {t("backups.action.backupNow")}
            </Button>
            {dbBlock === null && (
              <Button
                variant="outline"
                data-testid="db-only-run"
                disabled={busy !== null || dbBusy || !status.archiverAvailable}
                onClick={() => askBackup("database")}
              >
                {busy === "runDb" || dbBusy ? <Loader2 className="h-4 w-4 animate-spin" /> : <Database className="h-4 w-4" />} {t("backups.project.dbOnly.button")}
              </Button>
            )}
            <Button variant="outline" onClick={() => setRestoring(true)}>
              <RotateCcw className="h-4 w-4" /> {t("backups.action.restore")}
            </Button>
            <Button variant="outline" data-testid="upload-restore-open" onClick={() => setUploading(true)}>
              <Upload className="h-4 w-4" /> {t("backups.uploadRestore.open")}
            </Button>
            <VerifyAllButton target={`project:${projectId}`} onQueued={load} disabled={!status.archiverAvailable || !last} />
          </div>
          {runNotice && (
            <p role="status" data-testid="project-run-notice" className="text-emerald-400">
              {runNotice}
            </p>
          )}
          {runError && (
            <div role="alert" data-testid="project-run-error" className="flex flex-col gap-0.5 text-destructive">
              <span>{runError.text}</span>
              {runError.detail && <span className="text-xs text-muted-foreground">{t("backups.project.dbOnly.detectionFailedDetail", { reason: runError.detail })}</span>}
            </div>
          )}
          {dbBlock === null ? (
            <p className="text-xs text-muted-foreground" data-testid="db-only-hint">
              {t("backups.project.dbOnly.hint")}
            </p>
          ) : (
            <div data-testid="db-only-unavailable" className="flex flex-wrap items-center gap-2 text-xs text-muted-foreground">
              <span>{t(DB_ONLY_BLOCK[dbBlock])}</span>
              {dbBlock !== "noneMarked" && dbBlock !== "allExcluded" && (
                <Button
                  variant="outline"
                  size="sm"
                  disabled={busy !== null}
                  data-testid="db-only-detect"
                  onClick={() => void detectFromRun()}
                >
                  {busy === "detect" ? <Loader2 className="h-4 w-4 animate-spin" /> : <RefreshCw className="h-4 w-4" />} {t("backups.project.detectAgain")}
                </Button>
              )}
            </div>
          )}
          <BackupTimezoneNote status={status} />
        </CardContent>
      </Card>

      <Card>
        <CardHeader>
          <CardTitle className="text-base">{t("backups.project.history")}</CardTitle>
        </CardHeader>
        <CardContent>
          <HistoryList records={view.history} showTarget={false} empty={t("backups.project.historyEmpty")} onVerify={load} />
        </CardContent>
      </Card>
      </section>

      {restoring && (
        <RestoreDialog
          target={{ id: `project:${projectId}`, kind: "project", name: projectName }}
          allowRedeploy
          onClose={() => setRestoring(false)}
          onFinished={load}
        />
      )}
      {runDialog && d && (
        <BackupRunDialog
          scope={runDialog}
          detection={d}
          savedChoices={view.choices}
          savedExcluded={savedExcluded}
          onCancel={() => setRunDialog(null)}
          onStart={(override) => void runBackup(runDialog, override)}
        />
      )}
      {uploading && <UploadRestoreDialog projectId={projectId} projectName={projectName} onClose={() => setUploading(false)} onFinished={load} />}
    </div>
  );
}

/**
 * Os bancos dentro de um servidor marcado (Postgres, MySQL/MariaDB), com o tamanho: todos marcados por padrão; o que
 * a pessoa desmarca fica fora dos backups. Sem lista (detecção antiga, servidor parado, erro), diz o porquê.
 */
function ServerDatabases({ db, excluded, onToggle }: { db: DetectedDatabase; excluded: string[]; onToggle: (name: string, on: boolean) => void }) {
  const { t } = useI18n();
  const out = new Set(excluded);
  const list = db.databases;
  return (
    <div className="ml-6 flex flex-col gap-1 border-l border-border pl-3" data-testid={`db-list-${db.service}`}>
      <span className="font-medium">{t("backups.project.dbList.title")}</span>
      {list === undefined && <span className="text-muted-foreground">{t("backups.project.dbList.unknown")}</span>}
      {list === null && <span className="text-amber-400">{t("backups.project.dbList.error", { reason: db.databasesError ?? "" })}</span>}
      {Array.isArray(list) && list.length === 0 && <span className="text-muted-foreground">{t("backups.project.dbList.empty")}</span>}
      {Array.isArray(list) && list.length > 0 && (
        <>
          <span className="text-muted-foreground">{t("backups.project.dbList.hint")}</span>
          {list.map((x) => (
            <label key={x.name} className="flex items-center gap-2">
              <input type="checkbox" className="h-4 w-4 shrink-0 accent-sky-600" checked={!out.has(x.name)} onChange={(e) => onToggle(x.name, e.target.checked)} />
              <span className="min-w-0 break-all">{t("backups.project.dbList.item", { name: x.name, size: formatBytes(x.sizeBytes) })}</span>
            </label>
          ))}
          {allDatabasesExcluded(db, excluded) && (
            <p className="flex items-start gap-2 text-amber-400" role="note" data-testid={`db-list-all-excluded-${db.service}`}>
              <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0" aria-hidden /> {t("backups.project.dbList.allExcluded")}
            </p>
          )}
        </>
      )}
      {!Array.isArray(list) && excluded.length > 0 && (
        <span className="text-muted-foreground" data-testid={`db-list-saved-out-${db.service}`}>
          {t("backups.project.dbList.savedOut", { names: excluded.join(", ") })}
        </span>
      )}
    </div>
  );
}
