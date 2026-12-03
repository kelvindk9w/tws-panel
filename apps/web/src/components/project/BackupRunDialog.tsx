import { useState } from "react";
import {
  BACKUP_ENGINE_LABELS,
  allDatabasesExcluded,
  allowsDatabaseChoice,
  type BackupExcludedDatabases,
  type BackupScope,
  type DetectedDatabase,
  type ProjectBackupDetection,
} from "@paas/core";
import { useI18n } from "@/i18n";
import { Button } from "@/components/ui/button";
import { formatBytes, when } from "@/components/backups/backup-ui";
import { AlertTriangle, Database, HardDrive } from "lucide-react";

/** Servidores com lista de bancos conhecida, entre os marcados na escolha salva: o que dá para escolher na janela. */
export function choosableServers(detection: ProjectBackupDetection | null, savedChoices: Record<string, boolean>): DetectedDatabase[] {
  if (!detection) return [];
  return detection.databases.filter(
    (db) => (savedChoices[db.id] ?? db.defaultSelected) && allowsDatabaseChoice(db.engine) && Array.isArray(db.databases) && db.databases.length > 0,
  );
}

/** Desmarcados de um servidor, só entre os bancos da lista (nomes que sumiram do servidor não contam), em ordem. */
function excludedAmongList(db: DetectedDatabase, names: readonly string[] | undefined): string[] {
  const known = new Set((db.databases ?? []).map((d) => d.name));
  return [...new Set(names ?? [])].filter((n) => known.has(n)).sort();
}

/**
 * Janela de "Fazer backup agora" e "Só o banco": a lista dos bancos de cada servidor marcado, já com a escolha
 * salva. O que muda aqui vale só para esta execução (vai no pedido; a configuração não muda).
 * `onStart(null)` = a escolha salva, sem mudança.
 */
export function BackupRunDialog({
  scope,
  detection,
  savedChoices,
  savedExcluded,
  onCancel,
  onStart,
}: {
  scope: BackupScope;
  detection: ProjectBackupDetection;
  savedChoices: Record<string, boolean>;
  savedExcluded: BackupExcludedDatabases;
  onCancel: () => void;
  onStart: (override: BackupExcludedDatabases | null) => void;
}) {
  const { t } = useI18n();
  const servers = choosableServers(detection, savedChoices);
  const [excluded, setExcluded] = useState<BackupExcludedDatabases>(() =>
    Object.fromEntries(servers.map((db) => [db.id, excludedAmongList(db, savedExcluded[db.id])])),
  );
  const changed = servers.some((db) => JSON.stringify(excludedAmongList(db, excluded[db.id])) !== JSON.stringify(excludedAmongList(db, savedExcluded[db.id])));
  // Só do banco: precisa sobrar algum banco (um servidor sem lista ou de outro motor conta como "tem").
  const marked = detection.databases.filter((db) => savedChoices[db.id] ?? db.defaultSelected);
  const nothingLeft = scope === "database" && marked.every((db) => allDatabasesExcluded(db, excluded[db.id] ?? savedExcluded[db.id]));

  function toggle(db: DetectedDatabase, name: string, on: boolean) {
    const cur = new Set(excluded[db.id] ?? []);
    if (on) cur.delete(name);
    else cur.add(name);
    setExcluded({ ...excluded, [db.id]: [...cur].sort() });
  }

  function start() {
    if (!changed) return onStart(null);
    onStart(Object.fromEntries(servers.map((db) => [db.id, excludedAmongList(db, excluded[db.id])])));
  }

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/70 p-4">
      <div
        role="dialog"
        aria-modal="true"
        aria-label={t(scope === "database" ? "backups.project.runDialog.title.database" : "backups.project.runDialog.title.full")}
        data-testid="backup-run-dialog"
        className="flex max-h-[90vh] w-full max-w-lg flex-col gap-4 overflow-y-auto rounded-xl border border-border bg-background p-5 shadow-2xl"
      >
        <h2 className="flex items-center gap-2 text-lg font-semibold">
          {scope === "database" ? <Database className="h-5 w-5" /> : <HardDrive className="h-5 w-5" />}{" "}
          {t(scope === "database" ? "backups.project.runDialog.title.database" : "backups.project.runDialog.title.full")}
        </h2>
        <p className="text-sm">{t("backups.project.runDialog.intro")}</p>
        <p data-testid="backup-run-only-this-time" role="note" className="rounded-md border border-sky-500/40 bg-sky-500/10 p-3 text-sm text-sky-200">
          {t("backups.project.runDialog.onlyThisTime")}
        </p>
        {servers.map((db) => {
          const out = new Set(excluded[db.id] ?? []);
          const all = allDatabasesExcluded(db, excluded[db.id]);
          return (
            <fieldset key={db.id} className="flex flex-col gap-1.5 text-sm" data-testid={`backup-run-server-${db.service}`}>
              <legend className="mb-1 font-medium">{t("backups.project.dbService", { engine: BACKUP_ENGINE_LABELS[db.engine], service: db.service })}</legend>
              {(db.databases ?? []).map((d) => (
                <label key={d.name} className="flex items-center gap-2">
                  <input
                    type="checkbox"
                    className="h-4 w-4 shrink-0 accent-sky-600"
                    checked={!out.has(d.name)}
                    onChange={(e) => toggle(db, d.name, e.target.checked)}
                  />
                  <span className="min-w-0 break-all">{t("backups.project.dbList.item", { name: d.name, size: formatBytes(d.sizeBytes) })}</span>
                </label>
              ))}
              {all && (
                <p className="flex items-start gap-2 text-amber-400" data-testid="backup-run-all-excluded">
                  <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0" aria-hidden /> {t("backups.project.dbList.allExcluded")}
                </p>
              )}
            </fieldset>
          );
        })}
        <p className="text-xs text-muted-foreground">{t("backups.project.runDialog.detectedAt", { when: when(detection.detectedAt) })}</p>
        {changed && (
          <p className="text-sm text-sky-300" data-testid="backup-run-changed">
            {t("backups.project.runDialog.changed")}
          </p>
        )}
        {nothingLeft && (
          <p role="alert" className="flex items-start gap-2 text-sm text-amber-400" data-testid="backup-run-nothing">
            <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0" aria-hidden /> {t("backups.project.runDialog.nothing")}
          </p>
        )}
        <div className="flex flex-wrap justify-end gap-2">
          <Button variant="outline" onClick={onCancel}>
            {t("backups.action.cancel")}
          </Button>
          <Button variant="info" data-testid="backup-run-start" disabled={nothingLeft} onClick={start}>
            {t("backups.project.runDialog.start")}
          </Button>
        </div>
      </div>
    </div>
  );
}
