/**
 * backup-service.ts — serviço central dos backups (Configurações → Backups e
 * aba Backups de cada projeto).
 *
 * Criado em app.ts e decorado no escopo RAIZ (como as notificações): as rotas
 * de backup, as de projetos (escolha "Fazer backup" na criação, apagar o
 * projeto) e o gancho do deploy (detecção depois de publicar) usam o mesmo
 * objeto.
 *
 * O que faz:
 *  - fila: um backup (ou restauração) por vez, em segundo plano, sem travar
 *    o painel. Cada item vira um registro com etapas, para a tela acompanhar;
 *  - agenda: 03:00 no fuso da VPS e depois a cada 24, 12 ou 6 h (por item);
 *  - cópia na VPS: sempre, sem senha, as N mais recentes (padrão 2) em
 *    data/backups/<pasta>/AAAA-MM-DD_HH-MM.7z (fora do backup do painel);
 *  - cópia externa (S3/R2): cifrada ou não; depois do envio baixa de volta,
 *    confere o hash e abre com o 7-Zip (`7z t`). Só então apaga as antigas
 *    além das N mais recentes (padrão 5). Falhou → não apaga nada e avisa;
 *  - restauração do projeto (bancos e pastas), do e-mail e do painel (este
 *    na subida seguinte, ver panel-restore.ts);
 *  - avisos (notificações): backup que falhou, externo atrasado e o lembrete
 *    trimestral da senha;
 *  - "Conferir" (um backup ou todos): entra na mesma fila. A cópia da VPS é
 *    aberta com `7z t`; a externa é baixada, o tamanho e o hash gravados no
 *    backup são comparados e ela é aberta com a senha. O resultado fica
 *    guardado (data/backups.json) e aparece ao lado de cada backup.
 *
 * Segredos: a chave secreta do armazenamento e a senha dos backups ficam
 * CIFRADAS em data/backups.json (AES-256-GCM, chave própria em
 * data/backups-key, mesmo padrão do token do Telegram). Nunca voltam pela
 * API (a senha só pela revelação com a senha de login) e nunca vão para a
 * auditoria nem para o log. A senha chega ao 7-Zip pela entrada padrão.
 */
import { createCipheriv, createDecipheriv, createHash, randomBytes } from "node:crypto";
import { spawn } from "node:child_process";
import { createReadStream, existsSync } from "node:fs";
import { copyFile, cp, lstat, mkdir, readFile, readdir, readlink, realpath, rename, rm, rmdir, stat, statfs, symlink, writeFile } from "node:fs/promises";
import path from "node:path";
import {
  BACKUP_ALL_TARGETS,
  BACKUP_ENGINE_LABELS,
  BACKUP_FREQUENCIES,
  BACKUP_ROOT_FOLDER,
  DEFAULT_BACKUP_HOUR,
  DEFAULT_LOCAL_KEEP,
  DEFAULT_REMOTE_KEEP,
  MAX_BACKUP_KEEP,
  MAX_BACKUP_PASSWORD_LENGTH,
  MAX_BACKUP_FILE_SEQ,
  MIN_BACKUP_PASSWORD_LENGTH,
  backupFileName,
  backupFileStamp,
  backupFolderFor,
  backupPasswordStrength,
  backupScopeFromFileName,
  backupScopeOf,
  isValidBackupFileName,
  orderBackupFiles,
  parseBackupFileStamp,
  scopedRetentionVictims,
  MAX_EXCLUDED_DATABASES,
  MAX_EXCLUDED_DATABASE_SERVICES,
  allDatabasesExcluded,
  allowsDatabaseChoice,
  isValidDatabaseName,
  type BackupExcludedDatabases,
  type ExcludedDatabasesOfService,
  type BackupScope,
  type BackupStage,
  type BackupApplyDefaultsResult,
  type BackupCatalog,
  type BackupDefaultsRequest,
  type BackupCheckResult,
  type BackupCheckStatus,
  MAIL_SEND_CONTENT_DIRNAME,
  METRICS_MINUTE_DIRNAME,
  type BackupCopyWhere,
  type BackupVerifyItem,
  type BackupVerifyRequest,
  type BackupDatabaseEngine,
  type BackupDestinationInfo,
  type BackupDestinationRequest,
  type BackupFrequencyHours,
  type BackupPoint,
  type BackupProvider,
  type BackupRecord,
  type BackupRestoreRequest,
  type BackupRunStep,
  type BackupsStatus,
  type BackupTargetKind,
  type BackupTargetSettingsRequest,
  type BackupTargetStatus,
  type ExtraBackupFolder,
  type Project,
  type ProjectBackupDetection,
  type ProjectBackupView,
  type ReconciliationId,
  RESTORE_CHECK_FREQUENCIES,
  type DetectedDatabase,
  type DetectedMount,
  RESTORE_CHECK_DEFAULT,
  RESTORE_CHECK_LIMITS,
  type BackupRestoreCheckMark,
  type RestoreCheckDatabaseResult,
  type RestoreCheckReasonCode,
  type RestoreCheckResult,
  type RestoreCheckSettings,
  type RestoreCheckSettingsRequest,
  type RestoreCheckView,
} from "@paas/core";
import {
  RESTORE_CHECK_NOT_RUN,
  RESTORE_CHECK_REASONS,
  firstRestorable,
  frequencyWindowMs,
  isRestoreCheckReason,
} from "./backup-restore-check.js";
import {
  RestoreValidationError,
  dropTempDatabase,
  isSandboxName,
  isTempName,
  validateInSandbox,
  type SandboxDump,
  type SandboxEngine,
  type ValidatedDatabase,
} from "./backup-restore-validate.js";
import { ArchiveError, type ArchiveEntry, type ArchivePart } from "./backup-archive.js";
import type { Readable } from "node:stream";
import { DUMP_COMPRESSION, ZSTD_EXT, dumpCompressionOf, estimateRawBytes, testDump, withDump, type DumpCompression } from "./backup-compress.js";
import {
  ENGINE_PROBE_SCRIPT,
  type EngineProbe,
  PG_DROP,
  PG_GLOBALS_RESTORE,
  PG_RESTORE_TEMP,
  PG_REVERT,
  PG_SPACE,
  PG_SWAP,
  PG_SWAP_FIX,
  PG_SWEEP_LIST,
  REDIS_SAVE,
  buildDetection,
  databaseListScript,
  dumpPlan,
  parseDatabaseList,
  engineFromImage,
  hasDatabaseSignal,
  itemFileName,
  mountId,
  parseEngineProbe,
  restoreScript,
  serviceOf,
} from "./backup-detect.js";
import type { BackupDocker, DumpOutput, ProjectContainer } from "./backup-docker.js";
import { suggestPassphrase } from "./backup-passphrase.js";
import { BackupProgressTracker, NO_PROGRESS, type BackupProgressTrackerOptions } from "./backup-progress.js";
import { StorageError, type BackupStorage, type StoredObject } from "./backup-s3.js";
import { currentSlot, isReminderDue, isRemoteStale, nextSlot, timezoneLabel } from "./backup-schedule.js";
import { httpError } from "./http-error.js";
import { GENERATED_HEADER } from "@paas/deploy";
import { isInsideProjectsDir, isPanelArea } from "./projects-dir.js";
import { loadJson, loadOrCreateKey, withFileLock, writeFileAtomic } from "./json-file.js";
import { CADDY_RELOAD_MARKER_FILE } from "./caddy-restore-reload.js";
import { CADDY_ARCHIVE_DIR, PANEL_PRESERVED, PANEL_RESTORE_DIR, PANEL_RESTORE_MARKER, PANEL_RESTORE_PROGRESS, type PanelRestoreMarker } from "./panel-restore.js";
import type { NotificationEvent } from "./notification-service.js";
import { mailAuthError } from "./mail-auth-error.js";
import { readTarEntry } from "./tar-entry.js";
import { isLegacyStalwartConfig } from "@paas/mailer";

// ---------------------------------------------------------------------------
// Dependências
// ---------------------------------------------------------------------------

export interface Archiver {
  available(): Promise<boolean>;
  /**
   * `opts.onProgress`: porcentagem (0 a 100) de cada etapa da compactação, conforme o 7-Zip informa (`part`: a etapa
   * comprimida ou a dos guardados). `opts.stored`: arquivos já comprimidos (os dumps .zst), só guardados no .7z.
   */
  create(
    archive: string,
    inputs: string[],
    opts: { password?: string | null; onProgress?: (percent: number, part?: ArchivePart) => void; stored?: string[]; signal?: AbortSignal },
  ): Promise<void>;
  /** `signal`: interrompe na hora (o teste de restauração cancelado). Vale para os outros também. */
  test(archive: string, password: string | null, signal?: AbortSignal): Promise<void>;
  /** `only`: extrai só estes caminhos do arquivo. */
  extract(archive: string, outDir: string, password: string | null, only?: string[], signal?: AbortSignal): Promise<void>;
  /** Lista o .tar `entry` de dentro do .7z sem extrair nada no disco; devolve quantas entradas ele tem. Lança se o .tar não abre. */
  listTar(archive: string, password: string | null, entry: string, signal?: AbortSignal): Promise<number>;
  /** Os arquivos do .7z com o tamanho que terão extraídos (`7zz l -slt`), sem extrair nada. */
  list(archive: string, password: string | null, signal?: AbortSignal): Promise<ArchiveEntry[]>;
}

export interface StorageConfig {
  endpoint: string;
  region: string;
  bucket: string;
  accessKeyId: string;
  secretAccessKey: string;
}

export interface BackupProjects {
  list(): Promise<Project[]>;
  get(id: string): Promise<Project | null>;
  /** Pasta do código no servidor (projetos que não vêm do GitHub). */
  srcDir(project: Project): string;
  /** Publica o projeto (do GitHub) e espera o deploy terminar. */
  redeploy(id: string): Promise<void>;
  /**
   * Reserva o projeto (nenhum deploy dele começa enquanto a reserva existir) e devolve a função que a solta.
   * Lança se o projeto já está em deploy. Usado pelo teste de restauração no projeto de destino.
   */
  hold?(id: string, reason?: string): Promise<() => void>;
  /** Marca o projeto como "em manutenção" (restauração em curso): o monitoramento não trata container parado como queda. Devolve a função que solta. */
  maintenance?(slug: string): () => void;
}

/** tar local (pasta do código dos projetos que não vêm do GitHub). */
export interface LocalTar {
  /** `signal`: "Cancelar backup" encerra o tar na hora. */
  create(parent: string, name: string, outFile: string, signal?: AbortSignal): Promise<void>;
  extract(file: string, parent: string): Promise<void>;
}

export interface MailBackupTargets {
  container: string;
  volume: string;
  /** Pasta de dados dentro do container (o volume). */
  dataPath: string;
  /** Pasta da configuração dentro do container. */
  etcPath: string;
  /**
   * Pastas do container que existe agora, quando dependem da imagem dele (troca de versão do Stalwart pendente: o
   * container ainda é o da v0.11, com tudo em /opt/stalwart-mail). Sem esta opção, valem `dataPath` e `etcPath`.
   */
  pathsFor?(container: string): Promise<{ dataPath: string; etcPath: string }>;
  webmailContainer: string;
  webmailVolume: string;
  webmailPath: string;
}

/**
 * Dados do Caddy central (certificados e conta ACME, com CHAVES PRIVADAS).
 * Entram só na cópia externa CIFRADA do painel (ver `caddyForEncryptedCopy`);
 * sem esta opção, o backup do painel não toca no Caddy.
 */
export interface CaddyBackupTargets {
  container: string;
  /** Volume dos dados (paas_caddy_data), onde a restauração devolve os arquivos. */
  volume: string;
  /** Pasta de dados dentro do container (/data). */
  dataPath: string;
}

/** Arquivo dos dados do Caddy em `_caddy/` dentro do .7z do painel (o "_" nunca colide com o diretório de dados). */
export const CADDY_ARCHIVE_FILE = "caddy-data.tar";

export interface BackupAuditSink {
  record(input: { action: string; detail: string; actor?: string; target?: string | null }): Promise<unknown>;
}

export interface BackupServiceOptions {
  dataDir: string;
  projectsDir: string;
  docker: BackupDocker;
  archiver: Archiver;
  storage: (cfg: StorageConfig) => BackupStorage;
  projects: BackupProjects;
  mail: MailBackupTargets;
  /** Dados do Caddy no backup cifrado do painel (certificados e conta do Let's Encrypt). */
  caddy?: CaddyBackupTargets;
  /** Confere a senha de login de quem pede para ver a senha dos backups. */
  verifyLogin: (userId: string, password: string) => Promise<boolean>;
  notify?: (e: NotificationEvent) => void;
  audit?: BackupAuditSink;
  log?: (message: string) => void;
  now?: () => number;
  statfs?: (p: string) => Promise<{ bavail: number; bsize: number; blocks: number }>;
  tar?: LocalTar;
  /** Reinicia o painel (depois de restaurar o painel). */
  restartPanel?: () => void;
  /**
   * Progresso por bytes do backup em andamento (record.progress): intervalo mínimo entre atualizações (padrão
   * 500 ms) e o cálculo da leitura (padrão nextBackupProgress do core; os testes trocam para simular erro).
   */
  progress?: Pick<BackupProgressTrackerOptions, "intervalMs" | "compute">;
  backupHour?: number;
  /** Prazo da consulta do roteiro ao armazenamento (backups de outro painel); padrão 5 s. Só ela: as operações de backup não mudam. */
  foreignCheckTimeoutMs?: number;
  /** Espera entre as tentativas de falar com o banco que acabou de subir. */
  readyDelayMs?: number;
  /** Quanto o backup/restauração do projeto espera um deploy dele terminar (padrão 15 min) e de quanto em quanto tempo olha (padrão 5 s). */
  holdWaitMs?: number;
  holdPollMs?: number;
  /** Prazo do restore do banco no teste de restauração (padrão RESTORE_CHECK_LIMITS.restoreMinutes). */
  restoreCheckTimeoutMs?: number;
  /** Prazo para o banco do container descartável ficar pronto (padrão RESTORE_CHECK_LIMITS.startMinutes). */
  restoreCheckStartTimeoutMs?: number;
  /**
   * Teste de restauração de um projeto que nunca mexeu na opção: ligado ou não (padrão
   * RESTORE_CHECK_DEFAULT.enabled, ligado). Os testes de outras partes do backup passam false.
   */
  restoreCheckDefaultEnabled?: boolean;
  /** Espera antes de reiniciar o painel depois de preparar a restauração (padrão 3 s). */
  restartDelayMs?: number;
  /** Nome do fuso da VPS em uso (Configurações → Fuso horário). */
  timezoneName?: () => string;
  /**
   * O domínio já aponta (DNS) para ESTA VPS? Usado ao restaurar o painel: o
   * acesso pelo IP desativado no painel antigo só continua desativado se o
   * domínio já resolve aqui. Sem a função, conta como "não aponta".
   */
  panelDomainPointsHere?: (domain: string) => Promise<boolean>;
  /**
   * Depois de restaurar, compara o que o backup tinha ATIVO com o que roda
   * nesta VPS e guarda as pendências (webmail, servidor de e-mail, domínio do
   * painel). Só informa: nada é ativado. Ver restore-reconciliation.ts.
   */
  mailAuth?: {
    /** Confere a senha de administração do Stalwart em execução e, se divergente, reaplica a configuração. */
    repair(): Promise<"ok" | "repaired" | "failed" | "unreachable" | "not_running">;
  };
  /**
   * Depois de restaurar o e-mail, cadastra no painel os domínios e caixas que o
   * Stalwart trouxe (o painel lista do seu cadastro, não do Stalwart). Só
   * nomes; nunca senhas. Ver MailService.adoptFromStalwart.
   */
  mailAdopt?: {
    adopt(): Promise<{ domains: string[]; mailboxes: string[]; skipped: string[]; skippedTotal?: number; truncated?: boolean; passwordsRealigned?: number; passwordsReapplied?: number; passwordsFailed?: string[] }>;
  };
  /**
   * Backup do e-mail feito com o servidor ainda na v0.11 (o config.toml dele aponta para /opt/stalwart-mail/data):
   * os dados que voltam são da v0.11 e a versão nova os migra na primeira partida. `mark` registra a conversão pendente
   * (com o servidor parado, antes de pôr os dados de volta; "legacy_container" = o container ainda é o da v0.11 e a troca
   * normal cuida dele); `finish` espera a migração e roda o fim da troca, com o servidor já religado. Ver
   * MailService.markRestoredLegacyData. O plugin do e-mail entrega o serviço da tela (setMailLegacyRestore).
   */
  mailLegacyRestore?: {
    mark(): Promise<"marked" | "legacy_container">;
    finish(): Promise<"none" | "upgraded" | "pending">;
  };
  reconciliation?: {
    planStaged(staged: string): Promise<string[]>;
    markPending(ids: ReconciliationId[], source: "panel" | "email"): Promise<void>;
  };
}

// ---------------------------------------------------------------------------
// Estado em disco
// ---------------------------------------------------------------------------

interface SealedBox {
  iv: string;
  tag: string;
  data: string;
}

interface StoredDestination {
  provider: BackupProvider;
  endpoint: string;
  region: string;
  bucket: string;
  accessKeyId: string;
  secret: SealedBox;
  connectedAt: string;
  testedAt: string | null;
}

interface StoredEncryption {
  enabled: boolean;
  password: SealedBox | null;
  passwordSetAt: string | null;
  acknowledgedAt: string | null;
  lastTestAt: string | null;
  lastTestOk: boolean | null;
  lastReminderAt: string | null;
}

interface StoredTarget {
  enabled: boolean;
  frequencyHours: BackupFrequencyHours;
  localKeep: number;
  remoteKeep: number;
  /** Último horário agendado já atendido (ms). */
  lastSlot: number | null;
  enabledSince: string;
  choices: Record<string, boolean>;
  /** Bancos desmarcados de cada servidor ("db:<serviço>" → nomes). Ausente = todos entram (configuração antiga). */
  excludedDatabases?: BackupExcludedDatabases;
  extraFolders: ExtraBackupFolder[];
  lastSuccessAt: string | null;
  lastRemoteVerifiedAt: string | null;
  /**
   * Último backup COMPLETO que esta instalação enviou ao armazenamento externo
   * e conferiu (a regra do painel novo só olha este, nunca `lastSuccessAt`, que
   * já é preenchido pela cópia na VPS). Painéis de antes do campo: a carga
   * copia `lastRemoteVerifiedAt`, que era gravado nesse mesmo momento.
   */
  lastRemoteSentAt?: string | null;
  lastStaleNoticeAt: string | null;
  /**
   * Só projetos: segue o "Padrão dos projetos" (muda junto com ele). Vira
   * false quando a frequência, as cópias ou o ligado/desligado são salvos
   * na aba do projeto; "Voltar ao padrão" e "Aplicar também" põem true.
   */
  followsDefaults?: boolean;
  /** Painel: por que a última passagem da agenda não enviou backup (ver `tick`). */
  heldReason?: string;
  /** Painel: quantas vezes seguidas a listagem do armazenamento falhou na regra do painel novo. */
  heldFailures?: number;
  /** Painel: o aviso de "backups de outro servidor no armazenamento" já foi dado. */
  heldNotified?: boolean;
  /** Só projetos: teste de restauração do backup numa cópia descartável. */
  restoreCheck?: StoredRestoreCheck;
}

/** O que o painel guarda do teste de restauração de um projeto. */
interface StoredRestoreCheck {
  /** null = a pessoa nunca mexeu: vale o padrão. */
  settings: RestoreCheckSettings | null;
  last: RestoreCheckResult | null;
  /** Último teste "ok" (ISO). */
  lastOkAt?: string | null;
  /** Primeiro teste que terminou sem nunca ter havido "ok" (conta os 7 dias do aviso). */
  firstAt?: string | null;
  /** O aviso "7 dias sem ok" já foi dado (volta a valer depois do próximo "ok"). */
  staleNotified?: boolean;
}

/** Sem nenhum teste "ok" há este tempo, com o teste ligado: um aviso brando. */
const RESTORE_CHECK_STALE_MS = 7 * 24 * 3_600_000;

/**
 * Depois de restaurar o painel de outro servidor: a agenda de projetos e do
 * e-mail fica em pausa até a pessoa restaurar os dados de cada um (ver
 * `holdReason`). `released` = itens já liberados.
 */
interface RestoreHold {
  since: string;
  released: string[];
}

/** "Padrão dos projetos". */
interface StoredDefaults {
  enabled: boolean;
  frequencyHours: BackupFrequencyHours;
  localKeep: number;
  remoteKeep: number;
}

const INITIAL_DEFAULTS: StoredDefaults = { enabled: true, frequencyHours: 24, localKeep: DEFAULT_LOCAL_KEEP, remoteKeep: DEFAULT_REMOTE_KEEP };

/** O que o painel sabe de uma cópia (gravado no backup) e a última conferência. */
interface StoredCopyInfo {
  /** Quando a cópia foi criada (UTC, ISO): a retenção ordena por aqui, não pelo nome (hora local). */
  createdAt?: string;
  sha256?: string;
  size?: number;
  /** Cópia externa: saiu cifrada. */
  encrypted?: boolean;
  check?: BackupCheckResult;
  /**
   * Backup incompleto (ex.: o Redis não confirmou o SAVE): fica guardado,
   * mas não conta como completo — a retenção nunca apaga a última cópia
   * completa por causa dele.
   */
  incomplete?: boolean;
  /** Bancos que ficaram de fora deste backup por escolha (não é incompleto: a retenção não muda). */
  excludedDatabases?: ExcludedDatabasesOfService[];
}

interface StoredFileChecks {
  local?: StoredCopyInfo;
  remote?: StoredCopyInfo;
  /** Último teste de restauração deste arquivo. */
  restoreCheck?: BackupRestoreCheckMark;
}

interface StoredConfig {
  destination: StoredDestination | null;
  encryption: StoredEncryption;
  targets: Record<string, StoredTarget>;
  projectDefaults: StoredDefaults;
  detections: Record<string, ProjectBackupDetection>;
  restoreHold?: RestoreHold | null;
  /** Quando este painel foi restaurado de um backup: o conteúdo dele passou a ser o do backup, não "painel novo vazio". */
  panelRestoredAt?: string | null;
  /** "<pasta>/<arquivo>" → hash, tamanho e a última conferência de cada cópia. */
  checks: Record<string, StoredFileChecks>;
  /**
   * LEGADO (versões que testavam no servidor de banco de outro projeto): bancos temporários que o PAINEL criou
   * (registrados antes do CREATE) e ainda não confirmou como apagados. É a única lista do que essa varredura
   * pode apagar: nunca se apaga por padrão de nome.
   */
  restoreCheckTemp?: Array<{ name: string; destinationId: string }>;
  /** Containers descartáveis do teste de restauração (tws-rc-<id>), registrados ANTES de criar e ainda não confirmados como removidos. */
  restoreCheckSandboxes?: string[];
}

/** O que vai em manifesto.json dentro do .7z (lido de volta na restauração). */
interface ManifestItem {
  type: "database" | "mount" | "extra" | "source" | "email";
  service?: string;
  engine?: BackupDatabaseEngine;
  /**
   * Compressão dos dumps deste item (todos os arquivos dele: `file`, `globalsFile` e os de `databases`). Ausente =
   * dumps puros (.sql, .archive), como nos backups de antes desta versão. Lida com dumpCompressionOf.
   */
  compression?: DumpCompression;
  /**
   * Tamanho do dump de `file` SEM compressão (bytes que saíram do banco). O manifesto pode ter vindo de fora: só uma
   * estimativa (estimateRawBytes), nunca um limite de segurança.
   */
  rawBytes?: number;
  /** Postgres: um arquivo por banco (`rawBytes`: o tamanho sem compressão, como acima). */
  databases?: Array<{ name: string; file: string; rawBytes?: number }>;
  /**
   * MySQL/MariaDB: os bancos que estão no arquivo (um arquivo para todos). Ausente = backup anterior à escolha por
   * banco (o arquivo tem todos os bancos do servidor da época).
   */
  databaseNames?: string[];
  globalsFile?: string;
  /** Tamanho dos papéis (`globalsFile`) sem compressão. */
  globalsRawBytes?: number;
  file?: string;
  destination?: string;
  mountType?: "volume" | "bind";
  source?: string;
  isFile?: boolean;
  part?: "stalwart-data" | "stalwart-etc" | "webmail";
}

interface Manifest {
  version: 1;
  kind: BackupTargetKind;
  name: string;
  projectId?: string;
  slug?: string;
  createdAt: string;
  /**
   * O que o backup leva: "full" (tudo o que está marcado) ou "database" (só os dumps dos bancos do projeto).
   * Manifesto sem o campo (anterior a esta opção): completo; leia com backupScopeOf.
   */
  scope?: BackupScope;
  items: ManifestItem[];
  /**
   * Bancos que ficaram de fora POR ESCOLHA (desmarcados na aba Backups ou só para aquele backup). A restauração não
   * toca neles. Ausente = nenhum (ou manifesto anterior à escolha por banco).
   */
  excludedDatabases?: ExcludedDatabasesOfService[];
}

interface Job {
  record: BackupRecord;
  run: (record: BackupRecord) => Promise<void>;
}

/** Troca do PostgreSQL em andamento: `old` é o banco antigo guardado até o fim (null = o banco não existia). */
interface PendingSwap {
  container: string;
  service: string;
  name: string;
  old: string | null;
  tmp: string;
}

/** Cópia de segurança de antes de restaurar: pasta e o item do manifesto de cada serviço (null = o banco estava vazio). */
interface SafetyCopy {
  dir: string;
  items: Map<string, ManifestItem | null>;
}

/** Reserva do projeto contra deploy (ver holdProjectDuring); `release` é solto no fim da operação. */
interface HoldRef {
  release?: () => void;
}

/** Erro com mensagem para a pessoa (vai para o histórico como está). */
class BackupFailure extends Error {}

/** mongorestore pode sair com código 0 e ainda assim ter falhado em documentos: isso é erro, não aviso. */
export function mongoRestoreFailure(stderr: string): string | null {
  const m = /(\d+) document\(s\) failed to restore/i.exec(stderr);
  if (m && Number(m[1]) > 0) return `${m[1]} documento(s) não puderam ser restaurados no MongoDB.`;
  const failed = stderr.split("\n").find((l) => /\bFailed:/.test(l));
  return failed ? failed.trim().slice(0, 200) : null;
}

/**
 * Nomes de arquivo dentro do .7z: a troca de caracteres ("a b" e "a/b" viram "a_b") podia dar o mesmo nome a dois
 * itens, e o segundo sobrescrevia o primeiro. Repetido (sem diferenciar maiúsculas, por causa do Windows) ganha
 * sufixo: a_b.sql, a_b-2.sql… O manifesto guarda o arquivo de cada item, então a restauração não muda.
 */
function uniqueNamer(): { unique: (dir: string, base: string, ext: string) => string; reserve: (file: string) => void } {
  const used = new Set<string>();
  return {
    reserve: (file) => void used.add(file.toLowerCase()),
    unique: (dir, base, ext) => {
      let name = base;
      for (let n = 2; used.has(`${dir}/${name}${ext}`.toLowerCase()); n++) name = `${base}-${n}`;
      used.add(`${dir}/${name}${ext}`.toLowerCase());
      return `${dir}/${name}${ext}`;
    },
  };
}

/**
 * O projeto não tem nada marcado (ou nada para copiar). No backup pedido à mão
 * é falha; no agendado o painel desliga o automático daquele projeto — repetir
 * "falhou" a cada horário não ajuda.
 */
class NothingToBackup extends BackupFailure {}

/** "Cancelar backup": o backup parou entre um passo e outro (ou o passo foi interrompido). */
class BackupCancelled extends BackupFailure {
  constructor() {
    super("Backup cancelado.");
  }
}

/** Um backup rodando e o seu cancelamento ("Cancelar backup"). */
interface BackupRun {
  /** Interrompe o passo em andamento (dump, cópia, tar, 7-Zip, zstd, envio, download, hash). */
  abort: AbortController;
  /** Pedido de cancelamento (null = ninguém pediu). */
  cancel: { at: string; by: string; stage: BackupStage } | null;
  /** Ponto sem volta (apagar as cópias externas antigas): o pedido que chegar não para mais nada (409). */
  pastReturn: boolean;
}

/** O backup está cifrado com uma senha que o painel não tem. */
class NoPassword extends BackupFailure {}

interface RestoreCheckFile {
  fileName: string;
  source: "local" | "remote";
  sizeBytes: number | null;
  trigger: "auto" | "manual";
  incomplete: boolean;
}

interface RestoreCheckContext {
  checked: { tables: number; rows: number | null; files: number } | null;
  engine: BackupDatabaseEngine | null;
  image: string | null;
  /** Cada banco do backup e o que aconteceu com ele. */
  databases: RestoreCheckDatabaseResult[];
}

/** O teste de restauração em andamento (para "Cancelar teste"). */
interface ActiveRestoreCheck {
  recordId: string;
  projectId: string;
  /** Container descartável de agora (registrado, talvez ainda não criado). */
  sandbox: string | null;
  cancelled: boolean;
  /** Interrompe o processo em andamento (download, 7-Zip, listagem dos .tar). */
  abort: AbortController;
  /** O resultado já foi obtido: um cancelamento que chega agora não o troca. */
  done: boolean;
}

/** O teste de restauração parou: "não executado" (nada foi tocado) ou "falhou". */
class RestoreCheckStop extends Error {
  constructor(
    readonly code: RestoreCheckReasonCode,
    readonly status: "not_run" | "failed" = "not_run",
  ) {
    super(code);
  }
}

/** Arquivo citado no manifesto: só dentro das pastas que o próprio backup cria. */
const MANIFEST_FILE = /^(bancos|volumes|pastas|codigo|email)(\/[A-Za-z0-9._-]+){1,2}$/;

/**
 * Confere cada arquivo que o manifesto cita antes de tocar em qualquer coisa:
 * um backup trocado por alguém com acesso ao armazenamento não pode apontar
 * para fora da pasta extraída (../, link simbólico, caminho absoluto).
 */
async function checkManifestFiles(manifest: Manifest, content: string): Promise<void> {
  // compressão que esta versão não sabe abrir (painel mais novo, manifesto mexido): para antes de mexer em qualquer coisa
  for (const i of manifest.items) {
    try {
      dumpCompressionOf(i.compression);
    } catch (err) {
      throw new BackupFailure(`${reasonOf(err)}. Nada foi alterado.`);
    }
  }
  const root = await realpath(content);
  const files = manifest.items.flatMap((i) => [i.file, i.globalsFile, ...(i.databases ?? []).map((d) => d.file)]).filter((f): f is string => f !== undefined);
  for (const f of files) {
    const bad = () => new BackupFailure(`Este backup tem um caminho inválido ("${f.slice(0, 80)}") e não foi restaurado. O arquivo pode ter sido alterado.`);
    if (!MANIFEST_FILE.test(f) || f.split("/").some((seg) => seg === "." || seg === "..")) throw bad();
    let real: string;
    try {
      real = await realpath(path.join(content, f));
    } catch {
      throw bad();
    }
    if (!real.startsWith(root + path.sep)) throw bad();
  }
}

/** Os dumps comprimidos do manifesto (caminhos dentro do .7z): entram no .7z só guardados. */
function compressedFiles(manifest: Manifest): string[] {
  return manifest.items
    .filter((i) => i.compression !== undefined)
    .flatMap((i) => [i.file, i.globalsFile, ...(i.databases ?? []).map((d) => d.file)])
    .filter((f): f is string => f !== undefined);
}

/** Tamanho de um dump SEM compressão: o do arquivo, num dump puro; num .zst, a estimativa pelo manifesto (estimateRawBytes). */
async function dumpRawSize(file: string, compression: DumpCompression | null, declared: unknown): Promise<number> {
  const size = (await stat(file).catch(ignore))?.size ?? 0;
  return compression ? estimateRawBytes(size, declared) : size;
}

/** Prazo de conferir UM dump .zst por inteiro (zstd -t lê ~250 MB/s; 2 h cobre dumps muito grandes). */
const DUMP_TEST_TIMEOUT_MS = 2 * 60 * 60_000;
const IV_BYTES = 12;
const KEY_BYTES = 32;
const MAX_HISTORY = 200;
const HOUR_MS = 3_600_000;
const REVEAL_LIMIT = 5;
const REVEAL_WINDOW_MS = 15 * 60_000;
const CHECK_FILE = `${BACKUP_ROOT_FOLDER}/_verificacao/senha.7z`;
const MAX_EXTRA_FOLDERS = 20;

/** O registro como vai para o disco: sem o progresso, que é só da memória. */
function withoutProgress(r: BackupRecord): BackupRecord {
  if (!("progress" in r)) return r;
  const { progress: _progress, ...rest } = r;
  return rest;
}

/**
 * Confere e arruma bancos desmarcados vindos de um pedido (configuração ou "só para este backup"): chave
 * "db:<serviço>", lista de nomes válidos (1 a 128 caracteres, sem caractere nulo), sem repetidos, em ordem.
 * Qualquer coisa fora disso é 400 (o nome de um banco é dado de fora e acaba em comando e em nome de arquivo).
 */
export function normalizeExclusions(input: unknown): BackupExcludedDatabases {
  const bad = (why: string) => httpError(400, "invalid_excluded_databases", `Bancos desmarcados inválidos: ${why}.`);
  if (input === null || typeof input !== "object" || Array.isArray(input)) throw bad("esperado um objeto por servidor de banco");
  const entries = Object.entries(input as Record<string, unknown>);
  if (entries.length > MAX_EXCLUDED_DATABASE_SERVICES) throw bad(`no máximo ${MAX_EXCLUDED_DATABASE_SERVICES} servidores`);
  const out: BackupExcludedDatabases = {};
  for (const [key, names] of entries) {
    if (!/^db:[^\0\n/]{1,200}$/.test(key)) throw bad(`servidor "${key.slice(0, 60)}" não reconhecido`);
    if (!Array.isArray(names)) throw bad(`a lista de "${key.slice(3, 60)}" não é uma lista`);
    if (names.length > MAX_EXCLUDED_DATABASES) throw bad(`no máximo ${MAX_EXCLUDED_DATABASES} bancos por servidor`);
    for (const n of names) if (!isValidDatabaseName(n)) throw bad("nome de banco vazio, longo demais ou com caractere inválido");
    out[key] = [...new Set(names as string[])].sort();
  }
  return out;
}

/**
 * Os bancos que a restauração de um serviço vai sobrescrever, pelo manifesto: PostgreSQL = um por arquivo;
 * MySQL/MariaDB = a lista do arquivo (`databaseNames`). null = não se sabe (backup do MySQL de antes da escolha por
 * banco, com o servidor inteiro, ou MongoDB): a cópia de segurança leva tudo, como antes.
 */
function restoredDatabaseNames(manifest: Manifest, service: string): Set<string> | null {
  const items = manifest.items.filter((i) => i.type === "database" && i.service === service);
  const names = new Set<string>();
  for (const i of items) {
    if (i.engine === "postgres") for (const d of i.databases ?? []) names.add(d.name);
    else if ((i.engine === "mysql" || i.engine === "mariadb") && Array.isArray(i.databaseNames)) for (const n of i.databaseNames) names.add(n);
    else return null;
  }
  return items.length > 0 ? names : null;
}

/** O backup deixou bancos de fora por escolha (a cópia de segurança vai levar só uma parte de algum servidor). */
function restoresSubset(manifest: Manifest): boolean {
  return Array.isArray(manifest.excludedDatabases) && manifest.excludedDatabases.length > 0;
}

function formatBytes(n: number): string {
  if (n >= 1024 ** 3) return `${(n / 1024 ** 3).toFixed(1).replace(".", ",")} GB`;
  if (n >= 1024 ** 2) return `${Math.round(n / 1024 ** 2)} MB`;
  return `${Math.max(1, Math.round(n / 1024))} KB`;
}

function reasonOf(err: unknown): string {
  if (err instanceof BackupFailure || err instanceof StorageError || err instanceof ArchiveError) return err.message;
  const raw = err instanceof Error ? err.message : String(err);
  return raw.slice(0, 300);
}

/** Espera `ms`; com `signal` disparado, volta na hora (quem chama confere o cancelamento). */
function abortableSleep(ms: number, signal?: AbortSignal): Promise<void> {
  if (signal?.aborted) return Promise.resolve();
  return new Promise((resolve) => {
    const done = (): void => {
      clearTimeout(timer);
      signal?.removeEventListener("abort", done);
      resolve();
    };
    const timer = setTimeout(done, ms);
    signal?.addEventListener("abort", done, { once: true });
  });
}

/** SHA-256 de um arquivo. `signal`: "Cancelar backup" interrompe a leitura (AbortError). */
async function sha256File(file: string, signal?: AbortSignal): Promise<string> {
  const hash = createHash("sha256");
  for await (const chunk of createReadStream(file, { signal })) hash.update(chunk as Buffer);
  return hash.digest("hex");
}

// Retenção e ordem das cópias: scopedRetentionVictims e orderBackupFiles (@paas/core, backups.ts). Cada escopo
// (completo e só do banco) conta à parte: um backup só do banco nunca faz apagar um completo.

/** Temporários de gravação (atômica ou parcial): nunca entram no backup do painel. */
const TEMP_FILE_RE = /\.(tmp|partial)$/;

/**
 * Copia `src` para `dst` para o backup do painel compactar uma foto parada,
 * e não os arquivos em uso. Cada arquivo é copiado dentro da fila de
 * gravação dele (services/json-file.ts): um store que grava pelo helper
 * nunca é copiado no meio de uma gravação. Arquivo que sumiu entre listar e
 * copiar foi apagado de propósito (não faz parte do estado); arquivo que
 * existe e não pode ser lido faz o backup FALHAR, dizendo qual.
 */
async function snapshotTree(src: string, dst: string, rel: string, onFile?: (bytes: number) => void, signal?: AbortSignal): Promise<void> {
  // "Cancelar backup": para antes do próximo arquivo
  if (signal?.aborted) throw new BackupCancelled();
  let info;
  try {
    info = await lstat(src);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return;
    throw err;
  }
  try {
    if (info.isSymbolicLink()) {
      await symlink(await readlink(src), dst);
    } else if (info.isDirectory()) {
      await mkdir(dst, { mode: info.mode & 0o777 });
      for (const name of await readdir(src)) {
        if (TEMP_FILE_RE.test(name)) continue;
        await snapshotTree(path.join(src, name), path.join(dst, name), `${rel}/${name}`, onFile, signal);
      }
    } else if (info.isFile()) {
      await withFileLock(src, () => copyFile(src, dst));
      onFile?.(info.size);
    }
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    if (code === "ENOENT" && !existsSync(src)) return;
    if (err instanceof BackupFailure) throw err;
    throw new BackupFailure(
      `Não foi possível copiar "${rel}" do diretório de dados do painel (${code === "EACCES" ? "sem permissão de leitura" : reasonOf(err)}). O backup não foi feito e as cópias anteriores foram mantidas.`,
    );
  }
}

async function dirSize(dir: string, skip: (name: string) => boolean = () => false): Promise<number> {
  let total = 0;
  let entries;
  try {
    entries = await readdir(dir, { withFileTypes: true });
  } catch {
    return 0;
  }
  for (const e of entries) {
    if (skip(e.name)) continue;
    const p = path.join(dir, e.name);
    if (e.isDirectory()) total += await dirSize(p);
    else if (e.isFile()) total += (await stat(p)).size;
  }
  return total;
}

function runTar(args: string[], signal?: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    // com `signal`, o Node encerra o tar quando ele dispara (e o "error" abaixo rejeita)
    const child = spawn("tar", args, { stdio: ["ignore", "ignore", "pipe"], ...(signal ? { signal } : {}) });
    let err = "";
    child.stderr.on("data", (c: Buffer) => (err = (err + c.toString()).slice(-2000)));
    child.on("error", (e) => reject(e));
    child.on("close", (code) => (code === 0 ? resolve() : reject(new Error(err.trim() || `tar saiu com código ${code}`))));
  });
}

const defaultTar: LocalTar = {
  create: (parent, name, outFile, signal) => runTar(["-cf", outFile, "-C", parent, name], signal),
  extract: (file, parent) => runTar(["-xf", file, "-C", parent]),
};

function emptyConfig(): StoredConfig {
  return {
    destination: null,
    encryption: {
      enabled: true,
      password: null,
      passwordSetAt: null,
      acknowledgedAt: null,
      lastTestAt: null,
      lastTestOk: null,
      lastReminderAt: null,
    },
    targets: {},
    projectDefaults: { ...INITIAL_DEFAULTS },
    detections: {},
    checks: {},
  };
}

/** Quanto tempo a agenda espera os dados voltarem depois de restaurar o painel. */
/** Pasta (dentro de backups/) das cópias de segurança automáticas de antes de restaurar um banco, e por quanto tempo ficam. */
const SAFETY_DIR = ".antes-da-restauracao";
const SAFETY_KEEP_MS = 7 * 24 * 3600_000;
/** Falha que não muda nada para quem chama (limpeza, parada de contêiner): engole o erro sem criar uma função nova a cada uso. */
const ignore = (): undefined => undefined;

const RESTORE_HOLD_MS = 7 * 24 * HOUR_MS;

function parseRestoreHold(v: unknown): RestoreHold | null {
  if (typeof v !== "object" || v === null) return null;
  const h = v as Partial<RestoreHold>;
  if (typeof h.since !== "string" || Number.isNaN(Date.parse(h.since))) return null;
  return { since: h.since, released: Array.isArray(h.released) ? h.released.filter((x): x is string => typeof x === "string") : [] };
}

/** Caminho com os links resolvidos até onde existe; o que falta fica como está. */
async function realWithMissingTail(p: string): Promise<string> {
  const missing: string[] = [];
  let cur = path.resolve(p);
  while (!existsSync(cur)) {
    const parent = path.dirname(cur);
    if (parent === cur) break;
    missing.unshift(path.basename(cur));
    cur = parent;
  }
  return path.join(await realpath(cur), ...missing);
}

export function projectTargetId(projectId: string): string {
  return `project:${projectId}`;
}

// ---------------------------------------------------------------------------
// Serviço
// ---------------------------------------------------------------------------

export class BackupService {
  private readonly file: string;
  private readonly historyFile: string;
  private readonly keyFile: string;
  readonly backupsDir: string;
  private readonly tmpDir: string;
  private readonly now: () => number;
  private readonly log: (m: string) => void;
  private readonly statfsFn: (p: string) => Promise<{ bavail: number; bsize: number; blocks: number }>;
  private readonly tar: LocalTar;
  private readonly hour: number;
  private readonly readyDelayMs: number;
  private readonly holdWaitMs: number;
  private readonly holdPollMs: number;

  private config: StoredConfig = emptyConfig();
  private history: BackupRecord[] = [];
  private key: Buffer | null = null;
  private loading: Promise<void> | null = null;
  private writing: Promise<void> = Promise.resolve();
  private queue: Job[] = [];
  private running: Job | null = null;
  private rcActive: ActiveRestoreCheck | null = null;
  private idleWaiters: Array<() => void> = [];
  private revealAttempts = new Map<string, number[]>();
  private timer: NodeJS.Timeout | null = null;
  private pruneTimer: NodeJS.Timeout | null = null;
  private archiverOk: boolean | null = null;
  private emailAvailable: boolean | null = null;
  private mailAdopt: BackupServiceOptions["mailAdopt"];
  private mailLegacyRestore: BackupServiceOptions["mailLegacyRestore"];

  constructor(private readonly opts: BackupServiceOptions) {
    this.mailAdopt = opts.mailAdopt;
    this.mailLegacyRestore = opts.mailLegacyRestore;
    this.file = path.join(opts.dataDir, "backups.json");
    this.historyFile = path.join(opts.dataDir, "backups-history.json");
    this.keyFile = path.join(opts.dataDir, "backups-key");
    this.backupsDir = path.join(opts.dataDir, "backups");
    this.tmpDir = path.join(this.backupsDir, ".tmp");
    this.now = opts.now ?? Date.now;
    this.log = opts.log ?? ((m) => console.warn(m));
    this.statfsFn = opts.statfs ?? ((p) => statfs(p));
    this.tar = opts.tar ?? defaultTar;
    this.hour = opts.backupHour ?? DEFAULT_BACKUP_HOUR;
    this.readyDelayMs = opts.readyDelayMs ?? 2000;
    this.holdWaitMs = opts.holdWaitMs ?? 15 * 60_000;
    this.holdPollMs = opts.holdPollMs ?? 5000;
  }

  // -------------------------------------------------------------------------
  // Carga, cifra e gravação
  // -------------------------------------------------------------------------

  private ensureLoaded(): Promise<void> {
    this.loading ??= (async () => {
      await this.loadKey();
      // Erro de leitura NÃO vira "sem configuração": a carga falha e o arquivo
      // fica como está (o destino e a senha dos backups estão nele).
      this.config = await loadJson<StoredConfig>(this.file, {
        empty: emptyConfig,
        parse: (value) => {
          if (typeof value !== "object" || value === null || Array.isArray(value)) return null;
          const raw = value as Partial<StoredConfig>;
          const base = emptyConfig();
          return {
            destination: raw.destination ?? null,
            encryption: { ...base.encryption, ...(raw.encryption ?? {}) },
            targets: raw.targets ?? {},
            projectDefaults: { ...INITIAL_DEFAULTS, ...(raw.projectDefaults ?? {}) },
            detections: raw.detections ?? {},
            checks: raw.checks ?? {},
            restoreHold: parseRestoreHold(raw.restoreHold),
            panelRestoredAt: typeof raw.panelRestoredAt === "string" ? raw.panelRestoredAt : null,
            restoreCheckTemp: Array.isArray(raw.restoreCheckTemp)
              ? raw.restoreCheckTemp.filter((e) => typeof e?.name === "string" && isTempName(e.name) && typeof e.destinationId === "string")
              : [],
            restoreCheckSandboxes: Array.isArray(raw.restoreCheckSandboxes) ? raw.restoreCheckSandboxes.filter((n) => typeof n === "string" && isSandboxName(n)) : [],
          };
        },
        log: this.log,
      });
      // Instalação de antes de `lastRemoteSentAt`: quem já tinha enviado e conferido uma cópia externa continua
      // contando como tendo conteúdo próprio; quem só tinha cópia na VPS (ou nada) não.
      for (const t of Object.values(this.config.targets)) {
        if (typeof t !== "object" || t === null || t.lastRemoteSentAt !== undefined) continue;
        t.lastRemoteSentAt = t.lastRemoteVerifiedAt ?? null;
      }
      // Instalação de antes do "Padrão dos projetos": quem está como o painel
      // criava sozinho (ligado, 24 h, 2 e 5) segue o padrão; o resto ficou
      // assim porque alguém mudou, então é configuração própria.
      for (const [id, t] of Object.entries(this.config.targets)) {
        if (!id.startsWith("project:") || t.followsDefaults !== undefined) continue;
        t.followsDefaults = t.enabled && t.frequencyHours === 24 && t.localKeep === DEFAULT_LOCAL_KEEP && t.remoteKeep === DEFAULT_REMOTE_KEEP;
      }
      if (this.config.destination) {
        try {
          this.open(this.config.destination.secret);
        } catch {
          this.log("Backups: não foi possível decifrar a chave do armazenamento (arquivo ou chave alterados). Conecte o armazenamento de novo.");
          this.config.destination = null;
        }
      }
      if (this.config.encryption.password) {
        try {
          this.open(this.config.encryption.password);
        } catch {
          this.log("Backups: não foi possível decifrar a senha dos backups. Defina a senha de novo.");
          this.config.encryption.password = null;
          this.config.encryption.passwordSetAt = null;
        }
      }
      this.history = await loadJson<BackupRecord[]>(this.historyFile, {
        empty: () => [],
        parse: (raw) => {
          const entries = (raw as { entries?: BackupRecord[] } | null)?.entries;
          return Array.isArray(entries) ? entries : null;
        },
        log: this.log,
      });
      // O painel caiu no meio de uma operação: ela não vai continuar sozinha.
      let interrupted = false;
      /** Testes de restauração que ainda esperavam na fila: nem chegaram a começar. */
      const neverStarted = new Set(this.history.filter((r) => r.operation === "restore_check" && r.status === "queued").map((r) => r.id));
      for (const r of this.history) {
        if (neverStarted.has(r.id)) {
          r.status = "warning";
          r.warnings.push(RESTORE_CHECK_REASONS.restart_before_start);
          r.finishedAt ??= new Date(this.now()).toISOString();
          interrupted = true;
        } else if (r.status === "running" || r.status === "queued") {
          delete r.progress;
          delete r.stage;
          if (r.cancel) {
            // o cancelamento tinha sido pedido (e gravado na hora): o reinício só terminou o que ele já ia parar.
            // A cópia da VPS pode ter sido salva depois do pedido: vale o que o registro diz agora.
            if (r.remote === "uploading") {
              r.remote = "cancelled";
              r.remoteDetail = "A cópia externa foi cancelada (o painel reiniciou durante o envio).";
            }
            BackupService.closeCancelled(r, r.cancel.by, r.cancel.at, r.cancel.stage);
          } else {
            r.status = "failed";
            r.error = "O painel reiniciou durante a operação. Faça de novo.";
          }
          r.finishedAt ??= new Date(this.now()).toISOString();
          interrupted = true;
        }
      }
      // Teste de restauração que ficou "em andamento": não vai terminar sozinho, e o banco de teste pode estar pela metade.
      let restoreInterrupted = false;
      for (const t of Object.values(this.config.targets)) {
        const last = typeof t === "object" && t !== null ? t.restoreCheck?.last : null;
        if (last?.status !== "running") continue;
        const waiting = last.recordId !== null && neverStarted.has(last.recordId);
        last.status = waiting ? "not_run" : "failed";
        last.reasonCode = waiting ? "restart_before_start" : "panel_restarted";
        last.reason = RESTORE_CHECK_REASONS[last.reasonCode];
        last.finishedAt ??= new Date(this.now()).toISOString();
        restoreInterrupted = true;
      }
      // Versão anterior (teste no servidor de outro projeto): destino e códigos que não existem mais.
      for (const t of Object.values(this.config.targets)) {
        const rc = typeof t === "object" && t !== null ? t.restoreCheck : null;
        if (!rc) continue;
        if (rc.settings) rc.settings = { enabled: Boolean(rc.settings.enabled), frequency: (RESTORE_CHECK_FREQUENCIES as readonly string[]).includes(rc.settings.frequency) ? rc.settings.frequency : RESTORE_CHECK_DEFAULT.frequency };
        delete (rc as { notice?: unknown }).notice;
        if (rc.last && rc.last.reasonCode !== null && !isRestoreCheckReason(rc.last.reasonCode)) rc.last.reasonCode = null;
      }
      if (restoreInterrupted) await this.persistQuiet({ config: true });
      if (interrupted) await this.persistQuiet({ history: true });
      await rm(this.tmpDir, { recursive: true, force: true }).catch(() => undefined);
      // Banco temporário (versão anterior) ou container descartável que o painel criou e não chegou a apagar (caiu no meio).
      if ((this.config.restoreCheckTemp ?? []).length > 0) {
        this.inBackground(this.sweepRestoreCheckTemp());
      }
      this.inBackground(this.sweepSandboxes());
    })().catch((err: unknown) => {
      this.loading = null;
      throw err;
    });
    return this.loading;
  }

  /** Chave de cifra: lida (ou criada) uma vez; erro de leitura falha a carga (json-file.ts). */
  private async loadKey(): Promise<void> {
    this.key = await loadOrCreateKey(this.keyFile, KEY_BYTES, {
      log: this.log,
      dependents: async () => {
        try {
          const raw = JSON.parse(await readFile(this.file, "utf8")) as Partial<StoredConfig>;
          const itens = [raw.destination?.secret ? "a chave de acesso ao armazenamento externo" : null, raw.encryption?.password ? "a senha dos backups" : null];
          const achados = itens.filter((i): i is string => i !== null);
          return achados.length > 0 ? achados.join(" e ") : null;
        } catch {
          return null;
        }
      },
    });
  }

  private seal(secret: string, key: Buffer = this.key!): SealedBox {
    const iv = randomBytes(IV_BYTES);
    const cipher = createCipheriv("aes-256-gcm", key, iv);
    const data = Buffer.concat([cipher.update(secret, "utf8"), cipher.final()]);
    return { iv: iv.toString("base64"), tag: cipher.getAuthTag().toString("base64"), data: data.toString("base64") };
  }

  private open(box: SealedBox, key: Buffer = this.key!): string {
    const decipher = createDecipheriv("aes-256-gcm", key, Buffer.from(box.iv, "base64"));
    decipher.setAuthTag(Buffer.from(box.tag, "base64"));
    return Buffer.concat([decipher.update(Buffer.from(box.data, "base64")), decipher.final()]).toString("utf8");
  }

  private async writeJson(file: string, data: unknown): Promise<void> {
    await writeFileAtomic(file, JSON.stringify(data, null, 2) + "\n");
  }

  /**
   * Grava o que mudou. Falha de gravação é PROPAGADA a quem pediu a mudança
   * (configurar destino, senha, frequência…): dizer "salvo" sem ter salvo
   * perderia a configuração no próximo reinício. A fila segue para o próximo.
   */
  private persist(what: { config?: boolean; history?: boolean }): Promise<void> {
    const config = what.config ? structuredClone(this.config) : null;
    const history = what.history ? this.history.slice(-MAX_HISTORY) : null;
    const run = this.writing.then(async () => {
      try {
        if (config) await this.writeJson(this.file, config);
        // O progresso do backup em andamento é só da memória: nunca vai para o disco.
        if (history) await this.writeJson(this.historyFile, { entries: history.map(withoutProgress) });
      } catch (err) {
        this.log(`Backups: não foi possível gravar no disco (${(err as Error).message}).`);
        throw err;
      }
    });
    this.writing = run.catch(() => undefined);
    return run;
  }

  /** Para gravações internas (agendador, fim de operação): registra a falha e segue, sem derrubar quem roda. */
  private persistQuiet(what: { config?: boolean; history?: boolean }): Promise<void> {
    return this.persist(what).catch(() => undefined);
  }

  async flush(): Promise<void> {
    await this.writing;
  }

  private audit(action: string, detail: string, actor: string, target = "backups"): void {
    void this.opts.audit?.record({ action, detail, actor, target })?.catch(() => undefined);
  }

  // -------------------------------------------------------------------------
  // Itens (painel, e-mail, projetos)
  // -------------------------------------------------------------------------

  /** Item sem configuração guardada: projeto nasce com o padrão dos projetos. */
  private target(id: string): StoredTarget {
    let t = this.config.targets[id];
    if (!t) {
      const project = id.startsWith("project:");
      const base = project ? this.config.projectDefaults : INITIAL_DEFAULTS;
      t = {
        enabled: base.enabled,
        frequencyHours: base.frequencyHours,
        localKeep: base.localKeep,
        remoteKeep: base.remoteKeep,
        lastSlot: currentSlot(this.now(), base.frequencyHours, this.hour),
        enabledSince: new Date(this.now()).toISOString(),
        choices: {},
        extraFolders: [],
        lastSuccessAt: null,
        lastRemoteVerifiedAt: null,
        lastRemoteSentAt: null,
        lastStaleNoticeAt: null,
        ...(project ? { followsDefaults: true } : {}),
      };
      this.config.targets[id] = t;
    }
    return t;
  }

  /**
   * Frequência, cópias e ligado/desligado (já validados). Trocar a frequência
   * ou religar recomeça a contagem no horário atual. Devolve o que mudou,
   * para a auditoria.
   */
  private applySettings(t: StoredTarget | StoredDefaults, req: BackupDefaultsRequest): string[] {
    const changes: string[] = [];
    const restart = () => {
      if ("lastSlot" in t) t.lastSlot = currentSlot(this.now(), t.frequencyHours, this.hour);
    };
    if (req.frequencyHours !== undefined && req.frequencyHours !== t.frequencyHours) {
      t.frequencyHours = req.frequencyHours;
      restart();
      changes.push(`a cada ${t.frequencyHours} h`);
    }
    for (const k of ["localKeep", "remoteKeep"] as const) {
      const v = req[k];
      if (v === undefined) continue;
      t[k] = v;
      changes.push(`${k === "localKeep" ? "na VPS" : "fora"}: ${v} cópias`);
    }
    if (req.enabled !== undefined && req.enabled !== t.enabled) {
      t.enabled = req.enabled;
      if (t.enabled) {
        restart();
        if ("enabledSince" in t) t.enabledSince = new Date(this.now()).toISOString();
      }
      changes.push(t.enabled ? "ligado" : "desligado");
    }
    return changes;
  }

  private validateSettings(req: BackupDefaultsRequest): void {
    if (req.frequencyHours !== undefined && !BACKUP_FREQUENCIES.includes(req.frequencyHours)) {
      throw httpError(400, "invalid_frequency", "Frequência inválida: use 24, 12 ou 6 horas.");
    }
    for (const k of ["localKeep", "remoteKeep"] as const) {
      const v = req[k];
      if (v !== undefined && (!Number.isInteger(v) || v < 1 || v > MAX_BACKUP_KEEP)) {
        throw httpError(400, "invalid_keep", `Quantidade de cópias inválida: de 1 a ${MAX_BACKUP_KEEP}.`);
      }
    }
  }

  /**
   * Projeto recém-criado: "Fazer backup: sim/não". Sem escolha ou igual ao
   * padrão = segue o padrão; diferente = configuração própria.
   */
  async initProject(projectId: string, enabled?: boolean): Promise<void> {
    await this.ensureLoaded();
    const t = this.target(projectTargetId(projectId));
    if (enabled !== undefined && enabled !== this.config.projectDefaults.enabled) {
      this.applySettings(t, { enabled });
      t.followsDefaults = false;
    }
    await this.persist({ config: true });
  }

  /** "Padrão dos projetos": grava e leva junto os projetos que seguem o padrão. */
  async updateDefaults(req: BackupDefaultsRequest, actor: string): Promise<void> {
    await this.ensureLoaded();
    this.validateSettings(req);
    const d = this.config.projectDefaults;
    const changes = this.applySettings(d, req);
    let followers = 0;
    for (const p of await this.opts.projects.list()) {
      const t = this.target(projectTargetId(p.id));
      if (!t.followsDefaults) continue;
      this.applySettings(t, d);
      followers++;
    }
    await this.persist({ config: true });
    if (changes.length > 0) {
      const who = followers === 1 ? "1 projeto segue o padrão" : `${followers} projetos seguem o padrão`;
      this.audit("backups.defaults", `Padrão dos projetos: ${changes.join(", ")} (${who}).`, actor);
    }
  }

  /** "Aplicar também nestes projetos": copia o padrão e passa a seguir o padrão. */
  async applyDefaults(projectIds: string[], actor: string): Promise<BackupApplyDefaultsResult> {
    await this.ensureLoaded();
    const applied: BackupApplyDefaultsResult["applied"] = [];
    const missing: string[] = [];
    for (const pid of [...new Set(projectIds)]) {
      const project = await this.opts.projects.get(pid);
      if (!project || project.id !== pid) {
        missing.push(pid);
        continue;
      }
      const t = this.target(projectTargetId(pid));
      this.applySettings(t, this.config.projectDefaults);
      t.followsDefaults = true;
      applied.push({ id: pid, name: project.name });
    }
    await this.persist({ config: true });
    if (applied.length > 0) {
      this.audit("backups.defaults_applied", `Padrão dos projetos aplicado em: ${applied.map((a) => a.name).join(", ")}.`, actor);
    }
    return { applied, missing };
  }

  /** "Voltar ao padrão" na aba do projeto. */
  async useDefaults(id: string, actor: string): Promise<void> {
    await this.ensureLoaded();
    if (!id.startsWith("project:")) throw httpError(400, "not_a_project", "Só projetos seguem o padrão dos projetos.");
    const { name } = await this.resolveTarget(id);
    const t = this.target(id);
    this.applySettings(t, this.config.projectDefaults);
    t.followsDefaults = true;
    await this.persist({ config: true });
    this.audit("backups.settings", `${name}: voltou ao padrão dos projetos.`, actor, name);
  }

  /** Projeto apagado: esquece a configuração (os arquivos de backup ficam). */
  /**
   * Chamado ANTES de apagar um projeto: apaga os bancos temporários do teste de restauração que ele recebeu como
   * destino, enquanto o container ainda existe (o volume de dados sobrevive ao projeto).
   */
  async beforeDeleteProject(projectId: string): Promise<void> {
    await this.ensureLoaded();
    await this.sweepRestoreCheckTemp(projectId);
  }

  async forgetProject(projectId: string): Promise<void> {
    await this.ensureLoaded();
    delete this.config.targets[projectTargetId(projectId)];
    delete this.config.detections[projectId];
    // O container do destino foi embora com o projeto (o volume de dados fica). Se a varredura de antes de apagar não
    // conseguiu apagar o banco temporário, avisa: ele pode continuar no volume.
    const left = (this.config.restoreCheckTemp ?? []).filter((e) => e.destinationId === projectId);
    if (left.length > 0) {
      this.log(`Backups: ${left.length} banco(s) temporário(s) do teste de restauração (tws_rc_) podem ter ficado no volume de dados do projeto apagado.`);
      this.opts.notify?.({
        kind: "backup_failed",
        key: `restore-check-leftover:${projectId}`,
        title: "Banco temporário do teste de restauração pode ter ficado no destino apagado",
        body: ["O projeto de destino foi apagado antes de o painel confirmar a remoção do banco temporário (tws_rc_) do teste. Os dados de dump podem continuar no volume de dados dele, que o painel não apaga."],
        path: "/settings/backups",
      });
    }
    this.config.restoreCheckTemp = (this.config.restoreCheckTemp ?? []).filter((e) => e.destinationId !== projectId);
    await this.persist({ config: true });
  }

  private async resolveTarget(id: string): Promise<{ kind: BackupTargetKind; name: string; folder: string; project: Project | null }> {
    if (id === "panel") return { kind: "panel", name: "Painel", folder: backupFolderFor({ kind: "panel" }), project: null };
    if (id === "email") return { kind: "email", name: "E-mail", folder: backupFolderFor({ kind: "email" }), project: null };
    const m = /^project:(.+)$/.exec(id);
    const project = m ? await this.opts.projects.get(m[1]!) : null;
    if (!project) throw httpError(404, "not_found", "Projeto não encontrado.");
    return { kind: "project", name: project.name, folder: backupFolderFor({ kind: "project", slug: project.slug }), project };
  }

  private lastOf(id: string, pred: (r: BackupRecord) => boolean): BackupRecord | null {
    for (let i = this.history.length - 1; i >= 0; i--) {
      const r = this.history[i]!;
      if (r.target === id && pred(r)) return r;
    }
    return null;
  }

  private targetStatus(id: string, kind: BackupTargetKind, name: string, folder: string, available: boolean, createdAt?: string): BackupTargetStatus {
    const t = this.target(id);
    const pausedReason = this.holdReason(id, createdAt) ?? t.heldReason ?? null;
    const live = [this.running, ...this.queue].find((j) => j?.record.target === id && j.record.operation === "backup")?.record;
    return {
      id,
      kind,
      name,
      folder,
      enabled: t.enabled,
      frequencyHours: t.frequencyHours,
      localKeep: t.localKeep,
      remoteKeep: t.remoteKeep,
      lastBackup: ((b) => (b ? BackupService.withScope(b) : null))(live ?? this.lastOf(id, (r) => r.operation === "backup")),
      lastSuccessAt: t.lastSuccessAt,
      lastRemoteVerifiedAt: t.lastRemoteVerifiedAt,
      nextRunAt: t.enabled && available && !pausedReason ? new Date(nextSlot(this.now(), t.frequencyHours, this.hour)).toISOString() : null,
      available,
      pausedReason,
      ...(kind === "project"
        ? {
            followsDefaults: t.followsDefaults !== false,
            restoreCheck: { enabled: this.restoreCheckSettings(id).enabled, last: t.restoreCheck?.last ?? null },
          }
        : {}),
    };
  }

  private async mailAvailable(): Promise<boolean> {
    try {
      this.emailAvailable = (await this.opts.docker.state(this.opts.mail.container)).exists;
    } catch {
      this.emailAvailable = false;
    }
    return this.emailAvailable;
  }

  private destinationInfo(): BackupDestinationInfo | null {
    const d = this.config.destination;
    if (!d) return null;
    return {
      type: "s3",
      provider: d.provider,
      endpoint: d.endpoint,
      region: d.region,
      bucket: d.bucket,
      accessKeyHint: `…${d.accessKeyId.slice(-4)}`,
      connectedAt: d.connectedAt,
      testedAt: d.testedAt,
    };
  }

  async status(): Promise<BackupsStatus> {
    await this.ensureLoaded();
    this.archiverOk ??= await this.opts.archiver.available();
    const email = await this.mailAvailable();
    const projects = await this.opts.projects.list();
    const targets = [
      this.targetStatus("panel", "panel", "Painel", "_painel", true),
      this.targetStatus("email", "email", "E-mail", "_email", email),
      ...projects.map((p) => this.targetStatus(projectTargetId(p.id), "project", p.name, p.slug, true, p.createdAt)),
    ];
    const e = this.config.encryption;
    return {
      destination: this.destinationInfo(),
      encryption: {
        enabled: e.enabled,
        passwordSet: Boolean(e.password),
        passwordSetAt: e.passwordSetAt,
        acknowledgedAt: e.acknowledgedAt,
        lastTestAt: e.lastTestAt,
        lastTestOk: e.lastTestOk,
      },
      targets,
      projectDefaults: { ...this.config.projectDefaults },
      running: this.running?.record ?? null,
      queued: this.queue.map((j) => j.record),
      history: this.decorate([...this.history].reverse().slice(0, 50), projects),
      timezone: timezoneLabel(-new Date(this.now()).getTimezoneOffset()),
      timezoneName: this.opts.timezoneName?.() ?? (process.env.TZ || "UTC"),
      backupHour: this.hour,
      archiverAvailable: this.archiverOk,
      localPath: "/var/lib/docker/volumes/paas_data/_data/backups",
    };
  }

  /**
   * Para o roteiro (passo 6). `foreignBackupsHeld`: true = o armazenamento guarda backups de outro painel e este é novo;
   * "unknown" = não deu para conferir (falha ou prazo estourado), e o roteiro NÃO convida a fazer backup; ausente = livre.
   */
  async facts(): Promise<{ destinationConnected: boolean; verifiedRemote: number; lastFailure: string | null; lastFailureAt?: string; foreignBackupsHeld?: true | "unknown" }> {
    await this.ensureLoaded();
    const verified = Object.values(this.config.targets).filter((t) => t.lastRemoteVerifiedAt).length;
    // Por alvo, só vale o ÚLTIMO backup cuja cópia externa terminou (conferida ou falha): uma falha antiga seguida de sucesso não conta.
    const settled = new Map<string, BackupRecord>();
    for (const r of [...this.history].reverse()) {
      // alvo que não existe mais (projeto apagado) nunca terá outro envio: o que ele deixou no histórico não conta
      // só o backup COMPLETO: um só do banco enviado com sucesso não esconde a falha de envio do completo
      if (r.operation === "backup" && backupScopeOf(r) === "full" && (r.remote === "verified" || r.remote === "failed") && r.target in this.config.targets && !settled.has(r.target)) settled.set(r.target, r);
    }
    // o Map guarda os alvos do mais recente para o mais antigo: o primeiro que falhou é a falha mais recente
    // sem destino externo conectado, uma falha antiga não é mais "a última cópia externa falhou": a situação é "só na VPS"
    const failed = this.config.destination === null ? undefined : [...settled.values()].find((r) => r.remote === "failed");
    // Só leitura da regra que pausa o backup do painel (nada é gravado nem avisado); só custa uma listagem quando importa.
    const foreign = this.config.destination !== null && verified === 0 ? await this.foreignBackupsState() : false;
    return {
      destinationConnected: this.config.destination !== null,
      verifiedRemote: verified,
      lastFailure: failed ? (failed.remoteDetail ?? "") : null, // "" = falhou sem detalhe (a tela escreve a frase)
      ...(failed && (failed.finishedAt ?? failed.startedAt) ? { lastFailureAt: (failed.finishedAt ?? failed.startedAt)! } : {}),
      ...(foreign ? { foreignBackupsHeld: foreign } : {}),
    };
  }

  private foreignCache: { key: string; at: number; held: boolean } | null = null;
  private foreignInflight: Promise<true | "unknown" | false> | null = null;

  /**
   * Consulta do roteiro (só leitura): prazo curto, resultado "há cópias alheias" em cache por 60 s (a chave muda com o armazenamento, os projetos ou o que
   * já foi enviado; "livre" nunca é cacheado) e, se não deu para conferir, "unknown" (não cacheado, para "Conferir de novo" tentar outra vez).
   */
  private async foreignBackupsState(): Promise<true | "unknown" | false> {
    const projectCount = (await this.opts.projects.list()).length;
    const d = this.config.destination!;
    const key = JSON.stringify([d.connectedAt, d.testedAt, d.endpoint, d.bucket, projectCount, this.config.panelRestoredAt, this.target("panel").lastRemoteSentAt, this.target("email").lastRemoteSentAt]);
    const c = this.foreignCache;
    if (c && c.key === key && this.now() - c.at < 60_000) return c.held;
    // Uma ida ao armazenamento por vez: consultas simultâneas dividem o resultado e, com uma travada (o pedido segue aberto
    // até o timeout do S3Storage), as recargas não empilham outras; elas recebem o "unknown" já decidido.
    if (this.foreignInflight) return this.foreignInflight;
    const work = this.panelFreshOverForeign(projectCount, true).then((why) => why !== null);
    const result = this.withForeignDeadline(work).then(
      (held): true | false => {
        // Só o "há cópias alheias" (lado seguro) fica em cache: "livre" consulta sempre, porque o conteúdo do bucket muda por fora.
        if (held) this.foreignCache = { key, at: this.now(), held };
        else this.foreignCache = null;
        return held;
      },
      (): "unknown" => "unknown",
    );
    this.foreignInflight = result;
    void work.then(
      () => undefined,
      () => undefined,
    ).then(() => {
      if (this.foreignInflight === result) this.foreignInflight = null;
    });
    return result;
  }

  async projectView(projectId: string): Promise<ProjectBackupView> {
    await this.ensureLoaded();
    const id = projectTargetId(projectId);
    const { name, folder, project } = await this.resolveTarget(id);
    const t = this.target(id);
    return {
      target: this.targetStatus(id, "project", name, folder, true, project!.createdAt),
      detection: this.config.detections[project!.id] ?? null,
      choices: { ...t.choices },
      excludedDatabases: Object.fromEntries(Object.entries(t.excludedDatabases ?? {}).map(([k, v]) => [k, [...v]])),
      extraFolders: [...t.extraFolders],
      history: this.decorate(
        [...this.history].reverse().filter((r) => r.target === id).slice(0, 30),
        [project!],
      ),
      destinationConnected: this.config.destination !== null,
      restoreCheck: this.restoreCheckView(project!),
    };
  }

  async updateTarget(id: string, req: BackupTargetSettingsRequest, actor: string): Promise<void> {
    await this.ensureLoaded();
    const { name } = await this.resolveTarget(id);
    const t = this.target(id);
    this.validateSettings(req);
    const changes = this.applySettings(t, req);
    // Salvar frequência, cópias ou ligado na aba do projeto = configuração própria.
    const own = req.enabled !== undefined || req.frequencyHours !== undefined || req.localKeep !== undefined || req.remoteKeep !== undefined;
    if (own && id.startsWith("project:") && t.followsDefaults !== false) {
      t.followsDefaults = false;
      changes.push("configuração própria");
    }
    if (req.choices) {
      t.choices = { ...t.choices, ...req.choices };
      changes.push("itens escolhidos");
    }
    if (req.excludedDatabases !== undefined) {
      const given = normalizeExclusions(req.excludedDatabases);
      const next: BackupExcludedDatabases = { ...(t.excludedDatabases ?? {}) };
      for (const [key, names] of Object.entries(given)) {
        if (names.length > 0) next[key] = names;
        else delete next[key];
      }
      if (Object.keys(next).length > MAX_EXCLUDED_DATABASE_SERVICES) {
        throw httpError(400, "invalid_excluded_databases", `No máximo ${MAX_EXCLUDED_DATABASE_SERVICES} servidores de banco com bancos desmarcados.`);
      }
      if (Object.keys(next).length > 0) t.excludedDatabases = next;
      else delete t.excludedDatabases;
      const summary = Object.entries(given).map(([key, names]) => `${key.slice(3)}: ${names.length > 0 ? names.join(", ") : "todos"}`);
      changes.push(`bancos fora do backup (${summary.join("; ").slice(0, 300) || "nenhum"})`);
    }
    if (req.extraFolders) {
      if (req.extraFolders.length > MAX_EXTRA_FOLDERS) throw httpError(400, "too_many_folders", `No máximo ${MAX_EXTRA_FOLDERS} pastas.`);
      t.extraFolders = req.extraFolders.map((f) => {
        const p = f.path.trim();
        if (!p.startsWith("/") || p === "/" || p.split("/").includes("..") || /[\0\n]/.test(p)) {
          throw httpError(400, "invalid_path", `Caminho inválido: "${p}". Use um caminho completo dentro do container, como /app/uploads.`);
        }
        return { id: `extra:${f.service}:${p}`, service: f.service.trim(), path: p.replace(/\/+$/, "") };
      });
      changes.push(`${t.extraFolders.length} pasta(s) adicionada(s)`);
    }
    await this.persist({ config: true });
    if (changes.length > 0) this.audit("backups.settings", `${name}: ${changes.join(", ")}.`, actor, name);
  }

  // -------------------------------------------------------------------------
  // Destino externo (S3 / R2)
  // -------------------------------------------------------------------------

  private storage(): BackupStorage | null {
    const d = this.config.destination;
    if (!d) return null;
    return this.opts.storage({
      endpoint: d.endpoint,
      region: d.region,
      bucket: d.bucket,
      accessKeyId: d.accessKeyId,
      secretAccessKey: this.open(d.secret),
    });
  }

  async setDestination(req: BackupDestinationRequest, actor: string): Promise<BackupsStatus> {
    await this.ensureLoaded();
    const bucket = req.bucket.trim();
    // O Cloudflare mostra o "S3 API" já com o bucket no fim
    // (https://<conta>.r2.cloudflarestorage.com/<bucket>): aceita colado assim.
    let endpoint = req.endpoint.trim().replace(/\/+$/, "");
    if (bucket && endpoint.toLowerCase().endsWith(`/${bucket.toLowerCase()}`)) endpoint = endpoint.slice(0, -(bucket.length + 1));
    const accessKeyId = req.accessKeyId.trim();
    const region = req.region.trim() || (req.provider === "r2" ? "auto" : "us-east-1");
    if (!/^https?:\/\/[^\s/]+(\/[^\s]*)?$/i.test(endpoint)) {
      throw httpError(400, "invalid_endpoint", "Endereço inválido. Use o endpoint completo, como https://<id>.r2.cloudflarestorage.com.");
    }
    const prev = this.config.destination;
    const secret = req.secretAccessKey?.trim() || (prev ? this.open(prev.secret) : "");
    if (!secret) throw httpError(400, "secret_required", "Informe a chave secreta (Secret Access Key).");
    const storage = this.opts.storage({ endpoint, region, bucket, accessKeyId, secretAccessKey: secret });
    try {
      await storage.test();
    } catch (err) {
      throw httpError(400, "destination_test_failed", reasonOf(err));
    }
    const at = new Date(this.now()).toISOString();
    this.config.destination = {
      provider: req.provider,
      endpoint,
      region,
      bucket,
      accessKeyId,
      secret: this.seal(secret),
      connectedAt: prev && prev.bucket === bucket && prev.endpoint === endpoint ? prev.connectedAt : at,
      testedAt: at,
    };
    await this.persist({ config: true });
    this.audit("backups.destination_saved", `Armazenamento externo conectado: bucket "${bucket}" em ${new URL(endpoint).host}.`, actor);
    await this.uploadCheckFile().catch(() => undefined);
    return this.status();
  }

  async testDestination(actor: string): Promise<BackupsStatus> {
    await this.ensureLoaded();
    const storage = this.storage();
    if (!storage) throw httpError(409, "no_destination", "Conecte um armazenamento externo primeiro.");
    try {
      await storage.test();
    } catch (err) {
      this.audit("backups.destination_test", "Teste do armazenamento externo: falhou.", actor);
      throw httpError(502, "destination_test_failed", reasonOf(err));
    }
    this.config.destination!.testedAt = new Date(this.now()).toISOString();
    await this.persist({ config: true });
    this.audit("backups.destination_test", "Teste do armazenamento externo: deu certo.", actor);
    return this.status();
  }

  async removeDestination(actor: string): Promise<BackupsStatus> {
    await this.ensureLoaded();
    this.config.destination = null;
    await this.persist({ config: true });
    this.audit("backups.destination_removed", "Armazenamento externo desconectado (os backups que já estão lá continuam lá).", actor);
    return this.status();
  }

  // -------------------------------------------------------------------------
  // Criptografia e senha
  // -------------------------------------------------------------------------

  /** Segredos do backup (senha dos arquivos e chave de acesso ao armazenamento externo), só para mascarar logs. */
  async secretValues(): Promise<string[]> {
    await this.ensureLoaded();
    const out: string[] = [];
    const pw = this.password();
    if (pw) out.push(pw);
    const d = this.config.destination;
    if (d) out.push(this.open(d.secret));
    return out;
  }

  private password(): string | null {
    const box = this.config.encryption.password;
    return box ? this.open(box) : null;
  }

  suggestPassword(): string {
    return suggestPassphrase();
  }

  async setPassword(password: string, acknowledged: boolean, actor: string): Promise<BackupsStatus> {
    await this.ensureLoaded();
    if (password.length < MIN_BACKUP_PASSWORD_LENGTH || password.length > MAX_BACKUP_PASSWORD_LENGTH) {
      throw httpError(400, "weak_password", `A senha precisa ter pelo menos ${MIN_BACKUP_PASSWORD_LENGTH} caracteres.`);
    }
    if (!backupPasswordStrength(password).ok) {
      throw httpError(400, "weak_password", "Senha fácil de adivinhar (repetida ou em sequência). Use uma frase com várias palavras.");
    }
    if (!acknowledged) {
      throw httpError(400, "not_acknowledged", 'Marque "Guardei a senha em lugar seguro" para continuar.');
    }
    const changed = this.config.encryption.password !== null;
    const at = new Date(this.now()).toISOString();
    Object.assign(this.config.encryption, {
      password: this.seal(password),
      passwordSetAt: at,
      acknowledgedAt: at,
      lastTestAt: null,
      lastTestOk: null,
      lastReminderAt: null,
    });
    await this.persist({ config: true });
    this.audit(
      changed ? "backups.password_changed" : "backups.password_set",
      changed ? "Senha dos backups trocada (os backups antigos continuam com a senha antiga)." : "Senha dos backups definida.",
      actor,
    );
    await this.uploadCheckFile().catch(() => undefined);
    return this.status();
  }

  async setEncryption(enabled: boolean, actor: string): Promise<BackupsStatus> {
    await this.ensureLoaded();
    this.config.encryption.enabled = enabled;
    await this.persist({ config: true });
    this.audit(
      "backups.encryption",
      enabled ? "Criptografia da cópia externa ligada." : "Criptografia da cópia externa desligada: os próximos backups externos vão sem senha.",
      actor,
    );
    return this.status();
  }

  /** Ver a senha: só com a senha de login, no máximo 5 vezes a cada 15 min. */
  async revealPassword(userId: string, loginPassword: string, actor: string): Promise<string> {
    await this.ensureLoaded();
    const now = this.now();
    const attempts = (this.revealAttempts.get(userId) ?? []).filter((t) => now - t < REVEAL_WINDOW_MS);
    if (attempts.length >= REVEAL_LIMIT) {
      throw httpError(429, "too_many_attempts", "Muitas tentativas. Espere 15 minutos e tente de novo.");
    }
    attempts.push(now);
    this.revealAttempts.set(userId, attempts);
    if (!(await this.opts.verifyLogin(userId, loginPassword))) {
      this.audit("backups.password_reveal_denied", "Pedido para ver a senha dos backups com a senha de login errada.", actor);
      throw httpError(401, "invalid_login_password", "Senha de login incorreta.");
    }
    const pw = this.password();
    if (!pw) throw httpError(409, "no_password", "Nenhuma senha de backup definida.");
    this.audit("backups.password_revealed", "A senha dos backups foi mostrada na tela.", actor);
    return pw;
  }

  /** Grava (ou troca) o arquivinho cifrado que "Testar minha senha" abre. */
  private async uploadCheckFile(): Promise<void> {
    const storage = this.storage();
    const pw = this.password();
    if (!storage || !pw) return;
    const dir = await this.tempDir("verificacao");
    try {
      const txt = path.join(dir, "verificacao.txt");
      await writeFile(txt, "Se você abriu este arquivo, a senha dos backups do TWS Panel está certa.\n");
      const archive = path.join(dir, "senha.7z");
      await this.opts.archiver.create(archive, [txt], { password: pw });
      await storage.upload(CHECK_FILE, archive);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  }

  async testPassword(password: string, actor: string): Promise<{ ok: boolean; message: string }> {
    await this.ensureLoaded();
    const storage = this.storage();
    if (!storage) throw httpError(409, "no_destination", "Conecte o armazenamento externo para testar a senha.");
    // Sem senha guardada (VPS nova em "Restaurar de outro servidor"): confere a
    // senha digitada no arquivo de verificação que a instalação antiga deixou
    // no armazenamento, sem regravá-lo e sem guardar nada.
    const saved = this.password() !== null;
    const dir = await this.tempDir("teste-senha");
    let ok = false;
    try {
      const file = path.join(dir, "senha.7z");
      try {
        await storage.download(CHECK_FILE, file);
      } catch (err) {
        if (!(err instanceof StorageError && err.code === "not_found")) throw httpError(502, "destination_error", reasonOf(err));
        if (!saved) {
          throw httpError(
            409,
            "no_check_file",
            "O armazenamento ainda não tem o arquivo de verificação da senha. Defina a senha: se ela estiver errada, a restauração avisa.",
          );
        }
        await this.uploadCheckFile();
        await storage.download(CHECK_FILE, file);
      }
      try {
        await this.opts.archiver.test(file, password);
        ok = true;
      } catch (err) {
        if (!(err instanceof ArchiveError && err.code === "wrong_password")) throw httpError(500, "archive_error", reasonOf(err));
      }
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
    if (saved) {
      const at = new Date(this.now()).toISOString();
      this.config.encryption.lastTestAt = at;
      this.config.encryption.lastTestOk = ok;
      await this.persist({ config: true });
    }
    this.audit("backups.password_test", ok ? "Teste da senha dos backups: certa." : "Teste da senha dos backups: não abriu.", actor);
    return ok
      ? { ok, message: "Senha certa: ela abre o arquivo de verificação gravado no seu armazenamento." }
      : { ok, message: "Essa senha não abre os backups atuais. Confira o kit de recuperação ou veja a senha aqui (pede a senha de login)." };
  }

  // -------------------------------------------------------------------------
  // Fila
  // -------------------------------------------------------------------------

  private newRecord(target: string, name: string, operation: BackupRecord["operation"], trigger: BackupRecord["trigger"]): BackupRecord {
    return {
      id: randomBytes(6).toString("hex"),
      target,
      targetName: name,
      operation,
      trigger,
      status: "queued",
      queuedAt: new Date(this.now()).toISOString(),
      startedAt: null,
      finishedAt: null,
      fileName: null,
      sizeBytes: null,
      local: false,
      remote: "none",
      remoteEncrypted: false,
      remoteDetail: null,
      steps: [],
      warnings: [],
      error: null,
    };
  }

  private enqueue(record: BackupRecord, run: Job["run"]): BackupRecord {
    // Pedir o mesmo backup (ou a mesma conferência) duas vezes não duplica.
    const dup = [this.running, ...this.queue].find(
      (j) =>
        j &&
        j.record.target === record.target &&
        j.record.operation === record.operation &&
        // backup: o mesmo escopo (um só do banco pedido com o completo na fila entra depois dele, e vice-versa:
        // o agendado completo nunca se perde por causa de um só do banco)
        ((record.operation === "backup" && backupScopeOf(j.record) === backupScopeOf(record)) ||
          record.operation === "restore_check" ||
          (record.operation === "verify" && j.record.fileName === record.fileName)),
    );
    if (dup) return dup.record;
    this.queue.push({ record, run });
    this.history.push(record);
    void this.persistQuiet({ history: true });
    void this.pump();
    return record;
  }

  private async pump(): Promise<void> {
    if (this.running) return;
    const job = this.queue.shift();
    if (!job) {
      for (const w of this.idleWaiters.splice(0)) w();
      return;
    }
    this.running = job;
    const r = job.record;
    r.status = "running";
    r.startedAt = new Date(this.now()).toISOString();
    // Backup: pode ser cancelado ("Cancelar backup"). Restauração, conferência e teste de restauração, não por aqui.
    const run: BackupRun | null = r.operation === "backup" ? { abort: new AbortController(), cancel: null, pastReturn: false } : null;
    if (run) {
      this.runs.set(r, run);
      r.stage = "checks";
    }
    try {
      await job.run(r);
      if (run && this.isCancelled(run)) this.markCancelled(r, run);
      else if (r.status === "running") r.status = r.warnings.length > 0 || r.remote === "failed" || r.remote === "skipped" ? "warning" : "success";
    } catch (err) {
      // Cancelado: o erro é o do passo interrompido (o processo morto, o envio abortado), não uma falha.
      if (run && this.isCancelled(run)) {
        this.markCancelled(r, run);
      }
      // Só o completo agendado desliga o automático: um só do banco sem banco para copiar é falha e não mexe na agenda.
      else if (err instanceof NothingToBackup && r.trigger === "schedule" && backupScopeOf(r) === "full") {
        // Agendado e sem nada para copiar: desliga o automático deste projeto,
        // avisa uma vez e registra como aviso (sem alarme de falha).
        r.status = "warning";
        r.warnings.push(`${reasonOf(err)} O backup automático deste projeto foi desligado; ligue de novo na aba Backups quando houver o que copiar.`);
        for (const s of r.steps) if (s.status === "running") s.status = "done";
        this.disableEmptyProject(r);
      } else {
        r.status = "failed";
        r.error = reasonOf(err);
        for (const s of r.steps) if (s.status === "running") s.status = "failed";
        this.log(`Backups: ${r.operation === "backup" ? "backup" : "restauração"} de ${r.targetName} falhou (${r.error}).`);
      }
    }
    for (const s of r.steps) if (s.status === "running") s.status = "done";
    // Fim (com sucesso, falha ou cancelado): o progresso por bytes e a etapa somem do registro.
    this.trackers.get(r)?.clear();
    this.trackers.delete(r);
    this.runs.delete(r);
    delete r.progress;
    delete r.stage;
    r.finishedAt = new Date(this.now()).toISOString();
    // Cancelado não conta como nada: nem falha (sem aviso, sem contagem), nem backup feito à mão que solta a agenda.
    // (markCancelled muda a situação por dentro: o tipo é relido aqui, sem o estreitamento de antes)
    const final = r.status as BackupRecord["status"];
    const settled = final !== "failed" && final !== "cancelled";
    if (settled && r.trigger === "manual") {
      // Os dados do item voltaram (restauração) ou a pessoa fez o backup à mão: a agenda dele vale de novo.
      // O backup só do banco (e a restauração dele) não solta a pausa: os volumes e as pastas não voltaram nem
      // foram copiados, e soltar a agenda deixaria o completo automático rodar sobre eles.
      const full = r.operation === "backup" ? backupScopeOf(r) === "full" : backupScopeFromFileName(r.fileName ?? "") !== "database";
      if ((r.operation === "restore" || r.operation === "backup") && full) this.releaseHold(r.target);
    }
    if (r.operation === "backup" && settled && r.target === "panel") delete this.target("panel").heldReason;
    if (r.operation === "backup" && (r.status === "failed" || r.remote === "failed")) {
      this.opts.notify?.({
        kind: "backup_failed",
        key: `backup-failed:${r.target}`,
        title: r.status === "failed" ? `Backup de ${r.targetName} falhou` : `Backup de ${r.targetName}: a cópia externa falhou`,
        body: [(r.error ?? r.remoteDetail ?? "").slice(0, 200)].filter(Boolean),
        path: r.target.startsWith("project:") ? `/projects/${r.target.slice(8)}/backups` : "/settings/backups",
      });
    }
    if (r.operation === "backup" && settled && r.local && r.target.startsWith("project:")) {
      await this.queueAutoRestoreCheck(r).catch((err: unknown) => this.log(`Backups: teste de restauração de ${r.targetName} não entrou na fila (${reasonOf(err)}).`));
    }
    await this.persistQuiet({ config: true, history: true });
    this.running = null;
    void this.pump();
  }

  /**
   * Texto de por que a agenda do item está em pausa depois de restaurar o
   * painel de outro servidor; null = vale. O painel nunca entra (o estado dele
   * já voltou inteiro). Projeto criado depois da restauração não é afetado, e a
   * pausa acaba sozinha em 7 dias para nada ficar sem backup para sempre.
   */
  private holdReason(id: string, createdAt?: string): string | null {
    const h = this.config.restoreHold;
    if (!h || id === "panel") return null;
    const since = Date.parse(h.since);
    if (this.now() - since > RESTORE_HOLD_MS) return null;
    if (h.released.includes(id)) return null;
    if (createdAt && Date.parse(createdAt) > since) return null;
    return "Em pausa: o painel foi restaurado e os dados deste item ainda não voltaram nesta VPS. O backup automático começa quando você restaurar os dados dele (ou fizer um backup à mão), ou em até 7 dias.";
  }

  private releaseHold(id: string): void {
    const h = this.config.restoreHold;
    if (!h || h.released.includes(id)) return;
    h.released.push(id);
    // o horário que passou durante a pausa não dispara um backup na hora
    const t = this.target(id);
    t.lastSlot = currentSlot(this.now(), t.frequencyHours, this.hour);
  }

  /**
   * Painel recém-instalado que ainda não tem nada seu (sem projetos, nenhum
   * backup feito aqui) enquanto o armazenamento já guarda backups do painel de
   * outro servidor: enviar agora poria um painel vazio no lugar do bom (e a
   * retenção apagaria os mais antigos). Devolve o motivo, ou null se pode enviar.
   */
  private sentExternally(t: StoredTarget): boolean {
    return Boolean(t.lastRemoteSentAt);
  }

  private withForeignDeadline<T>(p: Promise<T>): Promise<T> {
    p.catch(() => undefined); // se estourar o prazo, a resposta tardia não vira erro solto
    let timer: ReturnType<typeof setTimeout>;
    const deadline = new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(new Error("o armazenamento não respondeu a tempo")), this.opts.foreignCheckTimeoutMs ?? 5000);
    });
    return Promise.race([p, deadline]).finally(() => clearTimeout(timer));
  }

  private async panelFreshOverForeign(projectCount: number, readOnly = false): Promise<string | null> {
    const t = this.target("panel");
    // O que é desta instalação: projeto cadastrado, painel restaurado, ou um backup (do painel ou do e-mail)
    // já ENVIADO ao armazenamento externo. Cópia só na VPS (`lastSuccessAt`) não conta: o painel novo
    // faz uma às 03:00 mesmo sem armazenamento, e isso não pode desligar a proteção.
    if (projectCount > 0 || this.config.panelRestoredAt || this.sentExternally(t) || this.sentExternally(this.target("email"))) return null;
    const storage = this.storage();
    const d = this.config.destination;
    if (!storage || !d) return null;
    // A regra não vale para sempre (reinstalação no mesmo armazenamento): solta 7 dias depois da conexão.
    if (this.now() - Date.parse(d.connectedAt) > RESTORE_HOLD_MS) return null;
    const prefix = `${BACKUP_ROOT_FOLDER}/_painel/`;
    try {
      const found = (await storage.list(prefix)).some((o) => isValidBackupFileName(o.key.slice(prefix.length)));
      if (!readOnly) delete t.heldFailures;
      if (!found) return null;
      return "Em pausa: este painel é novo e o armazenamento já guarda backups do painel de outro servidor. Para não os sobrescrever, o painel só envia backup automático depois de ter um projeto, de você restaurar o painel ou de fazer um backup à mão com o armazenamento já conectado (cópia só na VPS não conta). Para continuar o painel antigo, comece por restaurar o painel antigo; se este é um painel novo, faça o primeiro backup à mão em Configurações → Backups (Fazer backup agora), que não é bloqueado. Atenção: a partir do primeiro backup, a retenção apaga as cópias mais antigas da pasta (mantém só as mais novas; o padrão é 5), inclusive as do painel antigo; para guardá-las, baixe-as ANTES de fazer o primeiro backup ou use outro bucket/pasta. A pausa acaba sozinha 7 dias depois de o armazenamento ser conectado.";
    } catch (err) {
      if (readOnly) throw err; // consulta do roteiro: sem contar falha nem avisar; quem chama trata como "não deu para conferir"
      t.heldFailures = (t.heldFailures ?? 0) + 1;
      if (t.heldFailures === 3) {
        this.opts.notify?.({
          kind: "backup_stale",
          key: "backup-panel-held-error",
          title: "Backup automático do painel parado: o armazenamento não responde",
          body: [`Não foi possível listar o armazenamento ${t.heldFailures} vezes seguidas (${reasonOf(err)}). Confira a conexão em Configurações → Backups.`.slice(0, 250)],
          path: "/settings/backups",
        });
      }
      return `Em pausa: não foi possível conferir se o armazenamento já guarda backups de outro servidor (${reasonOf(err)}). Tentamos de novo no próximo horário.`;
    }
  }

  /** Agendado sem nada para copiar: desliga o automático do projeto (configuração própria) e avisa. */
  private disableEmptyProject(r: BackupRecord): void {
    const t = this.target(r.target);
    t.enabled = false;
    t.followsDefaults = false; // mudar o padrão dos projetos não religa
    this.audit("backups.settings", `${r.targetName}: nada para copiar, backup automático desligado.`, "painel", r.targetName);
    this.opts.notify?.({
      kind: "backup_failed",
      key: `backup-empty:${r.target}`,
      title: `Backup de ${r.targetName}: automático desligado (nada para copiar)`,
      body: ["Se o projeto passar a guardar dados, marque o que entra na aba Backups e ligue de novo."],
      path: `/projects/${r.target.slice(8)}/backups`,
    });
  }

  /** Um registro (para a tela acompanhar o progresso). */
  async record(id: string): Promise<BackupRecord> {
    await this.ensureLoaded();
    const found = [this.running?.record, ...this.queue.map((j) => j.record), ...this.history].find((r) => r?.id === id);
    if (!found) throw httpError(404, "not_found", "Registro de backup não encontrado.");
    return BackupService.withScope(found);
  }

  // -------------------------------------------------------------------------
  // "Cancelar backup"
  // -------------------------------------------------------------------------

  /** Backups rodando que podem ser cancelados (o controle de cada um). */
  private readonly runs = new WeakMap<BackupRecord, BackupRun>();

  /**
   * "Cancelar backup" (POST /api/backups/records/:id/cancel). Na fila: sai da fila, nada foi feito. Rodando: o passo em
   * andamento é interrompido (o dump também dentro do container), o que já foi copiado é apagado e a fila anda; o que
   * acontece em cada etapa está em BACKUP_STAGES (@paas/core). Restauração, conferência e teste de restauração não
   * são canceláveis aqui (o teste tem "Cancelar teste"). Terminado, ou no ponto sem volta: 409, nada muda.
   * `canSee`: o alcance de quem pede (token limitado a projetos); fora dele, 404 como inexistente.
   */
  async cancel(id: string, actor: string, canSee: (r: BackupRecord) => boolean = () => true): Promise<BackupRecord> {
    await this.ensureLoaded();
    const found = [this.running?.record, ...this.queue.map((j) => j.record), ...this.history].find((r) => r?.id === id);
    if (!found || !canSee(found)) throw httpError(404, "not_found", "Registro de backup não encontrado.");
    if (found.operation !== "backup") {
      throw httpError(409, "not_cancellable", "Só um backup pode ser cancelado aqui. A restauração e a conferência não param pela metade; o teste de restauração tem o botão \"Cancelar teste\".");
    }
    const at = new Date(this.now()).toISOString();
    const qi = this.queue.findIndex((j) => j.record === found);
    if (qi >= 0) {
      // Na fila: sai dela; nada foi feito.
      this.queue.splice(qi, 1);
      this.runExclusions.delete(found);
      found.status = "cancelled";
      found.cancel = { at, by: actor, stage: "queued", localKept: false };
      found.finishedAt = at;
      delete found.stage;
      this.audit("backups.cancel", `Backup ${backupScopeOf(found) === "database" ? "só do banco de dados " : ""}de ${found.targetName} cancelado na fila.`, actor, found.targetName);
      await this.persistQuiet({ history: true });
      void this.pump(); // fila vazia agora: acorda quem espera o fim (idle)
      return BackupService.withScope(found);
    }
    const run = this.running?.record === found ? this.runs.get(found) : undefined;
    if (!run || found.status !== "running") {
      throw httpError(409, "backup_not_running", `Este backup já terminou (${found.status === "cancelled" ? "cancelado" : found.status === "failed" ? "falhou" : "concluído"}). Nada foi alterado.`);
    }
    if (run.cancel) return structuredClone(BackupService.withScope(found)); // já pedido: o mesmo resultado, sem repetir
    if (run.pastReturn) {
      throw httpError(409, "cancel_too_late", "O backup já está no fim (apagando as cópias externas antigas): não dá mais para cancelar. Ele termina sozinho em instantes.");
    }
    const stage = found.stage ?? "checks";
    run.cancel = { at, by: actor, stage };
    found.cancel = { at, by: actor, stage, localKept: found.local };
    this.audit("backups.cancel", `Backup ${backupScopeOf(found) === "database" ? "só do banco de dados " : ""}de ${found.targetName} cancelado (etapa: ${stage}).`, actor, found.targetName);
    // Interrompe o passo em andamento; quem está entre um passo e outro para no próximo checkCancel.
    run.abort.abort();
    // Grava o pedido já: se o painel reiniciar antes de o backup parar, a subida fecha o registro como cancelado
    // (e não como "o painel reiniciou").
    // A resposta é uma CÓPIA do registro neste instante ("rodando", com o pedido de cancelamento): o registro em
    // memória continua mudando, e com o disco lento o backup podia parar durante a gravação abaixo, fazendo a
    // resposta sair já "cancelado" (a tela e o contrato da rota esperam "rodando" + cancel; o fim chega pelo GET).
    const answer = structuredClone(BackupService.withScope(found));
    await this.persistQuiet({ history: true });
    return answer;
  }

  /** O cancelamento foi pedido (antes do ponto sem volta: depois dele, o pedido é recusado). */
  private isCancelled(run: BackupRun): boolean {
    return run.cancel !== null;
  }

  /** Fecha o registro como cancelado: o passo interrompido fica "pulado", e o motivo diz o que ficou. */
  private markCancelled(r: BackupRecord, run: BackupRun): void {
    BackupService.closeCancelled(r, run.cancel!.by, run.cancel!.at, run.cancel!.stage);
  }

  /** Fecha o registro como cancelado (no fim do backup ou na subida depois de um reinício). */
  private static closeCancelled(r: BackupRecord, by: string, at: string, stage: BackupStage): void {
    r.status = "cancelled";
    r.error = null;
    for (const s of r.steps) if (s.status === "running") s.status = "skipped";
    // a cópia da VPS pode ter sido salva depois do pedido (o passo terminou antes de ver o sinal): vale o que ficou
    r.cancel = { at, by, stage, localKept: r.local };
    const what = !r.local
      ? "nada novo foi gravado; as cópias anteriores continuam"
      : r.remote === "uploaded"
        ? "a cópia da VPS foi salva; a externa foi enviada, mas não foi conferida"
        : r.remote === "cancelled"
          ? "a cópia da VPS foi salva; a externa foi cancelada"
          : r.remote === "verified"
            ? "a cópia da VPS e a externa foram salvas e conferidas; as cópias externas antigas não foram apagadas"
            : "a cópia da VPS foi salva";
    r.steps.push({ label: `Cancelado por ${by}: ${what}`, status: "done" });
  }

  /** Sinal do backup (para interromper o passo em andamento); undefined fora de um backup. */
  private signalOf(r: BackupRecord): AbortSignal | undefined {
    return this.runs.get(r)?.abort.signal;
  }

  /** Para entre um passo e outro se o backup foi cancelado. */
  private checkCancel(r: BackupRecord): void {
    const run = this.runs.get(r);
    if (run && this.isCancelled(run)) throw new BackupCancelled();
  }

  /** A etapa do backup (o que o "Cancelar backup" interrompe agora). */
  private stage(r: BackupRecord, stage: BackupStage): void {
    if (this.runs.has(r)) r.stage = stage;
  }

  /**
   * Ponto sem volta (apagar as cópias externas antigas): um pedido que já chegou ainda para aqui; daqui em diante, o
   * pedido é recusado (409) e o backup termina.
   */
  private noReturn(r: BackupRecord): void {
    const run = this.runs.get(r);
    if (!run) return;
    this.checkCancel(r);
    run.pastReturn = true;
    r.stage = "remote_cleanup";
  }

  /** Registro de backup de antes da opção (sem `scope`): sai como completo. Os outros saem como estão. */
  private static withScope(r: BackupRecord): BackupRecord {
    return r.operation === "backup" && r.scope === undefined ? { ...r, scope: backupScopeOf(r) } : r;
  }

  /** Há algo DESTE item (`target`) rodando ou na fila, inclusive o teste de restauração que o backup enfileira. */
  isBusyFor(target: string): boolean {
    return [this.running, ...this.queue].some((j) => j?.record.target === target);
  }

  /**
   * Há backup ou restauração rodando ou na fila? A limpeza do Docker não roda nesse caso. O teste de restauração
   * não conta: ele não mexe em nada do projeto e a limpeza não remove container em uso.
   */
  isBusy(): boolean {
    return [this.running, ...this.queue].some((j) => j !== null && j.record.operation !== "restore_check");
  }

  /** Espera a fila esvaziar (testes e desligamento). */
  async idle(): Promise<void> {
    // Também espera o trabalho em segundo plano (limpezas da partida e da rotina diária, passada da agenda),
    // que grava em disco fora da fila: sem isso, quem encerra o painel apagava a pasta no meio dessas gravações.
    for (;;) {
      if (this.running || this.queue.length > 0) await new Promise<void>((resolve) => this.idleWaiters.push(resolve));
      else if (this.background.size > 0) await Promise.allSettled([...this.background]);
      else return;
    }
  }

  /**
   * Desligamento: espera as limpezas e a passada da agenda em curso e a última gravação, sem esperar backup longo da fila.
   * Tem prazo (o Docker mata o processo após ~10 s): devolve false se estourou, e o encerramento segue sem esperar mais.
   */
  async drain(timeoutMs = 5000): Promise<boolean> {
    let timer: NodeJS.Timeout | undefined;
    const expired = new Promise<false>((resolve) => {
      timer = setTimeout(() => resolve(false), timeoutMs);
    });
    const done = (async () => {
      while (this.background.size > 0) await Promise.allSettled([...this.background]);
      await this.flush();
      return true as const;
    })();
    try {
      return await Promise.race([done, expired]);
    } finally {
      clearTimeout(timer);
    }
  }

  /** Trabalho em segundo plano (fora da fila): guardado para o `idle()` esperar. */
  private readonly background = new Set<Promise<unknown>>();

  private inBackground(work: Promise<unknown>): void {
    const tracked: Promise<unknown> = work.catch(ignore).finally(() => this.background.delete(tracked));
    this.background.add(tracked);
  }

  private step(r: BackupRecord, label: string): void {
    for (const s of r.steps) if (s.status === "running") s.status = "done";
    const s: BackupRunStep = { label, status: "running" };
    r.steps.push(s);
  }

  private async tempDir(prefix: string): Promise<string> {
    const dir = path.join(this.tmpDir, `${prefix}-${randomBytes(4).toString("hex")}`);
    await mkdir(dir, { recursive: true, mode: 0o700 });
    return dir;
  }

  /** Não lota a VPS: precisa de `bytes × fator` livres e o disco não pode passar de 95%. */
  private async ensureSpace(bytes: number, factor: number): Promise<void> {
    await mkdir(this.backupsDir, { recursive: true });
    let fs;
    try {
      fs = await this.statfsFn(this.backupsDir);
    } catch {
      return; // sem a medida, segue (a falha de disco aparece no passo que falhar)
    }
    const free = fs.bavail * fs.bsize;
    const total = fs.blocks * fs.bsize;
    const need = Math.ceil(bytes * factor) + 256 * 1024 * 1024;
    if (free - need < total * 0.05) {
      throw new BackupFailure(
        `Espaço em disco insuficiente: o backup precisa de cerca de ${formatBytes(need)} e há ${formatBytes(free)} livres. Libere espaço ou desmarque itens grandes.`,
      );
    }
  }

  // -------------------------------------------------------------------------
  // Pedidos de backup
  // -------------------------------------------------------------------------

  /**
   * "Fazer backup agora" (ou o agendador). `scope` "database" = só os dumps dos bancos do projeto (sem volumes,
   * pastas nem código): só para projetos com pelo menos um banco marcado. Ele não conta para a agenda nem para o
   * aviso de atraso (ver finishArchive): o backup automático completo continua no horário dele.
   */
  async runNow(id: string, actor: string | null, scope: BackupScope = "full", opts: { excludedDatabases?: BackupExcludedDatabases } = {}): Promise<BackupRecord> {
    await this.ensureLoaded();
    // Bancos desmarcados só para esta execução: validados antes de qualquer coisa (nome de banco é dado de fora).
    const override = opts.excludedDatabases !== undefined ? normalizeExclusions(opts.excludedDatabases) : null;
    const t = await this.resolveTarget(id);
    if (override && t.kind !== "project") {
      throw httpError(400, "invalid_excluded_databases", "A escolha de bancos existe só para projetos.");
    }
    if (scope === "database" && t.kind !== "project") {
      throw httpError(400, "scope_not_supported", "O backup só do banco de dados existe só para projetos. O painel e o e-mail têm só o backup completo.");
    }
    if (t.kind === "email" && !(await this.mailAvailable())) {
      throw httpError(409, "email_unavailable", "O servidor de e-mail ainda não foi criado nesta instalação.");
    }
    if (t.project && !t.project.lastDeployAt) {
      throw httpError(409, "not_deployed", "Faça o primeiro deploy do projeto antes do backup.");
    }
    if (scope === "database") await this.requireDatabases(t.project!, override ?? undefined);
    const record = this.newRecord(id, t.name, "backup", actor ? "manual" : "schedule");
    record.scope = scope;
    const queued = this.enqueue(record, (r) => this.runBackup(r, t.kind, t.folder, t.project));
    // A escolha só desta execução vale para o registro que vai rodar: o novo, ou o do mesmo escopo que ainda espera
    // na fila (o último pedido vence). Um que já está rodando segue com a escolha com que começou.
    if (override && (queued === record || this.queue.some((j) => j.record === queued))) this.runExclusions.set(queued, override);
    if (actor && queued === record) {
      const only = override ? " com bancos escolhidos só para este backup" : "";
      this.audit("backups.run", `Backup ${scope === "database" ? "só do banco de dados " : ""}de ${t.name} pedido (Fazer backup agora)${only}.`, actor, t.name);
    }
    return queued;
  }

  /** Bancos desmarcados valendo para um backup: os guardados, com os de uma escolha só desta execução por cima. */
  private exclusionsFor(t: StoredTarget, override: BackupExcludedDatabases | undefined): BackupExcludedDatabases {
    return { ...(t.excludedDatabases ?? {}), ...(override ?? {}) };
  }

  /**
   * Backup só do banco: o projeto precisa ter pelo menos um banco marcado para o backup (a mesma escolha da aba
   * Backups). Usa a última detecção guardada; sem nenhuma, com erro (o projeto estava parado quando ela rodou) ou
   * sem banco nenhum, detecta agora. Detecção que falha: 409 `detection_failed` (nunca "sem banco"). Sem banco:
   * 400 `no_databases`.
   */
  private async requireDatabases(project: Project, override?: BackupExcludedDatabases): Promise<void> {
    let detection: ProjectBackupDetection | undefined = this.config.detections[project.id];
    if (!detection || detection.error || detection.databases.length === 0) {
      detection = await this.detect(project, true).catch((err: unknown) => {
        throw httpError(409, "detection_failed", reasonOf(err));
      });
      if (detection.error) throw httpError(409, "detection_failed", detection.error);
      this.config.detections[project.id] = detection;
    }
    if (detection.databases.length === 0) {
      throw httpError(400, "no_databases", "Este projeto não tem banco de dados que o painel reconheça: não há o que copiar num backup só do banco. Use o backup completo.");
    }
    const t = this.target(projectTargetId(project.id));
    const marked = detection.databases.filter((d) => t.choices[d.id] ?? d.defaultSelected);
    if (marked.length === 0) {
      throw httpError(400, "no_databases", "Nenhum banco de dados deste projeto está marcado para o backup. Marque pelo menos um na aba Backups do projeto ou use o backup completo.");
    }
    if (this.chosenDatabases(project.id, detection, this.exclusionsFor(t, override)).length === 0) {
      throw httpError(400, "no_databases", "Todos os bancos dos servidores marcados estão desmarcados: não há o que copiar no backup só do banco. Marque pelo menos um banco na aba Backups do projeto ou use o backup completo.");
    }
  }

  /**
   * Servidores de banco que entram no backup: a escolha da pessoa na aba Backups (ausente = o padrão de cada um),
   * menos os que têm TODOS os bancos (da lista conhecida) desmarcados — esses valem como servidor desmarcado.
   */
  private chosenDatabases(projectId: string, detection: ProjectBackupDetection, exclusions?: BackupExcludedDatabases): ProjectBackupDetection["databases"] {
    const t = this.target(projectTargetId(projectId));
    const excluded = exclusions ?? t.excludedDatabases ?? {};
    return detection.databases.filter((d) => (t.choices[d.id] ?? d.defaultSelected) && !allDatabasesExcluded(d, excluded[d.id]));
  }

  /**
   * Reserva o projeto contra deploy (ele devolve 409 "backup em andamento") enquanto o backup ou a restauração
   * mexe nos dados. Se já há um deploy, ESPERA ele terminar (até `holdWaitMs`) e então reserva. Sem suporte
   * a reserva (dublê de teste), segue sem reservar.
   */
  private async holdProjectDuring(r: BackupRecord, project: Project, ref: HoldRef, reason: string): Promise<void> {
    const hold = this.opts.projects.hold;
    if (!hold) return;
    const tries = Math.max(1, Math.ceil(this.holdWaitMs / Math.max(1, this.holdPollMs)));
    for (let i = 0; ; i++) {
      try {
        ref.release = await hold.call(this.opts.projects, project.id, reason);
        return;
      } catch (err) {
        if ((err as { code?: string }).code !== "deploy_in_progress") throw new BackupFailure(reasonOf(err));
        if (i + 1 >= tries) {
          throw new BackupFailure(`O projeto continua em deploy (ou em outra operação) depois de esperar ${Math.round(this.holdWaitMs / 60_000)} min. Nada foi alterado; tente de novo quando o deploy terminar.`);
        }
        if (i === 0) {
          this.step(r, `Esperar o deploy de "${project.name}" terminar`);
          this.stage(r, "waiting_deploy");
        }
        // "Cancelar backup" para de esperar na hora (a reserva ainda não foi feita: nada a soltar)
        await abortableSleep(this.holdPollMs, this.signalOf(r));
        this.checkCancel(r);
      }
    }
  }

  private async runBackup(r: BackupRecord, kind: BackupTargetKind, folder: string, project: Project | null): Promise<void> {
    if (!(this.archiverOk ??= await this.opts.archiver.available())) {
      throw new BackupFailure("O 7-Zip não está instalado no container do painel. Atualize o painel (a imagem nova já traz o 7-Zip).");
    }
    this.trackers.set(r, new BackupProgressTracker(r, { now: this.now, log: this.log, ...this.opts.progress }));
    this.checkCancel(r);
    const staging = await this.tempDir(kind);
    try {
      const content = path.join(staging, "conteudo");
      await mkdir(content, { recursive: true });
      let inputs: string[];
      let manifest: Manifest;
      /** Só vai na cópia externa CIFRADA (chaves privadas do Caddy). */
      let encryptedOnly: string[] = [];
      if (kind === "project") {
        // Nenhum deploy do projeto começa enquanto os bancos e arquivos são copiados (e um deploy em andamento é esperado).
        const hold: HoldRef = {};
        try {
          await this.holdProjectDuring(r, project!, hold, "Backup em andamento");
          this.stage(r, "checks");
          this.checkCancel(r);
          ({ inputs, manifest } = await this.collectProject(r, project!, content, backupScopeOf(r)));
        } finally {
          hold.release?.();
        }
      } else if (kind === "email") ({ inputs, manifest } = await this.collectEmail(r, content));
      else {
        ({ inputs, manifest } = await this.collectPanel(r, staging));
        encryptedOnly = await this.collectCaddy(r, staging);
      }
      manifest.scope = backupScopeOf(r);
      this.checkCancel(r);
      await writeFile(path.join(content, "manifesto.json"), JSON.stringify(manifest, null, 2) + "\n");
      await writeFile(path.join(content, "LEIA-ME.txt"), readme(manifest));
      inputs.push(path.join(content, "manifesto.json"), path.join(content, "LEIA-ME.txt"));
      await this.finishArchive(r, folder, staging, inputs, encryptedOnly, compressedFiles(manifest).map((f) => path.join(content, f)));
    } finally {
      await rm(staging, { recursive: true, force: true });
    }
  }

  /** Detecção (aba Backups) a partir dos containers do projeto. */
  async detectProject(projectId: string): Promise<ProjectBackupDetection> {
    await this.ensureLoaded();
    const project = await this.opts.projects.get(projectId);
    if (!project) throw httpError(404, "not_found", "Projeto não encontrado.");
    const detection = await this.detect(project, true);
    this.config.detections[project.id] = detection;
    await this.persist({ config: true });
    return detection;
  }

  /**
   * Bancos do projeto que a "Restauração de um arquivo" pode alimentar (PostgreSQL, MySQL/MariaDB e MongoDB; o Redis
   * fica de fora) com o container de cada um. Olha o projeto de agora (detecção nova), nunca um manifesto.
   */
  async databaseServices(projectId: string): Promise<Array<{ service: string; engine: BackupDatabaseEngine; containerId: string | null; running: boolean; databaseName: string | null }>> {
    await this.ensureLoaded();
    const project = await this.opts.projects.get(projectId);
    if (!project) throw httpError(404, "not_found", "Projeto não encontrado.");
    const detection = await this.detect(project).catch((err: unknown) => {
      throw httpError(409, "detection_failed", reasonOf(err));
    });
    if (detection.error) throw httpError(409, "detection_failed", detection.error);
    const containers = await this.opts.docker.projectContainers(project.slug);
    return detection.databases
      .filter((d) => d.engine !== "redis")
      .map((d) => {
        const own = containers.filter((c) => c.service === d.service);
        const c = own.find((x) => x.running) ?? own[0];
        return { service: d.service, engine: d.engine, containerId: c?.id ?? null, running: c?.running === true, databaseName: d.databaseName };
      });
  }

  /**
   * Abre um .7z que veio de fora (backup de outro painel): sem senha, com a guardada ou com a digitada.
   * `needsPassword`: está cifrado com uma senha que ninguém deu. Arquivo ilegível vira 400.
   */
  async openUploadedArchive(archive: string, given: string | null): Promise<{ password: string | null } | { needsPassword: true; message: string }> {
    await this.ensureLoaded();
    try {
      return { password: await this.findPassword(archive, given, false) };
    } catch (err) {
      if (err instanceof NoPassword) return { needsPassword: true, message: err.message };
      throw httpError(400, "invalid_backup", reasonOf(err));
    }
  }

  private async detect(project: Project, listDatabases = false): Promise<ProjectBackupDetection> {
    const docker = this.opts.docker;
    const containers = await docker.projectContainers(project.slug);
    const inspects = await docker.inspect(containers.map((c) => c.id));
    const diffs: Record<string, string> = {};
    for (const c of containers) {
      if (!c.running || diffs[c.service] !== undefined) continue;
      diffs[c.service] = await docker.diff(c.id).catch(() => "");
    }
    // Imagem desconhecida com sinais de banco (variáveis, porta, pasta de dados): confirma pelo binário do servidor.
    const probes: Record<string, EngineProbe | null> = {};
    for (const i of inspects) {
      const service = serviceOf(i);
      if (service in probes || engineFromImage(i.Config.Image) || !hasDatabaseSignal(i)) continue;
      const running = containers.find((c) => c.service === service && c.running);
      if (!running) continue;
      probes[service] = parseEngineProbe(await docker.execCapture(running.id, ENGINE_PROBE_SCRIPT, []).catch(() => ""));
    }
    const sizeItems = inspects.flatMap((c) =>
      c.Mounts.filter((m) => m.Type === "volume" || m.Type === "bind").map((m) => ({
        id: mountId(c.Config.Labels?.["com.docker.compose.service"] ?? c.Name.replace(/^\//, ""), m.Destination),
        kind: m.Type as "volume" | "bind",
        source: m.Type === "volume" ? (m.Name ?? m.Source) : m.Source,
      })),
    );
    const source = project.ingestMode !== "git" ? this.opts.projects.srcDir(project) : null;
    if (source) sizeItems.push({ id: "src", kind: "bind", source });
    const { sizes, files } = await docker.sizes(sizeItems);
    const detection = buildDetection({
      containers: inspects,
      diffs,
      sizes,
      files,
      probes,
      sourceFolder: source ? { path: source, sizeBytes: sizes.src ?? null } : null,
      now: new Date(this.now()),
    });
    if (listDatabases) await this.listServerDatabases(detection, containers);
    return detection;
  }

  /**
   * Os bancos dentro de cada servidor PostgreSQL e MySQL/MariaDB, com o tamanho (aba Backups: escolher banco por
   * banco). Servidor parado ou que não responde: a lista fica null com o motivo; o backup lista de novo na hora.
   */
  private async listServerDatabases(detection: ProjectBackupDetection, containers: ProjectContainer[]): Promise<void> {
    for (const db of detection.databases) {
      if (!allowsDatabaseChoice(db.engine)) continue;
      const running = containers.find((c) => c.service === db.service && c.running);
      if (!running) {
        db.databases = null;
        db.databasesError = "O servidor do banco está parado: ligue o projeto e clique em Detectar de novo para ver a lista de bancos.";
        continue;
      }
      try {
        db.databases = parseDatabaseList(await this.opts.docker.execCapture(running.id, databaseListScript(db.engine), ["sizes"]));
        db.databasesError = null;
      } catch (err) {
        db.databases = null;
        db.databasesError = `Não deu para listar os bancos deste servidor agora (${reasonOf(err).slice(0, 160)}).`;
      }
    }
  }

  /**
   * Junta o que entra no backup do projeto. `scope` "database": SÓ os dumps dos bancos marcados; volumes, pastas
   * adicionadas e código ficam de fora (o resto do caminho — compactar, cifrar, enviar, conferir — é o mesmo).
   */
  private async collectProject(r: BackupRecord, project: Project, content: string, scope: BackupScope = "full"): Promise<{ inputs: string[]; manifest: Manifest }> {
    const docker = this.opts.docker;
    const id = projectTargetId(project.id);
    const t = this.target(id);
    const onlyDatabases = scope === "database";
    this.step(r, onlyDatabases ? "Conferir os bancos de dados (backup só do banco)" : "Conferir o que entra no backup");
    const detection = await this.detect(project, true);
    this.config.detections[project.id] = detection;
    this.checkCancel(r);
    if (detection.error) throw new BackupFailure(detection.error);
    const chosen = (itemId: string, def: boolean) => t.choices[itemId] ?? def;
    const override = this.runExclusions.get(r);
    const exclusions = this.exclusionsFor(t, override);
    if (override) this.step(r, "Bancos escolhidos só para este backup (a escolha salva na aba Backups não mudou)");
    const dbs = this.chosenDatabases(project.id, detection, exclusions);
    // Bancos de fora por ESCOLHA (não é backup incompleto: sem alerta, a retenção não muda). Servidor com todos os
    // bancos desmarcados fica fora inteiro, como se estivesse desmarcado.
    const leftOut: ExcludedDatabasesOfService[] = [];
    const noteLeftOut = (service: string, names: string[]) => {
      if (names.length > 0) leftOut.push({ service, names: [...names] });
    };
    for (const d of detection.databases) {
      if ((t.choices[d.id] ?? d.defaultSelected) && allDatabasesExcluded(d, exclusions[d.id])) {
        this.step(r, `Todos os bancos de ${d.service} estão desmarcados: o servidor ficou fora deste backup`);
        noteLeftOut(d.service, (d.databases ?? []).map((x) => x.name));
      }
    }
    const chosenMounts = detection.mounts.filter((m) => !m.coveredByDump && chosen(m.id, m.defaultSelected));
    const mounts = onlyDatabases ? [] : chosenMounts;
    // Pasta de dados de banco que o painel não reconheceu: copiar a quente não é backup de banco.
    for (const m of chosenMounts.filter((x) => x.suspectedDatabase)) {
      r.warnings.push(
        onlyDatabases
          ? `${m.service}: "${m.destination}" parece a pasta de dados de um banco ${BACKUP_ENGINE_LABELS[m.suspectedDatabase!]} que o painel não reconheceu. Sem um dump, ela não entra no backup só do banco: este backup ficou incompleto. Use uma imagem de banco reconhecida ou defina as variáveis do banco para o painel fazer o dump.`
          : `${m.service}: "${m.destination}" parece a pasta de dados de um banco ${BACKUP_ENGINE_LABELS[m.suspectedDatabase!]} que o painel não reconheceu. Ela foi copiada com o banco ligado, o que NÃO é um backup confiável do banco (a cópia pode não abrir). Este backup ficou incompleto e não substitui as cópias completas anteriores. Use uma imagem de banco reconhecida ou defina as variáveis do banco para o painel fazer o dump.`,
      );
      this.incomplete.add(r);
    }
    const extras = onlyDatabases ? [] : t.extraFolders;
    const withSource = !onlyDatabases && detection.sourceFolder !== null && chosen("src", true);
    if (onlyDatabases && dbs.length === 0) {
      throw new NothingToBackup("Nenhum banco de dados deste projeto está marcado para o backup: não há o que copiar no backup só do banco. Marque um banco na aba Backups do projeto ou use o backup completo.");
    }
    if (dbs.length + mounts.length + extras.length + (withSource ? 1 : 0) === 0) {
      throw new NothingToBackup("Nada marcado para o backup. Marque pelo menos um item na aba Backups do projeto ou desligue o backup automático deste projeto.");
    }
    const containers = await docker.projectContainers(project.slug);
    const byService = new Map<string, ProjectContainer>();
    for (const c of containers) if (!byService.has(c.service) || c.running) byService.set(c.service, c);
    const need = (service: string): ProjectContainer => {
      const c = byService.get(service);
      if (!c) throw new BackupFailure(`O serviço "${service}" não tem container. Faça o deploy e tente de novo.`);
      return c;
    };

    this.step(r, "Conferir o espaço em disco");
    const coveredSize = (service: string) =>
      detection.mounts.filter((m) => m.service === service && m.coveredByDump).reduce((s, m) => s + (m.sizeBytes ?? 0), 0);
    // Servidor com banco desmarcado e tamanho de cada banco conhecido: conta só os que entram (um banco enorme fora
    // do backup não pode fazer o backup falhar por falta de espaço). Sem isso, o volume de dados inteiro, como antes.
    const dbSize = (d: DetectedDatabase): number => {
      const list = allowsDatabaseChoice(d.engine) && Array.isArray(d.databases) ? d.databases : null;
      const out = new Set(exclusions[d.id] ?? []);
      if (!list || !list.some((x) => out.has(x.name)) || list.some((x) => x.sizeBytes === null)) return coveredSize(d.service);
      return list.filter((x) => !out.has(x.name)).reduce((sum, x) => sum + (x.sizeBytes ?? 0), 0);
    };
    const estimate =
      dbs.reduce((s, d) => s + dbSize(d), 0) +
      mounts.reduce((s, m) => s + (m.sizeBytes ?? 0), 0) +
      (withSource ? (detection.sourceFolder!.sizeBytes ?? 0) : 0);
    await this.ensureSpace(estimate, this.remoteFactor());
    this.checkCancel(r);
    // Dump e cópias: o total é a estimativa da detecção (tamanho dos volumes dos bancos e dos marcados); o dump
    // de um banco tem outro tamanho que o volume dele, então pode passar (totalEstimated). Zero = desconhecido.
    const progress = this.progressOf(r);
    progress.begin("dump", estimate, true);
    const counted = { onBytes: (n: number) => progress.add(n), signal: this.signalOf(r) };

    const items: ManifestItem[] = [];
    // Nomes de arquivo dentro do .7z: a troca de caracteres ("a b" e "a/b"
    // viram "a_b") podia dar o mesmo nome a dois itens, e o segundo
    // sobrescrevia o primeiro. Repetido (sem diferenciar maiúsculas, por
    // causa do Windows) ganha sufixo: a_b.sql, a_b-2.sql… O manifesto guarda
    // o arquivo de cada item, então a restauração não muda.
    const namer = uniqueNamer();
    const unique = namer.unique;
    let emptiedByChoice = false;
    if (dbs.length > 0) {
      this.step(r, "Copiar os bancos de dados");
      this.stage(r, "dump");
      await mkdir(path.join(content, "bancos"), { recursive: true });
      for (const db of dbs) {
        this.checkCancel(r);
        const c = need(db.service);
        if (!c.running) throw new BackupFailure(`O banco "${db.service}" está parado. Ligue o projeto e tente de novo.`);
        const base = itemFileName(db.service, "").replace(/__raiz$/, "");
        if (db.engine !== "redis") {
          try {
            if (db.engine === "postgres") await this.sweepLeftoverDatabases(c.id, db.service, (m) => r.warnings.push(m));
            const exclude = allowsDatabaseChoice(db.engine) ? new Set(exclusions[db.id] ?? []) : undefined;
            const dumped = await this.dumpDatabaseItem(r, c.id, db, content, base, namer, exclude ? { exclude } : {});
            noteLeftOut(db.service, dumped.excluded);
            if (dumped.item) items.push(dumped.item);
            else {
              emptiedByChoice = true;
              this.step(r, `Todos os bancos de ${db.service} estão desmarcados: o servidor ficou fora deste backup`);
            }
          } catch (err) {
            // Cancelado no meio do dump: é o cancelamento, não um banco que falhou.
            this.checkCancel(r);
            // Banco reconhecido só por sinais/sonda (não pela imagem) e o dump falhou: pode ser um falso positivo.
            // Um erro de detecção nunca derruba o backup inteiro do projeto: vira aviso e o backup fica incompleto.
            // Servidor visto RODANDO pela sonda: a confiança é alta, a falha continua derrubando o backup (e avisando).
            if (db.detectedBy === "image" || db.detectedBy === undefined || db.serverRunning) throw err;
            r.warnings.push(
              `${db.service}: o painel achou que é um banco ${BACKUP_ENGINE_LABELS[db.engine]} (não pela imagem), mas o dump falhou (${reasonOf(err).slice(0, 160)}). Este serviço ficou fora do backup, que ficou incompleto e não substitui as cópias completas anteriores. Se ele não é um banco, ignore; se é, confira as variáveis do banco.`,
            );
            this.incomplete.add(r);
            // Não é uma falha do backup inteiro, mas um banco de verdade ficaria sem cópia em silêncio: avisa.
            this.opts.notify?.({
              kind: "backup_failed",
              key: `backup-incomplete-db:${r.target}:${db.service}`,
              title: `Backup de ${r.targetName} incompleto: o serviço ${db.service} não foi copiado`,
              body: [`O painel acha que ${db.service} é um banco ${BACKUP_ENGINE_LABELS[db.engine]}, mas o dump falhou: ${reasonOf(err).slice(0, 160)}`.slice(0, 250)],
              path: `/projects/${r.target.slice(8)}/backups`,
            });
          }
        } else {
          // O SAVE grava o que está na memória no dump.rdb. Sem o "OK", o
          // /data copiado pode estar velho (ou sem dump nenhum): o backup
          // segue, mas fica marcado como incompleto e avisa.
          const saved = await docker.execCapture(c.id, REDIS_SAVE, []).then(
            (out) => ({ ok: out.trim() === "OK", why: out.trim().split("\n")[0] || "sem resposta" }),
            (err: unknown) => ({ ok: false, why: reasonOf(err) }),
          );
          if (!saved.ok) {
            r.warnings.push(
              `${db.service}: o Redis não confirmou o SAVE (${saved.why.slice(0, 160)}). A cópia do /data dele pode estar desatualizada: este backup ficou incompleto e não substitui as cópias completas anteriores.`,
            );
            this.incomplete.add(r);
          }
          // O SAVE (acima) não recebe o sinal: ele termina antes. A cópia do /data, sim.
          this.checkCancel(r);
          const file = unique("bancos", `${base}-redis`, ".tar");
          await docker.copyOut(c.id, "/data", path.join(content, file), counted);
          items.push({ type: "database", service: db.service, engine: "redis", file, destination: "/data" });
        }
      }
    }
    if (mounts.length + extras.length > 0) {
      this.step(r, "Copiar os arquivos");
      this.stage(r, "files");
      for (const m of mounts) {
        this.checkCancel(r);
        const c = need(m.service);
        const file = unique("volumes", itemFileName(m.service, m.destination), ".tar");
        await mkdir(path.join(content, "volumes"), { recursive: true });
        await docker.copyOut(c.id, m.destination, path.join(content, file), counted);
        items.push({ type: "mount", service: m.service, destination: m.destination, mountType: m.type, source: m.source, isFile: m.isFile, file });
      }
      for (const x of extras) {
        this.checkCancel(r);
        const c = need(x.service);
        const file = unique("pastas", itemFileName(x.service, x.path), ".tar");
        await mkdir(path.join(content, "pastas"), { recursive: true });
        await docker.copyOut(c.id, x.path, path.join(content, file), counted);
        items.push({ type: "extra", service: x.service, destination: x.path, file });
      }
    }
    if (withSource) {
      this.step(r, "Copiar o código (o projeto não vem do GitHub)");
      this.stage(r, "files");
      this.checkCancel(r);
      const src = detection.sourceFolder!.path;
      await mkdir(path.join(content, "codigo"), { recursive: true });
      await this.tar.create(path.dirname(src), path.basename(src), path.join(content, "codigo", "codigo.tar"), this.signalOf(r));
      // O tar do código roda fora do painel (sem fluxo para contar): os bytes entram de uma vez, no fim.
      try {
        progress.add((await stat(path.join(content, "codigo", "codigo.tar"))).size);
      } catch {
        /* sem o tamanho, o código não soma no progresso; o backup segue */
      }
      items.push({ type: "source", destination: src, file: "codigo/codigo.tar" });
    }
    this.checkCancel(r);
    // Os servidores marcados ficaram vazios só agora (a lista lida na hora do dump tinha tudo desmarcado) e não
    // sobrou nada: é o mesmo caso de "nada marcado".
    if (items.length === 0 && emptiedByChoice && !this.incomplete.has(r)) {
      throw new NothingToBackup(
        onlyDatabases
          ? "Todos os bancos dos servidores marcados estão desmarcados: não há o que copiar no backup só do banco. Marque um banco na aba Backups do projeto ou use o backup completo."
          : "Nada marcado para o backup. Marque pelo menos um item na aba Backups do projeto ou desligue o backup automático deste projeto.",
      );
    }
    if (leftOut.length > 0) {
      r.excludedDatabases = leftOut;
      this.step(r, `Fora deste backup, por escolha: ${leftOut.map((x) => x.names.map((n) => `${x.service}/${n}`).join(", ")).join(", ").slice(0, 300)}`);
    }
    const inputs = ["bancos", "volumes", "pastas", "codigo"].map((d) => path.join(content, d)).filter((p) => existsSync(p));
    return {
      inputs,
      manifest: {
        version: 1,
        kind: "project",
        name: project.name,
        projectId: project.id,
        slug: project.slug,
        createdAt: new Date(this.now()).toISOString(),
        scope,
        items,
        ...(leftOut.length > 0 ? { excludedDatabases: leftOut } : {}),
      },
    };
  }

  /**
   * Dump lógico de UM servidor de banco (PostgreSQL, MySQL/MariaDB, MongoDB) feito dentro do container. Grava em
   * `content` e devolve o item do manifesto. Usado pelo backup do projeto e pela cópia de segurança de antes de
   * restaurar.
   *
   * Filtro (só PostgreSQL e MySQL/MariaDB; a lista de bancos é lida AGORA, no servidor):
   *  - `exclude` (backup): os bancos desmarcados ficam de fora e voltam em `excluded`; um banco criado depois de
   *    salva a escolha entra sozinho. Todos desmarcados = `item` null (o servidor fica fora, como desmarcado);
   *  - `only` (cópia de segurança): só estes bancos, os que a restauração vai sobrescrever (o resto não é tocado).
   * Os papéis do PostgreSQL (_papeis.sql) entram sempre que o servidor entra.
   */
  private async dumpDatabaseItem(
    r: BackupRecord,
    container: string,
    db: { service: string; engine: BackupDatabaseEngine },
    content: string,
    base: string,
    namer: { unique: (dir: string, base: string, ext: string) => string; reserve: (file: string) => void },
    filter: { exclude?: ReadonlySet<string>; only?: ReadonlySet<string> } = {},
  ): Promise<{ item: ManifestItem | null; excluded: string[] }> {
    const docker = this.opts.docker;
    const pick = async (): Promise<{ included: string[]; excluded: string[]; total: number }> => {
      const names = parseDatabaseList(await docker.execCapture(container, databaseListScript(db.engine), [])).map((d) => d.name);
      const excluded = names.filter((n) => filter.exclude?.has(n));
      const included = names.filter((n) => !filter.exclude?.has(n) && (!filter.only || filter.only.has(n)));
      return { included, excluded, total: names.length };
    };
    if (db.engine === "postgres") {
      const [, globals, one] = dumpPlan("postgres");
      const { included, excluded, total } = await pick();
      if (filter.exclude && total > 0 && included.length === 0) return { item: null, excluded };
      const dir = path.join(content, "bancos", base);
      await mkdir(dir, { recursive: true });
      const globalsFile = `bancos/${base}/_papeis.sql${ZSTD_EXT}`;
      namer.reserve(globalsFile);
      const item: ManifestItem = { type: "database", service: db.service, engine: "postgres", compression: DUMP_COMPRESSION, databases: [] };
      try {
        const out = await docker.execToFile(container, globals!.script, [], path.join(content, globalsFile), this.dumpOutput(r));
        item.globalsFile = globalsFile;
        if (typeof out.rawBytes === "number") item.globalsRawBytes = out.rawBytes;
      } catch {
        this.checkCancel(r); // interrompido pelo "Cancelar backup": não é um aviso, é o fim
        r.warnings.push(`${db.service}: os papéis (usuários) do Postgres não foram copiados; os bancos foram.`);
      }
      for (const name of included) {
        this.checkCancel(r);
        // o nome vem do servidor: no arquivo só entram letras, números, ponto, hífen e sublinhado
        const file = namer.unique(`bancos/${base}`, name.replace(/[^A-Za-z0-9._-]+/g, "_"), `.sql${ZSTD_EXT}`);
        const raw = await this.dumpTo(r, container, one!.script, [name], path.join(content, file), db.service);
        item.databases!.push({ name, file, ...(raw !== undefined ? { rawBytes: raw } : {}) });
      }
      return { item, excluded };
    }
    const plan = dumpPlan(db.engine);
    const all = plan.find((p) => p.id === "all")!;
    const file = namer.unique("bancos", base, `${all.ext ?? ""}${ZSTD_EXT}`);
    const dumped = (raw: number | undefined): Pick<ManifestItem, "compression" | "file" | "rawBytes"> => ({
      compression: DUMP_COMPRESSION,
      file,
      ...(raw !== undefined ? { rawBytes: raw } : {}),
    });
    if (db.engine === "mysql" || db.engine === "mariadb") {
      const { included, excluded, total } = await pick();
      if (filter.exclude && total > 0 && included.length === 0) return { item: null, excluded };
      if (included.length === 0) throw new BackupFailure(`O dump do banco "${db.service}" falhou: nenhum banco para copiar`);
      await mkdir(path.join(content, "bancos"), { recursive: true });
      const raw = await this.dumpTo(r, container, all.script, included, path.join(content, file), db.service);
      return { item: { type: "database", service: db.service, engine: db.engine, ...dumped(raw), databaseNames: included }, excluded };
    }
    await mkdir(path.join(content, "bancos"), { recursive: true });
    const raw = await this.dumpTo(r, container, all.script, [], path.join(content, file), db.service);
    return { item: { type: "database", service: db.service, engine: db.engine, ...dumped(raw) }, excluded: [] };
  }

  /**
   * Os bytes de um fluxo do backup somam no progresso dele (a cópia de segurança da restauração não mede), e o
   * "Cancelar backup" interrompe o fluxo (`signal`; fora de um backup, nenhum).
   */
  private countBytes(r: BackupRecord): { onBytes: (n: number) => void; signal?: AbortSignal } {
    const progress = this.progressOf(r);
    const signal = this.signalOf(r);
    return { onBytes: (n) => progress.add(n), ...(signal ? { signal } : {}) };
  }

  /**
   * Saída de um dump: contada, comprimida pelo zstd e, num backup, marcada com o id dele (TWS_BACKUP_JOB) para o
   * "Cancelar backup" encerrar o processo dentro do container (backup-docker.ts).
   */
  private dumpOutput(r: BackupRecord): DumpOutput {
    return { ...this.countBytes(r), compress: DUMP_COMPRESSION, ...(this.runs.has(r) ? { job: r.id } : {}) };
  }

  /** Dump comprimido pelo zstd no caminho. Devolve o tamanho SEM compressão (undefined = o Docker não disse). */
  private async dumpTo(r: BackupRecord, container: string, script: string, args: string[], out: string, service: string): Promise<number | undefined> {
    try {
      const { rawBytes } = await this.opts.docker.execToFile(container, script, args, out, this.dumpOutput(r));
      return typeof rawBytes === "number" ? rawBytes : undefined;
    } catch (err) {
      this.checkCancel(r);
      throw new BackupFailure(`O dump do banco "${service}" falhou: ${reasonOf(err)}`);
    }
  }

  private async collectEmail(r: BackupRecord, content: string): Promise<{ inputs: string[]; manifest: Manifest }> {
    const docker = this.opts.docker;
    const mail = this.opts.mail;
    const state = await docker.state(mail.container);
    if (!state.exists) throw new BackupFailure("O servidor de e-mail ainda não foi criado nesta instalação.");
    this.step(r, "Conferir o espaço em disco");
    const { sizes } = await docker.sizes([{ id: "mail", kind: "volume", source: mail.volume }]);
    await this.ensureSpace(sizes.mail ?? 0, this.remoteFactor());
    this.checkCancel(r);
    // Total: o volume de dados do e-mail (a configuração e o webmail somam por cima: estimativa).
    this.progressOf(r).begin("dump", sizes.mail ?? null, true);
    const counted = this.countBytes(r);
    await mkdir(path.join(content, "email"), { recursive: true });
    const items: ManifestItem[] = [];
    // Cópia consistente: o Stalwart fica parado só durante a cópia (quem
    // manda e-mail tenta de novo sozinho; ninguém perde mensagem).
    this.step(r, "Parar o e-mail por alguns segundos e copiar");
    const paths = (await mail.pathsFor?.(mail.container)) ?? mail;
    this.stage(r, "email_stopped");
    // O stop e o start NÃO recebem o sinal: o e-mail parado é sempre religado, cancelado ou não.
    if (state.running) await docker.stop(mail.container);
    try {
      this.checkCancel(r);
      await docker.copyOut(mail.container, paths.dataPath, path.join(content, "email", "stalwart-data.tar"), counted);
      items.push({ type: "email", part: "stalwart-data", file: "email/stalwart-data.tar" });
      this.checkCancel(r);
      await docker.copyOut(mail.container, paths.etcPath, path.join(content, "email", "stalwart-etc.tar"), counted);
      items.push({ type: "email", part: "stalwart-etc", file: "email/stalwart-etc.tar" });
    } finally {
      if (state.running) await docker.start(mail.container);
    }
    this.stage(r, "files");
    this.checkCancel(r);
    const webmail = await docker.state(mail.webmailContainer);
    if (webmail.exists) {
      this.step(r, "Copiar o webmail");
      await docker.copyOut(mail.webmailContainer, mail.webmailPath, path.join(content, "email", "webmail.tar"), counted);
      items.push({ type: "email", part: "webmail", file: "email/webmail.tar" });
    }
    return {
      inputs: [path.join(content, "email")],
      manifest: { version: 1, kind: "email", name: "E-mail", createdAt: new Date(this.now()).toISOString(), items },
    };
  }

  private panelEntries = async (): Promise<string[]> => {
    const legacyProjects = path.resolve(path.join(this.opts.dataDir, "projects")) === path.resolve(this.opts.projectsDir);
    const names = await readdir(this.opts.dataDir);
    return names
      .filter((n) => n !== "backups" && n !== "api-tokens.json" && n !== MAIL_SEND_CONTENT_DIRNAME && n !== METRICS_MINUTE_DIRNAME && !(n === "projects" && legacyProjects) && !TEMP_FILE_RE.test(n))
      .map((n) => path.join(this.opts.dataDir, n));
  };

  private async collectPanel(r: BackupRecord, staging: string): Promise<{ inputs: string[]; manifest: Manifest }> {
    this.step(r, "Conferir o espaço em disco");
    const live = await this.panelEntries();
    let size = 0;
    for (const p of live) {
      const s = await stat(p).catch(() => null);
      if (s) size += s.isDirectory() ? await dirSize(p) : s.size;
    }
    await this.ensureSpace(size, this.remoteFactor());
    this.checkCancel(r);
    this.step(r, "Copiar o diretório de dados do painel");
    this.stage(r, "files");
    // Total: o tamanho medido agora (os arquivos podem mudar até a cópia; os certificados do Caddy somam por cima).
    const progress = this.progressOf(r);
    progress.begin("dump", size, true);
    // O 7-Zip compacta uma cópia: com os arquivos em uso, um que some ou muda
    // no meio sai do .7z sem aviso (código 1 do 7-Zip, achado 3 da revisão).
    const copy = path.join(staging, "painel");
    await mkdir(copy, { recursive: true, mode: 0o700 });
    const inputs: string[] = [];
    for (const p of live) {
      const name = path.basename(p);
      await snapshotTree(p, path.join(copy, name), name, (n) => progress.add(n), this.signalOf(r));
      // o que sumiu entre listar e copiar não entra (foi apagado de propósito)
      if (await lstat(path.join(copy, name)).catch(() => null)) inputs.push(path.join(copy, name));
    }
    return { inputs, manifest: { version: 1, kind: "panel", name: "Painel", createdAt: new Date(this.now()).toISOString(), items: [] } };
  }

  /**
   * Certificados e conta ACME do Caddy (/data do paas-caddy). São CHAVES
   * PRIVADAS: só entram na cópia externa cifrada com a senha dos backups
   * (`externo.7z`); a cópia da VPS não tem senha e a externa sem cifra
   * também não. Sem isso, restaurar numa VPS nova reemite tudo de uma vez e
   * pode bater no limite do Let's Encrypt (50 certificados novos por semana
   * por domínio registrado). Falha aqui vira aviso: nunca impede o backup do painel.
   * Devolve as pastas a somar só à cópia cifrada.
   */
  private async collectCaddy(r: BackupRecord, staging: string): Promise<string[]> {
    const caddy = this.opts.caddy;
    if (!caddy) return [];
    if (!this.storage() || !this.config.encryption.enabled || !this.password()) {
      this.step(r, "Certificados do Caddy: só entram na cópia externa cifrada (fora desta vez)");
      return [];
    }
    this.step(r, "Copiar os certificados e a conta do Let's Encrypt (Caddy)");
    this.checkCancel(r);
    let exists = false;
    try {
      exists = (await this.opts.docker.state(caddy.container)).exists;
    } catch {
      /* sem resposta do Docker: tratado como "sem Caddy" abaixo */
    }
    if (!exists) {
      this.step(r, "O Caddy ainda não foi criado nesta VPS: não há certificados para guardar");
      return [];
    }
    const dir = path.join(staging, CADDY_ARCHIVE_DIR);
    await mkdir(dir, { recursive: true, mode: 0o700 });
    try {
      await this.opts.docker.copyOut(caddy.container, caddy.dataPath, path.join(dir, CADDY_ARCHIVE_FILE), this.countBytes(r));
    } catch (err) {
      await rm(dir, { recursive: true, force: true });
      this.checkCancel(r); // interrompido pelo "Cancelar backup": não é um aviso, é o fim
      r.warnings.push(
        `Não foi possível copiar os certificados do Caddy (${reasonOf(err)}). O backup do painel foi feito sem eles; ao restaurar numa VPS nova, os certificados serão emitidos de novo.`,
      );
      return [];
    }
    return [dir];
  }

  /** Quanto espaço a mais o backup ocupa enquanto roda (cópia, .7z, cifrado e conferência). */
  private remoteFactor(): number {
    const d = this.config.destination;
    return d && this.config.encryption.enabled ? 3.2 : d ? 2.4 : 2.2;
  }

  /** Backups em andamento que ficaram incompletos (ver StoredCopyInfo.incomplete). */
  private readonly incomplete = new WeakSet<BackupRecord>();
  /** Bancos desmarcados SÓ para um backup pedido à mão (por cima dos guardados; ver runNow). */
  private readonly runExclusions = new WeakMap<BackupRecord, BackupExcludedDatabases>();

  /** Medidor de bytes de cada backup em andamento (record.progress). */
  private readonly trackers = new WeakMap<BackupRecord, BackupProgressTracker>();

  /** O medidor do registro; restauração, conferência e teste de restauração não medem (NO_PROGRESS). */
  private progressOf(r: BackupRecord): Pick<BackupProgressTracker, "begin" | "add" | "set" | "clear"> {
    return this.trackers.get(r) ?? NO_PROGRESS;
  }

  /**
   * Tamanho das entradas do 7-Zip (o total da compactação). 0 = não deu para medir (o medidor trata como
   * desconhecido): um arquivo que some no meio da medição nunca derruba o backup.
   */
  private async inputsSize(inputs: string[]): Promise<number> {
    let total = 0;
    try {
      for (const p of inputs) {
        const s = await lstat(p);
        total += s.isDirectory() ? await dirSize(p) : s.size;
      }
    } catch {
      return 0;
    }
    return total;
  }

  /**
   * Nome que NENHUMA cópia conhecida usa: nem a pasta da VPS, nem o
   * armazenamento externo, nem o histórico deste alvo (M5). Sem isso, depois que
   * a retenção apaga a cópia local, um backup no mesmo minuto reaproveitava o
   * nome e o envio sobrescrevia a cópia externa antiga. Se o armazenamento não
   * responder à listagem, vale o resto — e o envio ainda confere antes de gravar.
   */
  private async uniqueName(dir: string, folder: string, target: string, scope: BackupScope = "full"): Promise<string> {
    const used = new Set<string>();
    for (const f of await this.localFiles(folder)) used.add(f);
    for (const h of this.history) if (h.target === target && h.fileName) used.add(h.fileName);
    const prefix = `${folder}/`;
    for (const key of Object.keys(this.config.checks)) if (key.startsWith(prefix)) used.add(key.slice(prefix.length));
    const storage = this.storage();
    if (storage) {
      const remotePrefix = `${BACKUP_ROOT_FOLDER}/${folder}/`;
      try {
        for (const o of await storage.list(remotePrefix)) used.add(o.key.slice(remotePrefix.length));
      } catch {
        /* sem listagem: a conferência antes do envio ainda protege a cópia externa */
      }
    }
    // AAAA-MM-DD_HH-MM[-N][-banco].7z (backupFileName, @paas/core): cada escopo tem a sua sequência de colisão.
    const stamp = backupFileStamp(new Date(this.now()));
    for (let seq = 1; seq <= MAX_BACKUP_FILE_SEQ; seq++) {
      const name = backupFileName(stamp, scope, seq);
      if (!used.has(name) && !existsSync(path.join(dir, name))) return name;
    }
    throw new BackupFailure(`Já existem ${MAX_BACKUP_FILE_SEQ} backups deste item neste minuto. Tente de novo no próximo minuto.`);
  }

  /** Cópias da VPS do mais antigo ao mais novo (data registrada; sem ela, a do arquivo; sem ela, a do nome). */
  private async orderedLocalFiles(folder: string): Promise<string[]> {
    const names = await this.localFiles(folder);
    const when = new Map<string, number>();
    for (const n of names) {
      const recorded = this.config.checks[BackupService.checkKey(folder, n)]?.local?.createdAt;
      const at = recorded ? Date.parse(recorded) : (await stat(path.join(this.backupsDir, folder, n)).then((s) => s.mtimeMs).catch(() => NaN));
      if (!Number.isNaN(at)) when.set(n, at);
    }
    return orderBackupFiles(names, (n) => when.get(n) ?? null);
  }

  private async localFiles(folder: string): Promise<string[]> {
    try {
      return (await readdir(path.join(this.backupsDir, folder))).filter(isValidBackupFileName).sort();
    } catch {
      return [];
    }
  }

  /** `stored`: os dumps que já saíram comprimidos (zstd): entram no .7z só guardados, nas duas cópias. */
  private async finishArchive(r: BackupRecord, folder: string, staging: string, inputs: string[], encryptedOnly: string[] = [], stored: string[] = []): Promise<void> {
    const t = this.target(r.target);
    const complete = !this.incomplete.has(r);
    // Bancos de fora por escolha ficam guardados junto da cópia (a tela de restaurar avisa); não mudam o "completo".
    const mark: StoredCopyInfo = {
      ...(complete ? {} : { incomplete: true }),
      ...(r.excludedDatabases && r.excludedDatabases.length > 0 ? { excludedDatabases: r.excludedDatabases } : {}),
    };
    const scope = backupScopeOf(r);
    // Só o backup COMPLETO conta para a agenda e para os avisos (último sucesso, última cópia externa conferida e
    // enviada, aviso de atraso): o só do banco não adia o completo automático nem cala o backup_stale.
    const counts = scope === "full";
    this.step(r, "Compactar (.7z)");
    this.stage(r, "compress_local");
    this.checkCancel(r);
    const signal = this.signalOf(r);
    const localDir = path.join(this.backupsDir, folder);
    await mkdir(localDir, { recursive: true });
    const name = await this.uniqueName(localDir, folder, r.target, scope);
    const plain = path.join(staging, "local.7z");
    const progress = this.progressOf(r);
    // Compactação em duas etapas (backup-archive.ts): o que vai comprimido (LZMA2) e os dumps .zst, só guardados. O
    // 7-Zip diz a porcentagem dos bytes de entrada de CADA etapa; a barra junta as duas pelo peso em bytes de cada uma
    // (os guardados vêm depois dos comprimidos). O total é o tamanho das entradas.
    const storedSize = await this.inputsSize(stored);
    const compress = async (archive: string, from: string[], password: string | null): Promise<void> => {
      const total = await this.inputsSize(from);
      const weight = { packed: Math.max(0, total - storedSize), stored: Math.min(storedSize, total) };
      progress.begin("compress", total, false);
      // A maior porcentagem vista em cada etapa: uma leitura menor (o 7-Zip reescrevendo a linha) nunca faz a barra voltar.
      const best = { packed: 0, stored: 0 };
      await this.opts.archiver.create(archive, from, {
        ...(password ? { password } : {}),
        ...(stored.length > 0 ? { stored } : {}),
        // "Cancelar backup" mata o 7zz na hora
        ...(signal ? { signal } : {}),
        onProgress: (percent, part = "packed") => {
          best[part] = Math.max(best[part], percent);
          // a etapa dos guardados começa com a comprimida já inteira
          const packed = part === "stored" ? 100 : best.packed;
          progress.set(Math.round((weight.packed * packed + weight.stored * best.stored) / 100));
        },
      });
    };
    await compress(plain, inputs, null);
    // Cancelado com o .7z pronto, mas ainda na pasta temporária: nada novo entra na VPS (a pasta some no fim).
    this.checkCancel(r);
    const localPath = path.join(localDir, name);
    await rename(plain, localPath);
    r.fileName = name;
    r.local = true;
    // Daqui em diante a cópia da VPS fica, mesmo cancelando: o resto é a cópia externa.
    this.stage(r, "local_saved");
    r.sizeBytes = (await stat(localPath)).size;
    // Hash e tamanho guardados: o "Conferir" compara com eles depois.
    const createdAt = new Date(this.now()).toISOString();
    this.copyInfo(folder, name, "local", { createdAt, sha256: await sha256File(localPath), size: r.sizeBytes, ...mark });
    if (complete && counts) t.lastSuccessAt = new Date(this.now()).toISOString();
    // Cópias na VPS além das N mais recentes DE CADA ESCOPO (nunca a última completa; um só do banco nunca apaga
    // um completo). Nunca a recém-criada, qualquer que seja a ordem dos nomes.
    const local = await this.orderedLocalFiles(folder);
    for (const old of scopedRetentionVictims(local, t.localKeep, (f) => !this.config.checks[BackupService.checkKey(folder, f)]?.local?.incomplete, name)) {
      await rm(path.join(localDir, old), { force: true });
      this.dropCopy(folder, old, "local");
    }

    const storage = this.storage();
    if (!storage) return;
    const encrypt = this.config.encryption.enabled;
    const pw = encrypt ? this.password() : null;
    if (encrypt && !pw) {
      r.remote = "skipped";
      r.remoteDetail = "Defina a senha dos backups (Configurações → Backups) para enviar a cópia externa cifrada.";
      return;
    }
    const key = `${BACKUP_ROOT_FOLDER}/${folder}/${name}`;
    /** O envio começou (o nome foi conferido como livre antes): um objeto com ele, depois de cancelar, é deste envio. */
    let uploadStarted = false;
    try {
      this.checkCancel(r);
      this.step(r, encrypt ? "Cifrar e enviar para o armazenamento externo" : "Enviar para o armazenamento externo");
      r.remote = "uploading";
      r.remoteEncrypted = encrypt;
      let upload = localPath;
      if (encrypt) {
        // A cópia externa é um SEGUNDO .7z, cifrado (nomes inclusive): a da VPS fica sem senha.
        this.stage(r, "compress_remote");
        upload = path.join(staging, "externo.7z");
        await compress(upload, [...inputs, ...encryptedOnly], pw);
        this.checkCancel(r);
      }
      this.stage(r, "upload");
      const hash = await sha256File(upload, signal);
      const uploadSize = (await stat(upload)).size;
      // Nunca sobrescreve uma cópia externa que já exista com esse nome.
      if ((await storage.list(key)).some((o) => o.key === key)) {
        throw new BackupFailure(`Já existe uma cópia externa com o nome ${name}. O envio foi recusado para não sobrescrevê-la.`);
      }
      this.checkCancel(r);
      progress.begin("upload", uploadSize, false);
      uploadStarted = true;
      await storage.upload(key, upload, { onBytes: (sent) => progress.set(sent), ...(signal ? { signal } : {}) });
      this.copyInfo(folder, name, "remote", { createdAt, sha256: hash, size: uploadSize, encrypted: encrypt, ...mark });
      r.remote = "uploaded";
      this.step(r, "Conferir a cópia externa (baixar e abrir)");
      this.stage(r, "remote_verify");
      this.checkCancel(r);
      const back = path.join(staging, "conferencia.7z");
      // Conferência: os bytes baixados de volta (o hash e o teste do 7-Zip que vêm depois não têm contagem).
      progress.begin("verify", uploadSize, false);
      await storage.download(key, back, { onBytes: (n) => progress.add(n), ...(signal ? { signal } : {}) });
      if ((await sha256File(back, signal)) !== hash) {
        throw new BackupFailure("A cópia baixada de volta não bate com a enviada (hash diferente). Nada foi apagado.");
      }
      await this.opts.archiver.test(back, pw, signal);
      await rm(back, { force: true });
      if (encrypt) await rm(upload, { force: true });
      r.remote = "verified";
      const verifiedAt = new Date(this.now()).toISOString();
      if (counts) {
        t.lastRemoteVerifiedAt = verifiedAt;
        if (complete) t.lastRemoteSentAt = verifiedAt;
        t.lastStaleNoticeAt = null;
      }
      // A conferência automática depois do envio também conta como "conferido em".
      this.copyInfo(folder, name, "remote", { check: { status: "ok", at: verifiedAt, reason: null } });
      this.step(r, "Apagar os backups externos mais antigos");
      // Ponto sem volta: apagar não para pela metade; um "Cancelar backup" daqui em diante é recusado.
      this.noReturn(r);
      const prefix = `${BACKUP_ROOT_FOLDER}/${folder}/`;
      const listed = (await storage.list(prefix)).filter((o) => isValidBackupFileName(o.key.slice(prefix.length)));
      const modified = new Map(listed.map((o) => [o.key.slice(prefix.length), o.lastModified ? Date.parse(o.lastModified) : NaN]));
      const remote = orderBackupFiles(
        listed.map((o) => o.key.slice(prefix.length)),
        (f) => {
          const recorded = this.config.checks[BackupService.checkKey(folder, f)]?.remote?.createdAt;
          const at = recorded ? Date.parse(recorded) : (modified.get(f) ?? NaN);
          return Number.isNaN(at) ? null : at;
        },
      );
      for (const old of scopedRetentionVictims(remote, t.remoteKeep, (f) => !this.config.checks[BackupService.checkKey(folder, f)]?.remote?.incomplete, name)) {
        await storage.remove(`${prefix}${old}`);
        this.dropCopy(folder, old, "remote");
      }
    } catch (err) {
      const run = this.runs.get(r);
      if (run && this.isCancelled(run)) {
        // "Cancelar backup" depois da cópia da VPS salva: ela fica. A externa: pela metade, apagada; enviada e não
        // conferida, fica como está ("enviado, não conferido"); conferida, fica (a retenção externa não roda).
        await this.cancelledRemote(r, storage, key, uploadStarted);
        return;
      }
      if (r.remote !== "verified") r.remote = "failed";
      r.remoteDetail = reasonOf(err);
      for (const s of r.steps) if (s.status === "running") s.status = "failed";
    }
  }

  /**
   * A cópia externa cancelada. Envio interrompido: o envio em partes já foi abortado pelo armazenamento (backup-s3.ts);
   * se mesmo assim o objeto ficou completo por corrida (o servidor gravou antes de ver o cancelamento), ele é apagado:
   * o nome foi conferido como livre antes do envio, então só pode ser deste backup.
   */
  private async cancelledRemote(r: BackupRecord, storage: BackupStorage, key: string, uploadStarted: boolean): Promise<void> {
    if (r.remote === "uploaded") {
      r.remoteDetail = "Cancelado durante a conferência: a cópia externa foi enviada, mas não foi conferida. Use \"Conferir\" para conferi-la.";
      return;
    }
    if (r.remote === "verified") return;
    r.remote = "cancelled";
    r.remoteDetail = "A cópia externa foi cancelada; a cópia da VPS foi salva.";
    if (!uploadStarted) return;
    try {
      if ((await storage.list(key)).some((o) => o.key === key)) await storage.remove(key);
    } catch (err) {
      this.log(`Backups: depois de cancelar o envio de ${r.targetName}, não foi possível conferir se sobrou uma cópia externa pela metade (${reasonOf(err)}).`);
    }
  }

  // -------------------------------------------------------------------------
  // Conferir backups ("Conferir" e "Conferir todos")
  // -------------------------------------------------------------------------

  private static checkKey(folder: string, fileName: string): string {
    return `${folder}/${fileName}`;
  }

  /** Junta dados de uma cópia ao que já se sabe dela. */
  private copyInfo(folder: string, fileName: string, where: BackupCopyWhere, info: StoredCopyInfo): void {
    const key = BackupService.checkKey(folder, fileName);
    const entry = (this.config.checks[key] ??= {});
    entry[where] = { ...(entry[where] ?? {}), ...info };
  }

  /** A cópia foi apagada (retenção): esquece o que se sabia dela. */
  private dropCopy(folder: string, fileName: string, where: BackupCopyWhere): void {
    const key = BackupService.checkKey(folder, fileName);
    const entry = this.config.checks[key];
    if (!entry) return;
    delete entry[where];
    if (!entry.local && !entry.remote) delete this.config.checks[key];
  }

  private folderOf(target: string, projects: Project[]): string | null {
    if (target === "panel") return "_painel";
    if (target === "email") return "_email";
    const p = projects.find((x) => projectTargetId(x.id) === target);
    return p ? p.slug : null;
  }

  /** Histórico com a situação de cada cópia (existe na VPS? última conferência). */
  private decorate(records: BackupRecord[], projects: Project[]): BackupRecord[] {
    return records.map((r) => {
      if (r.operation !== "backup") return r;
      // Registro de antes da opção (sem o campo): completo.
      const scoped = BackupService.withScope(r);
      if (!r.fileName) return scoped;
      const folder = this.folderOf(r.target, projects);
      if (!folder) return scoped;
      const entry = this.config.checks[BackupService.checkKey(folder, r.fileName)];
      return {
        ...scoped,
        localExists: r.local && existsSync(path.join(this.backupsDir, folder, r.fileName)),
        localCheck: entry?.local?.check ?? null,
        remoteCheck: entry?.remote?.check ?? null,
        ...(r.target.startsWith("project:") ? { restoreCheck: entry?.restoreCheck ?? null } : {}),
      };
    });
  }

  /**
   * "Conferir": um backup (fileName) ou todos de um item (sem fileName), ou
   * todos de tudo (id = "all"). Entra na fila, um por vez, com uma etapa por
   * cópia. A senha da época, quando informada, só vive na memória do pedido.
   */
  async verify(id: string, req: BackupVerifyRequest, actor: string): Promise<BackupRecord> {
    await this.ensureLoaded();
    if (req.fileName !== undefined && !isValidBackupFileName(req.fileName)) throw httpError(400, "invalid_file", "Nome de backup inválido.");
    const all = id === BACKUP_ALL_TARGETS;
    if (all && req.fileName) throw httpError(400, "invalid_file", "Para um backup só, confira pelo item dele.");
    const where = req.where ?? "both";
    if (where === "remote" && !this.config.destination) throw httpError(409, "no_destination", "Conecte o armazenamento externo primeiro.");
    const targets = all
      ? [
          { id: "panel", name: "Painel", folder: "_painel" },
          ...((await this.mailAvailable()) ? [{ id: "email", name: "E-mail", folder: "_email" }] : []),
          ...(await this.opts.projects.list()).map((p) => ({ id: projectTargetId(p.id), name: p.name, folder: p.slug })),
        ]
      : [await this.resolveTarget(id)].map((t) => ({ id, name: t.name, folder: t.folder }));
    const name = all ? "Todos os backups" : targets[0]!.name;
    const record = this.newRecord(all ? BACKUP_ALL_TARGETS : id, name, "verify", "manual");
    record.fileName = req.fileName ?? null;
    record.verify = { items: [], summary: { ok: 0, failed: 0, missing: 0, needsPassword: 0 } };
    const queued = this.enqueue(record, (r) => this.runVerify(r, targets, where, req.fileName ?? null, req.password ?? null, actor));
    if (queued === record) {
      const what = req.fileName ? `do backup ${req.fileName}` : all ? "de todos os backups" : "de todos os backups do item";
      this.audit("backups.verify", `Conferência ${what} de ${name} pedida (${where === "both" ? "VPS e externa" : where === "local" ? "cópia da VPS" : "cópia externa"}).`, actor, name);
    }
    return queued;
  }

  private async runVerify(
    r: BackupRecord,
    targets: Array<{ id: string; name: string; folder: string }>,
    where: BackupCopyWhere | "both",
    fileName: string | null,
    password: string | null,
    actor: string,
  ): Promise<void> {
    const storage = where === "local" ? null : this.storage();
    const plan: Array<BackupVerifyItem & { folder: string; listedSize: number | null }> = [];
    for (const t of targets) {
      const local = where === "remote" ? [] : await this.localFiles(t.folder);
      let remote: StoredObject[] = [];
      let listError: string | null = null;
      if (storage) {
        try {
          remote = await storage.list(`${BACKUP_ROOT_FOLDER}/${t.folder}/`);
        } catch (err) {
          listError = reasonOf(err);
          r.warnings.push(`${t.name}: não foi possível listar o armazenamento externo (${listError}).`);
        }
      }
      const prefix = `${BACKUP_ROOT_FOLDER}/${t.folder}/`;
      const remoteSizes = new Map(remote.map((o) => [o.key.slice(prefix.length), o.size]));
      const names = fileName
        ? [fileName]
        : [...new Set([...local, ...[...remoteSizes.keys()].filter(isValidBackupFileName)])].sort().reverse();
      for (const n of names) {
        const base = { target: t.id, targetName: t.name, fileName: n, folder: t.folder, status: "pending" as const, reason: null };
        if (where !== "remote" && (local.includes(n) || fileName)) plan.push({ ...base, where: "local", listedSize: null });
        if (storage && (remoteSizes.has(n) || fileName)) {
          plan.push({ ...base, where: "remote", listedSize: remoteSizes.get(n) ?? null });
        }
      }
    }
    const summary = r.verify!.summary;
    r.verify!.items = plan.map(({ folder: _f, listedSize: _s, ...item }) => item);
    r.steps = plan.map((i) => ({ label: `${i.targetName} · ${i.fileName} · ${i.where === "local" ? "cópia da VPS" : "cópia externa"}`, status: "pending" }));
    if (plan.length === 0) r.warnings.push(fileName ? "Este backup não existe mais na VPS nem no armazenamento externo." : "Nenhum backup para conferir.");
    for (let i = 0; i < plan.length; i++) {
      const item = plan[i]!;
      const view = r.verify!.items[i]!;
      const step = r.steps[i]!;
      step.status = "running";
      view.status = "running";
      const result =
        item.where === "local"
          ? await this.checkLocal(item.folder, item.fileName)
          : await this.checkRemote(storage!, item.folder, item.fileName, item.listedSize, password);
      this.copyInfo(item.folder, item.fileName, item.where, { check: result });
      view.status = result.status;
      view.reason = result.reason;
      step.status = result.status === "failed" ? "failed" : "done";
      if (result.status === "ok") summary.ok++;
      else if (result.status === "failed") summary.failed++;
      else if (result.status === "missing") summary.missing++;
      else summary.needsPassword++;
      await this.persistQuiet({ config: true });
    }
    const parts = [
      `${summary.ok} íntegra(s)`,
      summary.failed ? `${summary.failed} com problema` : null,
      summary.missing ? `${summary.missing} não existe(m) mais` : null,
      summary.needsPassword ? `${summary.needsPassword} pede(m) a senha da época` : null,
    ].filter(Boolean);
    this.audit("backups.verify_result", `Conferência de ${r.targetName}: ${parts.join(", ")}.`, actor, r.targetName);
    if (summary.needsPassword) r.warnings.push("Alguma cópia não abre com a senha guardada. Confira de novo informando a senha da época do backup.");
    if (summary.failed > 0) {
      r.status = "failed";
      r.error = `${summary.failed} cópia(s) com problema.`;
      const failed = r.verify!.items.filter((x) => x.status === "failed");
      this.opts.notify?.({
        kind: "backup_failed",
        key: `backup-verify-failed:${r.target}`,
        title: failed.length === 1 ? `Conferência do backup de ${failed[0]!.targetName} falhou` : `Conferência dos backups: ${failed.length} cópias com problema`,
        body: failed
          .slice(0, 3)
          .map((x) => `${x.targetName} ${x.fileName} (${x.where === "local" ? "VPS" : "externa"}): ${(x.reason ?? "").slice(0, 120)}`),
        path: r.target.startsWith("project:") ? `/projects/${r.target.slice(8)}/backups` : "/settings/backups",
      });
    }
  }

  private result(status: BackupCheckStatus, reason: string | null): BackupCheckResult {
    return { status, at: new Date(this.now()).toISOString(), reason };
  }

  /** Cópia da VPS: existe, tamanho e hash do backup, `7z t`. */
  private async checkLocal(folder: string, fileName: string): Promise<BackupCheckResult> {
    const file = path.join(this.backupsDir, folder, fileName);
    if (!existsSync(file)) return this.result("missing", "A cópia da VPS não existe mais (a retenção apagou as mais antigas).");
    const info = this.config.checks[BackupService.checkKey(folder, fileName)]?.local;
    try {
      const size = (await stat(file)).size;
      if (info?.size !== undefined && size !== info.size) {
        return this.result("failed", `O tamanho mudou desde o backup (${formatBytes(size)}; era ${formatBytes(info.size)}).`);
      }
      if (info?.sha256 && (await sha256File(file)) !== info.sha256) {
        return this.result("failed", "O conteúdo mudou desde o backup (hash diferente).");
      }
      await this.opts.archiver.test(file, null);
      return this.result("ok", null);
    } catch (err) {
      if (err instanceof ArchiveError && err.code === "wrong_password") {
        return this.result("failed", "A cópia da VPS pede senha, mas o painel grava essa cópia sem senha: ela pode ter sido trocada.");
      }
      return this.result("failed", `O 7-Zip não conseguiu abrir: ${reasonOf(err)}`);
    }
  }

  /** Cópia externa: baixa, compara tamanho e hash do envio e abre com a senha. */
  private async checkRemote(
    storage: BackupStorage,
    folder: string,
    fileName: string,
    listedSize: number | null,
    given: string | null,
  ): Promise<BackupCheckResult> {
    const info = this.config.checks[BackupService.checkKey(folder, fileName)]?.remote;
    const dir = await this.tempDir("conferir");
    try {
      await this.ensureSpace(listedSize ?? info?.size ?? 0, 1.1);
      const file = path.join(dir, fileName);
      try {
        await storage.download(`${BACKUP_ROOT_FOLDER}/${folder}/${fileName}`, file);
      } catch (err) {
        if (err instanceof StorageError && err.code === "not_found") {
          return this.result("missing", "A cópia externa não existe mais (a retenção apagou as mais antigas).");
        }
        return this.result("failed", `Não foi possível baixar do armazenamento: ${reasonOf(err)}`);
      }
      const size = (await stat(file)).size;
      const expected = info?.size ?? listedSize;
      if (expected !== undefined && expected !== null && size !== expected) {
        return this.result("failed", `O arquivo baixado tem ${formatBytes(size)}, e o enviado tinha ${formatBytes(expected)}.`);
      }
      if (info?.sha256 && (await sha256File(file)) !== info.sha256) {
        return this.result("failed", "O arquivo baixado não bate com o enviado (hash diferente).");
      }
      let opensWithout = false;
      try {
        await this.opts.archiver.test(file, null);
        opensWithout = true;
      } catch (err) {
        if (!(err instanceof ArchiveError && err.code === "wrong_password")) return this.result("failed", `O 7-Zip não conseguiu abrir: ${reasonOf(err)}`);
      }
      if (opensWithout) {
        return info?.encrypted
          ? this.result("failed", "Esta cópia saiu cifrada e agora abre sem senha: ela pode ter sido trocada por alguém com acesso ao armazenamento.")
          : this.result("ok", null);
      }
      for (const pw of [given, this.password()].filter((p): p is string => Boolean(p))) {
        try {
          await this.opts.archiver.test(file, pw);
          return this.result("ok", null);
        } catch (err) {
          if (!(err instanceof ArchiveError && err.code === "wrong_password")) return this.result("failed", `O 7-Zip não conseguiu abrir: ${reasonOf(err)}`);
        }
      }
      return this.result(
        "needs_password",
        given
          ? "A senha digitada também não abre esta cópia. Use a senha da época do backup."
          : "Não abre com a senha guardada. Se o backup é de antes de uma troca de senha, informe a senha da época.",
      );
    } catch (err) {
      return this.result("failed", reasonOf(err));
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  }

  // -------------------------------------------------------------------------
  // Restaurar
  // -------------------------------------------------------------------------

  async points(id: string): Promise<BackupPoint[]> {
    await this.ensureLoaded();
    const { folder } = await this.resolveTarget(id);
    return this.pointsFor(folder);
  }

  /** Um ponto de restauração: a data e o escopo saem do nome (`-banco` = só o banco; sem o sufixo = completo). */
  private static point(name: string, sizeBytes: number | null, local: boolean): BackupPoint {
    return { fileName: name, at: parseBackupFileStamp(name)!.toISOString(), sizeBytes, local, remote: !local, scope: backupScopeFromFileName(name) ?? "full" };
  }

  /** Pontos do mais novo ao mais antigo (data registrada; sem ela, a do nome; no empate, o número de colisão). */
  private sortPoints(folder: string, points: BackupPoint[]): BackupPoint[] {
    const when = (n: string): number | null => {
      const entry = this.config.checks[BackupService.checkKey(folder, n)];
      const recorded = entry?.local?.createdAt ?? entry?.remote?.createdAt;
      const at = recorded ? Date.parse(recorded) : NaN;
      return Number.isNaN(at) ? null : at;
    };
    // Bancos que ficaram de fora por escolha, quando o painel sabe (o backup foi feito ou guardado por ele).
    for (const p of points) {
      const entry = this.config.checks[BackupService.checkKey(folder, p.fileName)];
      const excluded = entry?.local?.excludedDatabases ?? entry?.remote?.excludedDatabases;
      if (excluded && excluded.length > 0) p.excludedDatabases = excluded.map((x) => ({ service: x.service, names: [...x.names] }));
    }
    const byName = new Map(points.map((p) => [p.fileName, p]));
    return orderBackupFiles([...byName.keys()], when)
      .reverse()
      .map((n) => byName.get(n)!);
  }

  private async pointsFor(folder: string): Promise<BackupPoint[]> {
    const map = new Map<string, BackupPoint>();
    for (const name of await this.localFiles(folder)) {
      const s = await stat(path.join(this.backupsDir, folder, name));
      map.set(name, BackupService.point(name, s.size, true));
    }
    const storage = this.storage();
    if (storage) {
      const prefix = `${BACKUP_ROOT_FOLDER}/${folder}/`;
      let objects;
      try {
        objects = await storage.list(prefix);
      } catch (err) {
        throw httpError(502, "destination_error", reasonOf(err));
      }
      for (const o of objects) {
        const name = o.key.slice(prefix.length);
        if (!isValidBackupFileName(name)) continue;
        const cur = map.get(name);
        if (cur) cur.remote = true;
        else map.set(name, BackupService.point(name, o.size, false));
      }
    }
    return this.sortPoints(folder, [...map.values()]);
  }

  /** "Restaurar de outro servidor": o que existe no armazenamento conectado. */
  async catalog(): Promise<BackupCatalog> {
    await this.ensureLoaded();
    const storage = this.storage();
    if (!storage) throw httpError(409, "no_destination", "Conecte o mesmo armazenamento do servidor antigo primeiro.");
    let folders: string[];
    try {
      folders = await storage.listFolders(`${BACKUP_ROOT_FOLDER}/`);
    } catch (err) {
      throw httpError(502, "destination_error", reasonOf(err));
    }
    const projects = await this.opts.projects.list();
    const catalog: BackupCatalog = { panel: [], email: [], projects: [] };
    for (const folder of folders) {
      if (folder === "_verificacao") continue;
      const points = (await this.pointsFor(folder)).filter((p) => p.remote);
      if (folder === "_painel") catalog.panel = points;
      else if (folder === "_email") catalog.email = points;
      else {
        const p = projects.find((x) => x.slug === folder) ?? null;
        catalog.projects.push({ folder, projectId: p?.id ?? null, projectName: p?.name ?? null, points });
      }
    }
    return catalog;
  }

  /** Texto que a pessoa digita para confirmar a restauração. */
  static confirmText(kind: BackupTargetKind, name: string): string {
    return kind === "panel" ? "painel" : kind === "email" ? "e-mail" : name;
  }

  async restore(id: string, req: BackupRestoreRequest & { password?: string }, actor: string): Promise<BackupRecord> {
    await this.ensureLoaded();
    const t = await this.resolveTarget(id);
    if (!isValidBackupFileName(req.fileName)) throw httpError(400, "invalid_file", "Nome de backup inválido.");
    const expected = BackupService.confirmText(t.kind, t.name);
    if (req.confirm.trim().toLowerCase() !== expected.toLowerCase()) {
      throw httpError(400, "confirm_mismatch", `Para confirmar, digite exatamente: ${expected}`);
    }
    if (req.source === "local" && !existsSync(path.join(this.backupsDir, t.folder, req.fileName))) {
      throw httpError(404, "not_found", "Esse backup não está mais na VPS.");
    }
    if (req.source === "remote" && !this.config.destination) {
      throw httpError(409, "no_destination", "Conecte o armazenamento externo primeiro.");
    }
    const record = this.newRecord(id, t.name, "restore", "manual");
    record.fileName = req.fileName;
    this.audit("backups.restore", `Restauração de ${t.name} pedida (backup ${req.fileName}, ${req.source === "local" ? "cópia da VPS" : "cópia externa"}).`, actor, t.name);
    return this.enqueue(record, (r) => this.runRestore(r, t.kind, t.folder, t.project, req, actor));
  }

  private async runRestore(
    r: BackupRecord,
    kind: BackupTargetKind,
    folder: string,
    project: Project | null,
    req: BackupRestoreRequest & { password?: string },
    actor: string,
  ): Promise<void> {
    const staging = await this.tempDir(`restaurar-${kind}`);
    let keepStaging = false;
    try {
      const { content, manifest } = await this.openBackup(r, staging, folder, kind, req.fileName, req.source, req.password ?? null);
      await checkManifestFiles(manifest, content);
      if (kind === "project") {
        // Os dumps .zst inteiros conferidos ANTES de parar o app: um estragado é recusado sem mexer em nada.
        await this.testDumps(r, manifest, content);
        // Manutenção (o monitoramento não alerta container parado) envolve a espera da reserva e a restauração toda.
        const endMaintenance = this.opts.projects.maintenance?.(project!.slug);
        // Nenhum deploy do projeto começa durante a restauração (e um deploy em andamento é esperado).
        const hold: HoldRef = {};
        try {
          await this.holdProjectDuring(r, project!, hold, "Restauração de backup em andamento");
          await this.restoreProject(r, project!, manifest, content, req.redeploy === true, hold);
        } finally {
          hold.release?.();
          endMaintenance?.();
        }
      } else if (kind === "email") await this.restoreEmail(r, manifest, content);
      else {
        await this.stagePanel(r, content, req.fileName, actor);
        keepStaging = true;
      }
    } finally {
      if (!keepStaging) await rm(staging, { recursive: true, force: true });
    }
  }

  /**
   * Confere cada dump comprimido do backup por inteiro (zstd -t, sem gravar nada) antes de a restauração parar o app
   * ou tocar no banco. No MySQL/MariaDB e no MongoDB a restauração apaga antes de escrever: um .zst cortado só seria
   * notado no meio e dependeria da volta pela cópia de segurança. Backup antigo (dumps puros): nada a conferir.
   */
  private async testDumps(r: BackupRecord, manifest: Manifest, content: string): Promise<void> {
    const files = compressedFiles(manifest);
    if (files.length === 0) return;
    this.step(r, "Conferir os dumps dos bancos (antes de parar o projeto)");
    for (const f of files) {
      try {
        await testDump(path.join(content, f), { timeoutMs: DUMP_TEST_TIMEOUT_MS });
      } catch (err) {
        throw new BackupFailure(
          `O dump ${f} deste backup está estragado ou incompleto (${reasonOf(err)}). A restauração não começou: nada foi parado nem alterado. Tente outra data, ou a outra cópia (da VPS ou externa).`,
        );
      }
    }
  }

  /**
   * Baixa (se for externa), abre (com a senha do pedido ou a guardada) e lê o manifesto de um backup.
   * Usado pela restauração e pelo teste de restauração. `only`: extrai só estes caminhos do arquivo.
   */
  private async openBackup(
    r: BackupRecord,
    staging: string,
    folder: string,
    kind: BackupTargetKind,
    fileName: string,
    source: "local" | "remote",
    given: string | null,
    only?: string[],
    extra: { signal?: AbortSignal; beforeExtract?: (archive: string, password: string | null) => Promise<void> } = {},
  ): Promise<{ content: string; manifest: Manifest; archive: string; password: string | null }> {
    this.step(r, source === "local" ? "Abrir a cópia da VPS" : "Baixar do armazenamento externo");
    let archive = path.join(this.backupsDir, folder, fileName);
    if (source === "remote") {
      const storage = this.storage();
      if (!storage) throw new BackupFailure("Conecte o armazenamento externo primeiro.");
      archive = path.join(staging, fileName);
      try {
        await (extra.signal ? storage.download(`${BACKUP_ROOT_FOLDER}/${folder}/${fileName}`, archive, { signal: extra.signal }) : storage.download(`${BACKUP_ROOT_FOLDER}/${folder}/${fileName}`, archive));
      } catch (err) {
        throw new BackupFailure(reasonOf(err));
      }
    }
    this.step(r, "Conferir e abrir o arquivo");
    const password = await this.findPassword(archive, given, source === "remote", extra.signal);
    const content = path.join(staging, "conteudo");
    if (extra.beforeExtract) await extra.beforeExtract(archive, password);
    if (extra.signal) await this.opts.archiver.extract(archive, content, password, only, extra.signal);
    else await (only ? this.opts.archiver.extract(archive, content, password, only) : this.opts.archiver.extract(archive, content, password));
    let manifest: Manifest | null = null;
    try {
      manifest = JSON.parse(await readFile(path.join(content, "manifesto.json"), "utf8")) as Manifest;
    } catch {
      manifest = null;
    }
    if (!manifest || manifest.kind !== kind) {
      throw new BackupFailure("Este arquivo não é um backup deste item (manifesto ausente ou de outro tipo).");
    }
    return { content, manifest, archive, password };
  }

  /** null = sem senha; senão a do pedido ou a guardada. Erro claro quando nenhuma abre. */
  private async findPassword(archive: string, given: string | null, remote: boolean, signal?: AbortSignal): Promise<string | null> {
    let opensWithout = false;
    try {
      await (signal ? this.opts.archiver.test(archive, null, signal) : this.opts.archiver.test(archive, null));
      opensWithout = true;
    } catch (err) {
      if (!(err instanceof ArchiveError && err.code === "wrong_password")) throw err;
    }
    if (opensWithout) {
      // Com a criptografia ligada, a cópia externa sempre sai cifrada. Uma que
      // abre sem senha pode ter sido trocada por quem tem acesso ao bucket.
      if (remote && this.config.encryption.enabled) {
        throw new BackupFailure(
          "Esta cópia externa está sem senha, mas a criptografia está ligada. Por segurança, o painel não restaura: ela pode ter sido trocada por alguém com acesso ao armazenamento. Se ela é de antes de você ligar a criptografia, use a cópia da VPS ou desligue a criptografia só para restaurar.",
        );
      }
      return null;
    }
    const candidates = [given, this.password()].filter((p): p is string => Boolean(p));
    for (const pw of candidates) {
      try {
        await (signal ? this.opts.archiver.test(archive, pw, signal) : this.opts.archiver.test(archive, pw));
        return pw;
      } catch (err) {
        if (!(err instanceof ArchiveError && err.code === "wrong_password")) throw err;
      }
    }
    throw new NoPassword(
      given
        ? "A senha digitada não abre este backup. Se ele é de antes de uma troca de senha, use a senha daquela época."
        : "Este backup está cifrado com uma senha que o painel não tem. Digite a senha usada na época e tente de novo.",
    );
  }

  /**
   * Restaura o(s) dump(s) de UM banco do manifesto no container do banco. PARA no primeiro erro e lança:
   *  - PostgreSQL: cada banco numa transação só (`--single-transaction`, `ON_ERROR_STOP=1`): um erro desfaz aquele
   *    banco por inteiro, nada fica pela metade;
   *  - MySQL/MariaDB: o cliente para no primeiro erro, mas o dump já apagou o banco antes: quem chama
   *    (restoreProject) volta à cópia de segurança;
   *  - MongoDB: `mongorestore --drop` apaga coleção por coleção; "N documento(s) falharam" conta como erro.
   * É o caminho de restauração de banco da restauração do projeto. O teste de restauração NÃO passa por aqui:
   * ele valida num banco descartável (backup-restore-validate.ts).
   */
  private async restoreDatabaseDump(container: string, item: ManifestItem, content: string, pending?: PendingSwap[], warn?: (message: string) => void): Promise<void> {
    const docker = this.opts.docker;
    // dumps puros (backup antigo) vão como estão; comprimidos, abertos pelo zstd no caminho até o cliente do banco
    const compression = dumpCompressionOf(item.compression);
    const dump = <T>(file: string, use: (input: string | Readable) => Promise<T>) => withDump(path.join(content, file), compression, use);
    await this.waitReady(container, item.engine!);
    if (item.engine === "postgres") {
      if (item.globalsFile) await dump(item.globalsFile, (input) => docker.execFromFile(container, PG_GLOBALS_RESTORE, [], input)).catch(() => undefined);
      for (const db of item.databases ?? []) {
        // Restaura num banco NOVO e só então troca pelo atual (o antigo fica até o fim para poder voltar).
        const tmp = `tws_new_${randomBytes(6).toString("hex")}`;
        const old = `tws_old_${randomBytes(6).toString("hex")}`;
        await this.ensureDatabaseSpace(container, db.name, await dumpRawSize(path.join(content, db.file), compression, db.rawBytes));
        const made = await dump(db.file, (input) => docker.execFromFile(container, PG_RESTORE_TEMP, [db.name, tmp], input));
        // propriedades do banco (ALTER DATABASE SET, privilégios...) que não deu para copiar: o dado já está lá, só avisa
        const lost = (made.stderr ?? "").split("\n").filter((l) => l.startsWith("TWS_PROP: ")).map((l) => l.slice(10).trim());
        if (lost.length > 0) warn?.(`${item.service}/${db.name}: não foi possível copiar ${lost.length} propriedade(s) do banco para o restaurado (${lost.slice(0, 2).join("; ").slice(0, 200)}). Os dados foram restaurados; confira configurações e permissões do banco.`);
        let how: string;
        try {
          how = await docker.execCapture(container, PG_SWAP, [db.name, old, tmp]);
        } catch (err) {
          // A troca pode ter parado no meio (o atual já com outro nome): olha o catálogo, conserta e só então diz o que houve.
          let fix: string;
          try {
            fix = (await docker.execCapture(container, PG_SWAP_FIX, [db.name, old, tmp])).trim();
          } catch (fixErr) {
            await docker.execCapture(container, PG_DROP, [tmp]).catch(ignore);
            throw new BackupFailure(
              `${reasonOf(err)} ATENÇÃO: a troca do banco "${db.name}" parou no meio e o painel não conseguiu conferir (${reasonOf(fixErr).slice(0, 120)}). O banco atual pode estar com o nome ${old}: renomeie-o de volta (ALTER DATABASE ${old} RENAME TO ${db.name}).`,
            );
          }
          if (fix !== "swapped") throw err;
          how = "swapped";
        }
        pending?.push({ container, service: item.service!, name: db.name, old: how.includes("created") ? null : old, tmp });
      }
      return;
    }
    const { stderr } = await dump(item.file!, (input) => docker.execFromFile(container, restoreScript(item.engine!), [], input));
    const failed = mongoRestoreFailure(stderr);
    if (item.engine === "mongo" && failed) throw new BackupFailure(failed);
  }

  /**
   * Durante a troca o temporário convive com o atual: o volume precisa de ~1x o tamanho do banco livre (com folga para o WAL). Confere o
   * espaço livre na pasta de dados do Postgres, dentro do container; se não der para medir, segue. `dump`: o tamanho
   * do dump SEM compressão (estimado, num dump .zst).
   */
  private async ensureDatabaseSpace(container: string, name: string, dump: number): Promise<void> {
    const out = await this.opts.docker.execCapture(container, PG_SPACE, [name]).catch(() => "");
    const [free, size] = out.trim().split(/\s+/).map(Number);
    if (!Number.isFinite(free) || !Number.isFinite(size) || !free) return;
    const need = Math.ceil(1.2 * Math.max(size ?? 0, dump)) + 256 * 1024 * 1024;
    if (free < need) {
      throw new BackupFailure(
        `Não há espaço no volume do banco para restaurar "${name}": a troca precisa de cerca de ${formatBytes(need)} livres e há ${formatBytes(free)}. Libere espaço no servidor e tente de novo; o banco atual não foi alterado.`,
      );
    }
  }

  /**
   * Bancos que o painel criou numa restauração e esqueceu (queda no meio): os tws_new_* são apagados; os tws_old_* podem
   * ser o único estado de antes, então só avisam (com o nome, para a pessoa apagar quando quiser).
   */
  private async sweepLeftoverDatabases(container: string, label: string, warn: (message: string) => void): Promise<void> {
    const out = await this.opts.docker.execCapture(container, PG_SWEEP_LIST, []).catch(() => "");
    for (const line of out.split("\n")) {
      const m = /^(new|old) (tws_(?:new|old)_[0-9a-f]{12})$/.exec(line.trim());
      if (!m) continue;
      if (m[1] === "new") {
        await this.opts.docker.execCapture(container, PG_DROP, [m[2]!]).then(
          () => this.log(`Backups: apaguei o banco temporário ${m[2]} que ficou de uma restauração interrompida (${label}).`),
          (err: unknown) => warn(`${label}: sobrou o banco temporário ${m[2]} de uma restauração interrompida e o painel não conseguiu apagá-lo (${reasonOf(err).slice(0, 120)}).`),
        );
      } else {
        warn(`${label}: sobrou o banco ${m[2]} de uma restauração interrompida. Pode ser o estado de ANTES dela: confira e apague-o à mão (DROP DATABASE) quando não precisar mais.`);
      }
    }
  }

  /** Na partida do painel: varre os Postgres dos projetos atrás de bancos temporários esquecidos. */
  private async sweepAllLeftovers(): Promise<void> {
    const docker = this.opts.docker;
    for (const project of await this.opts.projects.list()) {
      const containers = await docker.projectContainers(project.slug).catch(() => []);
      const inspects = await docker.inspect(containers.map((c) => c.id)).catch(() => []);
      for (const i of inspects) {
        const service = serviceOf(i);
        const known = this.config.detections[project.id]?.databases.some((d) => d.service === service && d.engine === "postgres");
        if (engineFromImage(i.Config.Image) !== "postgres" && !known) continue;
        const running = containers.find((c) => c.service === serviceOf(i) && c.running);
        if (running) await this.sweepLeftoverDatabases(running.id, project.name, (m) => this.log(`Backups: ${m}`));
      }
    }
  }

  /**
   * Desfaz as trocas do Postgres feitas até aqui (todas, de todos os serviços, em ordem inversa) enquanto os bancos
   * antigos ainda existem. Os que não voltaram saem de `pending` sem apagar o antigo (é o estado de antes).
   */
  private async revertSwaps(r: BackupRecord, pending: PendingSwap[]): Promise<{ mine: PendingSwap[]; stuck: PendingSwap[] }> {
    const mine = [...pending].reverse();
    const stuck: PendingSwap[] = [];
    for (const p of mine) {
      this.step(r, `Voltar o banco ${p.name} (${p.service}) ao estado de antes da restauração`);
      try {
        if (p.old) await this.opts.docker.execCapture(p.container, PG_REVERT, [p.name, p.old, p.tmp]);
        else await this.opts.docker.execCapture(p.container, PG_DROP, [p.name]);
      } catch {
        stuck.push(p);
      }
      pending.splice(pending.indexOf(p), 1);
    }
    return { mine, stuck };
  }

  /** Apaga os bancos antigos que a troca deixou (a restauração terminou, ou falhou depois de a troca valer). */
  private async dropOldDatabases(pending: PendingSwap[]): Promise<void> {
    for (const p of pending.splice(0)) {
      if (p.old) await this.opts.docker.execCapture(p.container, PG_DROP, [p.old]).catch((err: unknown) => this.log(`Backups: não foi possível apagar o banco antigo ${p.old} (${reasonOf(err)}).`));
    }
  }

  private async waitReady(container: string, engine: BackupDatabaseEngine): Promise<void> {
    const probe: Record<string, string> = {
      postgres: 'pg_isready -q -U "${POSTGRES_USER:-postgres}"',
      mysql: "mysqladmin ping --silent 2>/dev/null || mariadb-admin ping --silent",
      mariadb: "mariadb-admin ping --silent 2>/dev/null || mysqladmin ping --silent",
      mongo: "mongosh --quiet --eval 1 >/dev/null 2>&1 || mongo --quiet --eval 1 >/dev/null 2>&1 || true",
    };
    const script = probe[engine];
    if (!script) return;
    for (let i = 0; i < 30; i++) {
      try {
        await this.opts.docker.execCapture(container, script, []);
        return;
      } catch {
        await new Promise((res) => setTimeout(res, this.readyDelayMs));
      }
    }
  }

  private async restoreProject(r: BackupRecord, project: Project, manifest: Manifest, content: string, redeploy: boolean, hold: HoldRef = {}): Promise<void> {
    const docker = this.opts.docker;
    // Backup só do banco (pelo manifesto OU pelo nome `-banco`): restaura SÓ os bancos. Volumes, pastas e código
    // nunca são tocados, mesmo que o manifesto (que está dentro do arquivo e pode ter sido trocado) cite algum.
    if (backupScopeOf(manifest) === "database" || backupScopeFromFileName(r.fileName ?? "") === "database") {
      const other = manifest.items.filter((i) => i.type !== "database");
      if (other.length > 0) {
        r.warnings.push(
          `Backup só do banco de dados: ${other.length} item(ns) que não são banco (${other.map((i) => i.file ?? i.type).join(", ").slice(0, 200)}) foram ignorados. Volumes, pastas e código não foram tocados.`,
        );
      }
      manifest = { ...manifest, items: manifest.items.filter((i) => i.type === "database") };
      this.step(r, "Backup só do banco: restaurar só os bancos de dados (volumes, pastas e código ficam como estão)");
    }
    // Bancos que ficaram de fora deste backup por escolha: a restauração só mexe no que o backup tem.
    const leftOut = (Array.isArray(manifest.excludedDatabases) ? manifest.excludedDatabases : []).filter(
      (x) => x && typeof x.service === "string" && Array.isArray(x.names) && x.names.length > 0,
    );
    if (leftOut.length > 0) {
      const list = leftOut.map((x) => x.names.map((n) => `${x.service}/${n}`).join(", ")).join(", ").slice(0, 300);
      this.step(r, `Este backup não tem ${list} (ficaram de fora por escolha quando ele foi feito): esses bancos não são tocados`);
      r.excludedDatabases = leftOut.map((x) => ({ service: x.service, names: x.names.filter((n) => typeof n === "string") }));
    }
    let containers = await docker.projectContainers(project.slug);
    let sourceFirst = false;
    if (containers.length === 0) {
      if (!redeploy) {
        throw new BackupFailure('O projeto não tem containers nesta VPS. Marque "Publicar do GitHub antes de restaurar" ou faça o deploy primeiro.');
      }
      // Projeto que não vem do GitHub: o código tem de estar no lugar ANTES de
      // publicar, porque a publicação lê dele (upload copia da pasta de
      // origem; existing usa a própria pasta). Sem isso, a pasta da VPS antiga
      // não existe aqui e a publicação falha.
      const sourceItem = manifest.items.find((i) => i.type === "source");
      if (sourceItem && project.ingestMode !== "git") {
        this.step(r, "Pôr o código de volta");
        await this.restoreSourceBeforeDeploy(r, project, path.join(content, sourceItem.file!));
        sourceFirst = true;
      }
      this.step(r, project.ingestMode === "git" ? "Publicar o projeto do GitHub" : "Publicar o projeto");
      // A publicação é um deploy: a reserva é solta durante ela e retomada logo depois.
      hold.release?.();
      hold.release = undefined;
      await this.opts.projects.redeploy(project.id);
      await this.holdProjectDuring(r, project, hold, "Restauração de backup em andamento");
      containers = await docker.projectContainers(project.slug);
      if (containers.length === 0) throw new BackupFailure("O deploy terminou, mas o projeto não tem containers.");
    }
    const byService = new Map<string, ProjectContainer>();
    for (const c of containers) if (!byService.has(c.service)) byService.set(c.service, c);
    // Os destinos vêm do projeto de agora (detecção e pastas cadastradas),
    // nunca do manifesto: ele está dentro do arquivo e pode ter sido trocado. A lista de bancos (com o tamanho) só
    // serve para medir o espaço da cópia de segurança quando o backup não traz todos os bancos do servidor.
    const detection = await this.detect(project, restoresSubset(manifest));
    const key = (service: string, dest: string) => `${service}\0${dest}`;
    const inspects = await docker.inspect(containers.map((c) => c.id));
    const allowedMounts = new Set(detection.mounts.map((m) => key(m.service, m.destination)));
    const allowedExtras = new Set(this.target(projectTargetId(project.id)).extraFolders.map((x) => key(x.service, x.path)));
    // O /data só é sobrescrito num serviço que É Redis hoje. Redis sem imagem conhecida e parado não responde à sonda:
    // aí vale a detecção guardada do painel, se for da mesma imagem e a de agora não vir outro banco no serviço.
    const redisServices = new Set(
      [...detection.databases, ...(this.config.detections[project.id]?.databases ?? []).filter((saved) => {
        if (detection.databases.some((d) => d.service === saved.service)) return false;
        return inspects.some((i) => serviceOf(i) === saved.service && i.Config.Image === saved.image);
      })]
        .filter((d) => d.engine === "redis")
        .map((d) => d.service),
    );
    const wasRunning = new Set(containers.filter((c) => c.running).map((c) => c.id));
    const dbServices = new Set(manifest.items.filter((i) => i.type === "database" && i.engine !== "redis").map((i) => i.service!));
    const stopped = new Set<string>();
    const stop = async (c: ProjectContainer) => {
      if (stopped.has(c.id) || !wasRunning.has(c.id)) return;
      await docker.stop(c.id);
      stopped.add(c.id);
    };
    let safety: SafetyCopy | null = null;
    const pending: PendingSwap[] = [];
    try {
      this.step(r, "Parar o app durante a restauração");
      for (const c of containers) if (!dbServices.has(c.service)) await stop(c);
      // Cópia de segurança do banco ATUAL, já com o app parado (nada grava durante o dump) e antes de qualquer coisa
      // ser sobrescrita. Sem ela, a restauração não começa.
      for (const item of manifest.items) {
        const c = item.service && item.type === "database" && item.engine === "postgres" ? byService.get(item.service) : undefined;
        if (c) await this.sweepLeftoverDatabases(c.id, item.service!, (m) => r.warnings.push(m));
      }
      safety = await this.safetyCopyBeforeRestore(r, project, manifest, byService, wasRunning, detection.mounts, detection.databases);

      for (const item of manifest.items) {
        const c = item.service ? byService.get(item.service) : undefined;
        if (item.type === "source") {
          if (sourceFirst) continue;
          this.step(r, "Pôr o código de volta");
          await this.tar.extract(path.join(content, item.file!), path.dirname(this.opts.projects.srcDir(project)));
          continue;
        }
        if (!c) {
          r.warnings.push(`O serviço "${item.service}" não existe mais no projeto: "${item.file}" não foi restaurado.`);
          continue;
        }
        if (item.type === "database" && item.engine !== "redis") {
          this.step(r, `Restaurar o banco ${item.service} (${BACKUP_ENGINE_LABELS[item.engine!]})`);
          if (!c.running && !wasRunning.has(c.id)) await docker.start(c.id);
          try {
            await this.restoreDatabaseDump(c.id, item, content, pending, (m) => r.warnings.push(m));
          } catch (err) {
            throw await this.undoDatabaseRestore(r, c.id, item, safety, reasonOf(err), pending);
          }
          continue;
        }
        const redis = item.type === "database";
        const dest = redis ? "/data" : item.destination ?? "";
        if (redis && !redisServices.has(item.service!)) {
          r.warnings.push(`O serviço "${item.service}" não é um Redis neste projeto: "${item.file}" não foi restaurado e a pasta /data dele não foi tocada.`);
          continue;
        }
        const allowed = redis || (item.type === "extra" ? allowedExtras : allowedMounts).has(key(item.service!, dest));
        if (!allowed) {
          r.warnings.push(`"${dest}" (${item.service}) não é uma pasta deste projeto: não foi restaurada.`);
          continue;
        }
        this.step(r, `Restaurar ${dest} (${item.service})`);
        if (redis) r.warnings.push(`${item.service}: o Redis foi sobrescrito sem cópia de segurança do estado anterior (o painel só guarda cópia de segurança dos bancos PostgreSQL, MySQL/MariaDB e MongoDB).`);
        await stop(c);
        if (item.type === "extra") await docker.copyIn(c.id, path.posix.dirname(dest), path.join(content, item.file!));
        else await docker.restorePath(c.id, dest, path.join(content, item.file!), item.isFile === true);
      }
    } catch (err) {
      // Falha numa pasta ou volume depois de o banco já ter sido restaurado: o banco não volta sozinho; diz onde está a cópia.
      if (safety && !(err instanceof BackupFailure && err.message.includes(SAFETY_DIR))) {
        // Os bancos antigos ainda existem: desfaz as trocas para a restauração não terminar pela metade.
        let dbNote = "";
        if (pending.length > 0) {
          const { mine, stuck } = await this.revertSwaps(r, pending);
          const back = mine.filter((p) => !stuck.includes(p));
          dbNote =
            (back.length > 0 ? " O painel voltou os bancos ao estado de antes da restauração." : "") +
            (stuck.length > 0
              ? ` ATENÇÃO: não foi possível desfazer a troca de ${stuck.map((p) => `${p.service}/${p.name}`).join(", ")}: continua restaurado, e o estado de antes foi guardado em ${stuck.map((p) => p.old ?? "(nenhum)").join(", ")} no próprio servidor do banco.`
              : "");
        }
        throw new BackupFailure(`${reasonOf(err)}${dbNote} A cópia de segurança do banco de antes da restauração está na VPS, em ${path.relative(this.opts.dataDir, safety.dir)}.`);
      }
      throw err;
    } finally {
      await this.dropOldDatabases(pending);
      this.step(r, "Ligar o projeto de novo");
      const order = [...containers].sort((a, b) => Number(dbServices.has(b.service)) - Number(dbServices.has(a.service)));
      for (const c of order) {
        if (wasRunning.has(c.id) && stopped.has(c.id)) await docker.start(c.id).catch(() => r.warnings.push(`O container ${c.name} não ligou de novo.`));
      }
    }
    if (safety) {
      this.step(r, `A cópia de segurança do banco de antes fica na VPS por 7 dias (${path.relative(this.opts.dataDir, safety.dir)})`);
    }
  }

  /**
   * Cópia de segurança AUTOMÁTICA do banco atual, feita antes de a restauração sobrescrevê-lo (dump lógico, o mesmo
   * do backup). Fica na VPS (backups/.antes-da-restauracao/<projeto>/<data>, só do dono do painel) por 7 dias, fora
   * da retenção normal. Se ela não puder ser feita, a restauração NÃO começa. Devolve null quando o backup não traz
   * banco restaurável.
   */
  private async safetyCopyBeforeRestore(
    r: BackupRecord,
    project: Project,
    manifest: Manifest,
    byService: Map<string, ProjectContainer>,
    wasRunning: Set<string>,
    mounts: DetectedMount[],
    databases: DetectedDatabase[] = [],
  ): Promise<SafetyCopy | null> {
    const dbItems = manifest.items.filter((i) => i.type === "database" && i.engine !== "redis" && i.service && byService.has(i.service));
    if (dbItems.length === 0) return null;
    this.step(r, "Cópia de segurança do banco atual (antes de sobrescrever)");
    await this.pruneSafetyCopies();
    const services = new Set(dbItems.map((i) => i.service!));
    // Espaço: o volume de dados de cada servidor; quando a cópia leva só alguns bancos e o tamanho de cada um é
    // conhecido, só a soma deles (um banco enorme que o backup não tem não é copiado nem conta).
    const volumeOf = (service: string) => mounts.filter((m) => m.coveredByDump && m.service === service).reduce((sum, m) => sum + (m.sizeBytes ?? 0), 0);
    const estimate = [...services].reduce((sum, service) => {
      const only = restoredDatabaseNames(manifest, service);
      const list = databases.find((d) => d.service === service)?.databases;
      if (!only || !Array.isArray(list) || list.some((x) => x.sizeBytes === null)) return sum + volumeOf(service);
      return sum + list.filter((x) => only.has(x.name)).reduce((n, x) => n + (x.sizeBytes ?? 0), 0);
    }, 0);
    const stamp = new Date(this.now()).toISOString().replace(/[:.]/g, "-");
    const dir = path.join(this.backupsDir, SAFETY_DIR, project.slug, stamp);
    const items = new Map<string, ManifestItem | null>();
    const startedHere: string[] = [];
    try {
      await this.ensureSpace(estimate, 1);
      await mkdir(dir, { recursive: true, mode: 0o700 });
      const namer = uniqueNamer();
      for (const item of dbItems) {
        const service = item.service!;
        if (items.has(service)) continue;
        const c = byService.get(service)!;
        if (!c.running && !wasRunning.has(c.id)) {
          await this.opts.docker.start(c.id);
          startedHere.push(c.id);
        }
        await this.waitReady(c.id, item.engine!);
        const base = itemFileName(service, "").replace(/__raiz$/, "");
        try {
          // Só os bancos que este backup traz (os que vão ser sobrescritos): um banco que ficou de fora do backup
          // não é tocado na restauração, então não precisa de cópia. Backup antigo do MySQL (sem a lista) = todos.
          const only = restoredDatabaseNames(manifest, service);
          items.set(service, (await this.dumpDatabaseItem(r, c.id, { service, engine: item.engine! }, dir, base, namer, only ? { only } : {})).item);
        } catch (err) {
          // servidor sem nenhum banco de usuário (recém-criado): não há estado a guardar
          if (/nenhum banco para copiar/.test(reasonOf(err))) items.set(service, null);
          else throw err;
        }
      }
    } catch (err) {
      await rm(dir, { recursive: true, force: true }).catch(ignore);
      // o banco que estava parado e foi ligado só para a cópia volta a ficar parado
      for (const id of startedHere) await this.opts.docker.stop(id).catch(ignore);
      throw new BackupFailure(`A restauração NÃO começou: não foi possível fazer a cópia de segurança do banco atual (${reasonOf(err)}). Nada foi alterado.`);
    }
    return { dir, items };
  }

  /** Apaga as cópias de segurança de restauração com mais de 7 dias. */
  private async pruneSafetyCopies(): Promise<void> {
    const root = path.join(this.backupsDir, SAFETY_DIR);
    for (const slug of await readdir(root).catch(() => [] as string[])) {
      for (const stamp of await readdir(path.join(root, slug)).catch(() => [] as string[])) {
        const dir = path.join(root, slug, stamp);
        const info = await stat(dir).catch(ignore);
        if (info && this.now() - info.mtimeMs > SAFETY_KEEP_MS) await rm(dir, { recursive: true, force: true }).catch(ignore);
      }
    }
  }

  /**
   * A restauração de um banco falhou no meio: volta o banco ao estado da cópia de segurança e devolve o erro que a
   * restauração deve lançar (já dizendo se o banco voltou ou onde está a cópia).
   */
  private async undoDatabaseRestore(
    r: BackupRecord,
    container: string,
    item: ManifestItem,
    safety: SafetyCopy | null,
    why: string,
    pending: PendingSwap[],
  ): Promise<BackupFailure> {
    const service = item.service!;
    const head = `A restauração do banco "${service}" parou no primeiro erro: ${why.slice(0, 300)}.`;
    let pendingNote = "";
    if (item.engine === "postgres") {
      // PostgreSQL restaura num banco novo e troca no fim: o que falhou antes da troca não tocou no atual; o que já
      // foi trocado volta (o antigo ainda existe). Vale para TODOS os serviços já trocados: a restauração é uma só e
      // não pode terminar com um serviço restaurado e outro não. A cópia de segurança só entra se desfazer a troca
      // do próprio serviço também falhar.
      const { mine, stuck } = await this.revertSwaps(r, pending);
      const ownFailed = stuck.some((p) => p.service === service);
      // o banco antigo dos que não voltaram NÃO é apagado (sai de `pending`): é o estado de antes
      const others = stuck.filter((p) => p.service !== service);
      const keptNote =
        others.length > 0
          ? ` ATENÇÃO: não foi possível desfazer a troca de ${others.map((p) => `${p.service}/${p.name}`).join(", ")}: continua restaurado, e o estado de antes foi guardado em ${others.map((p) => p.old ?? "(nenhum)").join(", ")} no próprio servidor do banco.`
          : "";
      if (!ownFailed) {
        const back = mine.filter((p) => !stuck.includes(p));
        return new BackupFailure(
          (back.length > 0
            ? `${head} O painel voltou ${back.some((p) => p.service !== service) ? "os bancos" : "o banco"} ao estado de antes da restauração: nada foi perdido nele.`
            : others.length > 0
              ? `${head} O banco "${service}" não foi alterado.`
              : `${head} O banco atual não foi alterado: continua como estava antes da restauração.`) + keptNote,
        );
      }
      pendingNote = keptNote;
    }
    const copy = safety?.items.get(service);
    if (!safety || copy === undefined) return new BackupFailure(`${head} Não havia cópia de segurança do estado anterior; confira o banco antes de ligar o app.${pendingNote}`);
    if (copy === null) return new BackupFailure(`${head} O banco estava vazio antes da restauração, então não há o que desfazer; repita a restauração depois de resolver o erro.${pendingNote}`);
    this.step(r, `Voltar o banco ${service} ao estado de antes da restauração`);
    const replay: PendingSwap[] = [];
    try {
      await this.restoreDatabaseDump(container, copy, safety.dir, replay);
      await this.dropOldDatabases(replay);
    } catch (err) {
      await this.dropOldDatabases(replay);
      const rel = path.relative(this.opts.dataDir, safety.dir);
      return new BackupFailure(`${head} ATENÇÃO: também não foi possível voltar o banco ao estado de antes (${reasonOf(err).slice(0, 200)}). A cópia de segurança automática está na VPS, em ${rel}.${pendingNote}`);
    }
    return new BackupFailure(`${head} O painel voltou o banco ao estado de antes da restauração (cópia de segurança automática): nada foi perdido nele.${pendingNote}`);
  }

  /**
   * VPS nova, projeto de upload ou de pasta do servidor: devolve o código à
   * pasta de origem do projeto (a que o cadastro aponta) para a publicação
   * poder ler dele. Regras:
   *  - só grava DENTRO da pasta de projetos e nunca na área do painel (.paas);
   *  - o destino vem do cadastro do projeto, nunca do manifesto do backup;
   *  - pasta que já existe com arquivos é do usuário: fica como está;
   *  - o tar é aberto numa pasta privada e só então copiado (links não são
   *    seguidos), e o que foi criado pela metade é desfeito.
   */
  private async restoreSourceBeforeDeploy(r: BackupRecord, project: Project, tarFile: string): Promise<void> {
    const dest = path.resolve(project.source);
    const root = this.opts.projectsDir;
    /** Dentro da pasta de projetos e fora da área do painel, seguindo os links que já existem no caminho. */
    const check = async (candidate: string): Promise<void> => {
      if (!(await isInsideProjectsDir(root, candidate))) {
        throw new BackupFailure(
          `A pasta do código deste projeto (${dest}) fica fora da pasta de projetos desta VPS (${root}); o painel não grava fora dela. Ponha o código dentro da pasta de projetos e cadastre o caminho de novo.`,
        );
      }
      if (await isPanelArea(root, candidate)) {
        throw new BackupFailure(`A pasta do código deste projeto (${dest}) é a área do painel (a pasta de projetos ou ".paas"); o painel não restaura o código ali.`);
      }
    };
    await check(await realWithMissingTail(dest));
    const info = await lstat(dest).catch(() => null);
    if (info && !info.isDirectory()) throw new BackupFailure(`${dest} existe e não é uma pasta; o código não foi restaurado.`);
    if (info && (await readdir(dest)).length > 0) {
      r.warnings.push(`A pasta do código (${dest}) já existe nesta VPS e tem arquivos: ficou como está, nada foi sobrescrito.`);
      return;
    }
    const name = path.basename(this.opts.projects.srcDir(project));
    const tmp = await this.tempDir("codigo");
    try {
      await this.tar.extract(tarFile, tmp);
      const from = path.join(tmp, name);
      if (!(await lstat(from).catch(() => null))?.isDirectory()) {
        throw new BackupFailure(`O backup não traz a pasta do código ("${name}").`);
      }
      // Uma pasta por vez: o mkdir recursivo segue links e criaria pastas fora da pasta de projetos
      // se um link fosse plantado no caminho. Cada nível é conferido pelo caminho real antes do próximo.
      const levels: string[] = [];
      let existing = path.dirname(dest);
      for (; !(await lstat(existing).catch(() => null)); existing = path.dirname(existing)) levels.unshift(existing);
      await check(path.join(await realpath(existing), ...levels.map((l) => path.basename(l)), path.basename(dest)));
      for (const level of levels) {
        try {
          await mkdir(level);
        } catch (err) {
          if ((err as NodeJS.ErrnoException).code !== "EEXIST") {
            throw new BackupFailure(`Não foi possível gravar o código em ${dest}: ${reasonOf(err)}. Confira se o painel tem permissão de escrita na pasta de projetos.`);
          }
        }
        await check(path.join(await realpath(level)));
      }
      await check(path.join(await realpath(path.dirname(dest)), path.basename(dest)));
      // Só o que ESTA restauração copia entra na lista de desfazer: o que o usuário tenha criado ali nunca é tocado.
      const copied: string[] = [];
      let created = false;
      try {
        if (!info) {
          await mkdir(dest);
          created = true;
        }
        for (const entry of await readdir(from)) {
          const target = path.join(dest, entry);
          if (!(await lstat(target).catch(() => null))) copied.push(target);
          await cp(path.join(from, entry), target, { recursive: true, force: false, errorOnExist: true, verbatimSymlinks: true });
        }
        if (project.ingestMode === "upload") {
          // O .env gerado pelo painel antigo (senhas da VPS antiga) não volta: o painel gera um novo no deploy.
          // Um .env escrito pelo dono (sem o cabeçalho do painel) fica.
          const env = path.join(dest, ".env");
          const text = await readFile(env, "utf8").catch(() => null);
          if (text !== null && text.startsWith(GENERATED_HEADER)) await rm(env, { force: true });
        }
      } catch (err) {
        try {
          for (const target of copied) await rm(target, { recursive: true, force: true });
          // a pasta que esta restauração criou sai se ficou vazia (rmdir não apaga pasta com arquivos)
          if (created) await rmdir(dest);
        } catch {
          /* a limpeza não pode esconder o motivo da falha */
        }
        throw new BackupFailure(`Não foi possível gravar o código em ${dest}: ${reasonOf(err)}. Confira se o painel tem permissão de escrita na pasta de projetos.`);
      }
    } finally {
      await rm(tmp, { recursive: true, force: true });
    }
  }

  private async restoreEmail(r: BackupRecord, manifest: Manifest, content: string): Promise<void> {
    const docker = this.opts.docker;
    const mail = this.opts.mail;
    const part = (p: ManifestItem["part"]) => manifest.items.find((i) => i.part === p);
    const stalwart = await docker.state(mail.container);
    const data = part("stalwart-data");
    const etc = part("stalwart-etc");
    // backup feito com o servidor ainda na v0.11: os dados que voltam precisam da conversão da versão nova
    const legacyData = data !== undefined && etc !== undefined && this.mailLegacyRestore !== undefined && (await this.legacyStalwartEtc(path.join(content, etc.file!)));
    this.step(r, "Parar o e-mail e pôr os dados de volta");
    const paths = stalwart.exists ? ((await mail.pathsFor?.(mail.container)) ?? mail) : mail;
    if (stalwart.running) await docker.stop(mail.container);
    let converting = false;
    try {
      // ANTES de pôr os dados de volta, com o servidor parado: se o painel cair daqui em diante, a conversão segue
      // pendente (a página avisa e o Iniciar termina)
      if (legacyData) {
        try {
          converting = (await this.mailLegacyRestore!.mark()) === "marked";
        } catch (err) {
          // sem o registro, o reparo da senha (abaixo) ainda reconhece a configuração da v0.11 e converte
          this.opts.log?.(`E-mail: não deu para registrar a conversão dos dados restaurados (${reasonOf(err)}).`);
        }
      }
      if (data) await docker.restoreVolume(mail.volume, path.join(content, data.file!));
      // a configuração da v0.11 não serve à versão nova (apontaria os dados para a pasta antiga): fica a de agora
      if (etc && stalwart.exists && !converting) await docker.copyIn(mail.container, path.posix.dirname(paths.etcPath), path.join(content, etc.file!));
    } finally {
      if (stalwart.exists) await docker.start(mail.container);
    }
    if (!stalwart.exists) {
      r.warnings.push(
        "O servidor de e-mail ainda não existe nesta VPS: abra a página E-mail e clique em Iniciar. Ele sobe com os dados restaurados. Depois de iniciar, use Sincronizar com o servidor de e-mail para o painel cadastrar os domínios e caixas que vieram no backup." +
          (converting
            ? " O backup foi feito na versão anterior do servidor de e-mail: ao iniciar, a versão nova converte os dados (alguns minutos, mais quando há muito e-mail guardado) e o painel termina a atualização sozinho (nomes de exibição, regras de spam, índice de busca e cota)."
            : ""),
      );
    }
    // conversão que não terminou: o servidor ainda não responde; conferir a senha e cadastrar ficam para depois
    let conversionPending = false;
    if (stalwart.exists && converting) {
      this.step(r, "Converter os dados do e-mail para a versão nova do servidor (pode levar alguns minutos)");
      let outcome: "none" | "upgraded" | "pending" | "erro" = "erro";
      try {
        outcome = await this.mailLegacyRestore!.finish();
      } catch (err) {
        this.opts.log?.(`E-mail: a conversão dos dados restaurados não terminou (${reasonOf(err)}).`);
      }
      // "none": a sincronização, que roda na mesma fila, terminou a conversão antes
      const converted = outcome === "upgraded" || outcome === "none";
      r.warnings.push(
        converted
          ? "O backup do e-mail foi feito na versão anterior do servidor de e-mail: o painel converteu os dados para a versão nova e terminou a atualização (nomes de exibição, regras de spam, índice de busca e cota). Nenhum dado foi apagado."
          : "O backup do e-mail foi feito na versão anterior do servidor de e-mail e a conversão dos dados para a versão nova ainda não terminou. Nenhum dado foi apagado. A página E-mail mostra o andamento; se o servidor estiver parado, clique em Iniciar (a conversão continua de onde parou). Depois que ela terminar, use Sincronizar com o servidor de e-mail para o painel cadastrar os domínios e caixas do backup.",
      );
      conversionPending = !converted;
    }
    const pending: ReconciliationId[] = [];
    if (!stalwart.exists) pending.push("mail-server");
    const web = part("webmail");
    if (web) {
      this.step(r, "Restaurar o webmail");
      const wm = await docker.state(mail.webmailContainer);
      if (wm.running) await docker.stop(mail.webmailContainer);
      try {
        await docker.restoreVolume(mail.webmailVolume, path.join(content, web.file!));
      } finally {
        if (wm.running) await docker.start(mail.webmailContainer);
      }
      // O passo acima devolve os DADOS do volume; ele não liga o webmail. O check do passo não pode passar por "webmail ativo".
      if (!wm.running) {
        pending.push("webmail");
        r.warnings.push(
          "Os dados do webmail voltaram, mas o webmail não está rodando nesta VPS. Nada foi ativado: ative em E-mail → Webmail (o painel também pergunta no Dashboard).",
        );
      }
    }
    // O etc/ restaurado traz a senha de administração do servidor ANTIGO (config.toml); o painel usa a do mail.json desta VPS.
    let canAdopt = stalwart.exists && !conversionPending && this.mailAdopt !== undefined;
    if (stalwart.exists && !conversionPending && this.opts.mailAuth) {
      let result: "ok" | "repaired" | "failed" | "unreachable" | "not_running" | "erro" = "erro";
      try {
        result = await this.opts.mailAuth.repair();
      } catch (err) {
        this.opts.log?.(`E-mail: não deu para conferir a senha de administração depois de restaurar (${reasonOf(err)}).`);
      }
      // sem autenticar no Stalwart não há o que ler: a pessoa sincroniza depois de resolver
      if (result !== "ok" && result !== "repaired") canAdopt = false;
      if (result === "repaired") {
        r.warnings.push("A senha de administração do servidor de e-mail que veio no backup não era a deste painel: o painel reaplicou a configuração e reiniciou o servidor de e-mail. Nenhum dado foi apagado.");
      } else if (result === "failed" || result === "unreachable" || result === "erro") {
        pending.push("mail-auth");
        r.warnings.push(
          "Não foi possível confirmar que o painel autentica no servidor de e-mail depois da restauração. Se aparecer “não conseguiu autenticar”, pare e inicie o servidor em E-mail → Servidor (ou use o aviso do Dashboard)." +
            (this.mailAdopt !== undefined
              ? " Os domínios e caixas do e-mail ainda não foram cadastrados no painel: depois disso, abra E-mail e use Sincronizar com o servidor de e-mail."
              : ""),
        );
      }
    }
    if (canAdopt) await this.adoptRestoredEmail(r);
    if (pending.length > 0 && this.opts.reconciliation) {
      try {
        await this.opts.reconciliation.markPending(pending, "email");
      } catch (err) {
        this.opts.log?.(`Reconciliação: não deu para guardar a pendência (${reasonOf(err)}).`);
      }
    }
  }

  /**
   * O Stalwart voltou com os domínios e caixas do backup, mas o painel lista
   * do seu próprio cadastro. Cadastra o que falta (só nomes; nada é ativado,
   * nenhuma senha é lida) e conta o resultado no registro. Falha não derruba a
   * restauração: os dados já voltaram, e o botão Sincronizar repete o passo.
   */
  private async adoptRestoredEmail(r: BackupRecord): Promise<void> {
    this.step(r, "Conferir os domínios e caixas do e-mail no painel");
    try {
      const { domains, mailboxes, skipped, skippedTotal, truncated, passwordsRealigned = 0, passwordsReapplied = 0, passwordsFailed = [] } = await this.mailAdopt!.adopt();
      if (domains.length > 0 || mailboxes.length > 0) {
        const count = (n: number, one: string, many: string) => `${n} ${n === 1 ? one : many}`;
        const what = [
          ...(domains.length > 0 ? [count(domains.length, "domínio", "domínios")] : []),
          ...(mailboxes.length > 0 ? [count(mailboxes.length, "caixa", "caixas")] : []),
        ].join(" e ");
        r.steps[r.steps.length - 1]!.label = `Cadastrei ${what} no painel`;
        r.warnings.push(
          `Cadastrei ${what} no painel (o que o servidor de e-mail trouxe do backup). Nada foi ativado.` +
            (mailboxes.length > 0 ? " As caixas cadastradas ficam sem senha conhecida pelo painel: para enviar por elas, use Trocar senha." : "") +
            (domains.length > 0 ? " O DNS dos domínios aparece como não verificado: use Verificar agora em cada um." : ""),
        );
      }
      const caixas = (n: number) => `${n} ${n === 1 ? "caixa" : "caixas"}`;
      if (passwordsRealigned > 0) {
        const label = `Realinhei a senha de ${caixas(passwordsRealigned)} do painel`;
        if (domains.length === 0 && mailboxes.length === 0) r.steps[r.steps.length - 1]!.label = label;
        r.warnings.push(
          `${label} (postmaster@ e caixas de projeto) no servidor de e-mail: a senha delas no servidor era diferente da que o painel guarda (o backup trouxe a antiga), e o painel reaplicou a dele. Nenhuma caixa de usuário foi alterada e nada foi reiniciado.`,
        );
      }
      if (passwordsReapplied > 0 && passwordsRealigned === 0 && domains.length === 0 && mailboxes.length === 0) {
        // informativo: não deu para conferir antes, então não se afirma que estava diferente (e o status não é rebaixado)
        r.steps[r.steps.length - 1]!.label = `Reapliquei a senha de ${caixas(passwordsReapplied)} do painel (não deu para conferir antes)`;
      }
      if (passwordsFailed.length > 0) {
        r.warnings.push(
          `Não consegui realinhar a senha destas caixas: ${passwordsFailed.slice(0, 10).join(", ")}${passwordsFailed.length > 10 ? ` e mais ${passwordsFailed.length - 10}` : ""}. Abra E-mail e use Sincronizar com o servidor de e-mail, ou Trocar senha na caixa.`,
        );
      }
      if (skipped.length > 0) {
        const total = Math.max(skippedTotal ?? 0, skipped.length);
        const shown = skipped.slice(0, 10).join(", ") + (total > 10 ? ` e mais ${total - 10}` : "");
        r.warnings.push(
          `Do servidor de e-mail, não consegui cadastrar no painel estes nomes (nome sem endereço completo, domínio inválido ou sem chave de assinatura): ${shown}. Eles continuam no servidor, sem alteração.`,
        );
      }
      if (truncated) {
        r.warnings.push(
          "O servidor de e-mail tem mais de 20 000 domínios ou caixas: o painel leu só os primeiros, e o resto não foi conferido nem cadastrado.",
        );
      }
    } catch (err) {
      const reason = mailAuthError(err)?.message ?? reasonOf(err);
      r.warnings.push(
        `Não foi possível cadastrar no painel os domínios e caixas do e-mail (${reason}). Nada foi apagado. Quando o servidor de e-mail responder, abra E-mail e use Sincronizar com o servidor de e-mail.`,
      );
    }
  }

  /**
   * O serviço de e-mail só existe dentro do plugin de rotas do e-mail (o
   * Fastify isola o escopo); o plugin entrega aqui o mesmo serviço da tela.
   */
  setMailAdopt(adopt: BackupServiceOptions["mailAdopt"]): void {
    this.mailAdopt = adopt;
  }

  /** Conversão de dados da v0.11 restaurados (ver BackupServiceOptions.mailLegacyRestore); entregue pelo plugin do e-mail. */
  setMailLegacyRestore(hooks: BackupServiceOptions["mailLegacyRestore"]): void {
    this.mailLegacyRestore = hooks;
  }

  /** O etc/ do backup é o de um servidor na v0.11 (config.toml com os dados em /opt/stalwart-mail/data)? */
  private async legacyStalwartEtc(tarFile: string): Promise<boolean> {
    try {
      const config = await readTarEntry(tarFile, (name) => name === "etc/config.toml");
      return config !== null && isLegacyStalwartConfig(config.toString("utf8"));
    } catch (err) {
      this.opts.log?.(`E-mail: não deu para ler a configuração do servidor de e-mail no backup (${reasonOf(err)}).`);
      return false;
    }
  }

  /** Painel: deixa pronto para a troca na próxima subida e pede o reinício. */
  private async stagePanel(r: BackupRecord, content: string, fileName: string, actor: string): Promise<void> {
    this.step(r, "Preparar a troca do estado do painel");
    // Troca pela metade (só acontece se a subida não terminou nem desfez):
    // a pasta extraída ainda guarda parte do backup — não pode ser apagada.
    if (existsSync(path.join(this.backupsDir, PANEL_RESTORE_PROGRESS))) {
      throw new BackupFailure("Há uma restauração do painel pela metade. Reinicie o painel para ele terminar ou desfazer a troca e tente de novo.");
    }
    const target = path.join(this.backupsDir, PANEL_RESTORE_DIR);
    await rm(target, { recursive: true, force: true });
    await rename(content, target);
    for (const name of PANEL_PRESERVED) await rm(path.join(target, name), { recursive: true, force: true });
    await this.restoreCaddy(r, target);
    await this.adaptRestoredPanel(r, target);
    await this.reconcileStagedPanel(r, target);
    const marker: PanelRestoreMarker = { requestedAt: new Date(this.now()).toISOString(), fileName, actor };
    await this.writeJson(path.join(this.backupsDir, PANEL_RESTORE_MARKER), marker);
    r.warnings.push("O painel vai reiniciar para terminar a restauração. Depois, entre de novo com o usuário e a senha do backup.");
    setTimeout(() => this.opts.restartPanel?.(), this.opts.restartDelayMs ?? 3000).unref();
  }

  /**
   * Devolve ao volume do Caddy os certificados e a conta ACME que vieram na
   * cópia externa cifrada (`_caddy/caddy-data.tar`), para a VPS nova não
   * reemitir tudo (limite de 50 certificados novos por semana por domínio
   * registrado no Let's Encrypt). Junta sem apagar o que o Caddy desta VPS já
   * tem; arquivos com permissão fechada (dono root, 0700/0600). Certificado
   * já vencido volta como está: o Caddy renova/reemite sozinho.
   *
   * A pasta `_caddy` sai de dentro do estado que vai entrar no lugar do
   * painel em qualquer desfecho (ela guarda chaves privadas e não é estado do
   * painel). Falha aqui nunca derruba a restauração: vira aviso.
   */
  private async restoreCaddy(r: BackupRecord, staged: string): Promise<void> {
    const dir = path.join(staged, CADDY_ARCHIVE_DIR);
    try {
      const folder = await lstat(dir).catch(() => null);
      if (!folder) return; // cópia da VPS, externa sem cifra, backup antigo ou VPS sem Caddy: nada a devolver
      const file = path.join(dir, CADDY_ARCHIVE_FILE);
      const info = folder.isDirectory() ? await lstat(file).catch(() => null) : null;
      if (!info || !info.isFile()) {
        r.warnings.push("O backup tem uma pasta de certificados do Caddy fora do formato esperado; ela foi ignorada. O Caddy emite os certificados de novo.");
        return;
      }
      const caddy = this.opts.caddy;
      if (!caddy) {
        r.warnings.push("O backup traz os certificados do Caddy, mas esta instalação não sabe devolvê-los; eles foram ignorados.");
        return;
      }
      this.step(r, "Devolver os certificados e a conta do Let's Encrypt (Caddy)");
      try {
        await this.opts.docker.mergeVolume(caddy.volume, file);
      } catch (err) {
        r.warnings.push(
          `Não foi possível devolver os certificados do Caddy (${reasonOf(err)}). O Caddy emite de novo os que faltarem; o painel foi restaurado normalmente.`,
        );
        return;
      }
      // O Caddy só lê o armazenamento ao carregar a configuração: o painel recarrega (forçado) na subida.
      await this.writeJson(path.join(this.backupsDir, CADDY_RELOAD_MARKER_FILE), { requestedAt: new Date(this.now()).toISOString() });
      this.step(r, "Certificados do Caddy devolvidos (o proxy os carrega quando o painel subir)");
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  }

  /**
   * O backup do painel traz o estado de OUTRO servidor. Antes da troca, ajusta
   * a cópia que vai entrar no lugar (nunca o backup original) no que não vale
   * numa VPS nova. Cada ajuste falha sozinho: o aviso diz o que conferir.
   */
  private async adaptRestoredPanel(r: BackupRecord, staged: string): Promise<void> {
    try {
      await this.adaptStagedBackupSettings(r, staged);
    } catch (err) {
      r.warnings.push(
        `Não foi possível ajustar as configurações de backup que vão voltar (${reasonOf(err)}). Depois do reinício, confira em Configurações → Backups o armazenamento externo e a agenda dos projetos.`,
      );
    }
    try {
      await this.adaptStagedPanelDomain(r, staged);
    } catch (err) {
      r.warnings.push(
        `Não foi possível conferir o acesso pelo IP (${reasonOf(err)}). Se o painel não abrir pelo domínio, use o endereço do IP; se também não abrir, rode scripts/reativar-acesso-ip.sh no servidor.`,
      );
    }
  }

  /**
   * O que o painel antigo tinha ativo (webmail, servidor de e-mail, domínio)
   * x o que roda nesta VPS. Só informa e guarda a pendência; nunca ativa nada
   * e nunca derruba a restauração.
   */
  private async reconcileStagedPanel(r: BackupRecord, staged: string): Promise<void> {
    if (!this.opts.reconciliation) return;
    try {
      r.warnings.push(...(await this.opts.reconciliation.planStaged(staged)));
    } catch (err) {
      r.warnings.push(
        `Não foi possível conferir o que o painel antigo tinha ativo (${reasonOf(err)}). Depois do reinício, confira o webmail e o servidor de e-mail em E-mail e o domínio em Configurações → Domínio do painel.`,
      );
    }
  }

  /**
   * Configurações de backup que voltam com o painel:
   *  - o ARMAZENAMENTO em uso nesta VPS continua (o que a restauração usou
   *    para baixar): um token novo, ou o antigo revogado, não quebra a
   *    restauração dos projetos e do e-mail. A senha dos backups continua a do
   *    backup (é a que abre as cópias antigas);
   *  - a agenda dos projetos e do e-mail fica em pausa até os dados voltarem
   *    (ver `holdReason`), e a do painel conta o horário de agora como atendido.
   */
  private async adaptStagedBackupSettings(r: BackupRecord, staged: string): Promise<void> {
    await this.flush();
    const cfgFile = path.join(staged, "backups.json");
    const keyFile = path.join(staged, "backups-key");
    if (!existsSync(cfgFile) || !existsSync(keyFile)) {
      // Backup antigo, sem as configurações de backup: leva as de agora, senão o painel ficaria sem armazenamento.
      if (existsSync(this.file) && existsSync(this.keyFile)) {
        await copyFile(this.file, cfgFile);
        await copyFile(this.keyFile, keyFile);
        await rm(path.join(staged, "backups-history.json"), { force: true });
        // O conteúdo do painel passa a ser o do backup: a regra do painel novo não vale mais (ver `panelFreshOverForeign`).
        const current = JSON.parse(await readFile(cfgFile, "utf8")) as Partial<StoredConfig>;
        current.panelRestoredAt = new Date(this.now()).toISOString();
        await writeFileAtomic(cfgFile, JSON.stringify(current, null, 2) + "\n");
        r.warnings.push("Este backup não traz as configurações de backup: o armazenamento e a senha de agora continuam.");
      }
      return;
    }
    const cfg = JSON.parse(await readFile(cfgFile, "utf8")) as Partial<StoredConfig>;
    if (typeof cfg !== "object" || cfg === null) throw new Error("backups.json do backup é inválido");
    const hex = (await readFile(keyFile, "utf8")).trim();
    if (!/^[0-9a-fA-F]{64}$/.test(hex)) throw new Error("a chave de backups do backup é inválida");
    const stagedKey = Buffer.from(hex, "hex");
    const current = this.config.destination;
    if (current) {
      const secret = this.open(current.secret);
      let same = false;
      try {
        same = cfg.destination?.accessKeyId === current.accessKeyId && this.open(cfg.destination.secret, stagedKey) === secret;
      } catch {
        same = false;
      }
      cfg.destination = { ...current, secret: this.seal(secret, stagedKey) };
      if (!same) {
        r.warnings.push(
          `As chaves do armazenamento externo que você configurou nesta VPS (${current.bucket}, …${current.accessKeyId.slice(-4)}) foram mantidas: o backup trazia outras, e as de agora são as que funcionam aqui. Se o servidor antigo foi invadido, revogue o token antigo no provedor.`,
        );
      }
    }
    // Mesma VPS: o que já tem containers aqui continua na agenda. VPS nova: nada está liberado.
    const released: string[] = [];
    for (const p of await this.opts.projects.list()) {
      let found: ProjectContainer[] = [];
      try {
        found = await this.opts.docker.projectContainers(p.slug);
      } catch {
        /* sem resposta do Docker: o projeto fica em pausa (o lado seguro) */
      }
      if (found.length > 0) released.push(projectTargetId(p.id));
    }
    let mailExists = false;
    try {
      mailExists = (await this.opts.docker.state(this.opts.mail.container)).exists;
    } catch {
      /* idem */
    }
    if (mailExists) released.push("email");
    cfg.restoreHold = { since: new Date(this.now()).toISOString(), released };
    cfg.panelRestoredAt = new Date(this.now()).toISOString();
    const panel = cfg.targets?.["panel"];
    if (panel) panel.lastSlot = currentSlot(this.now(), panel.frequencyHours, this.hour);
    await writeFileAtomic(cfgFile, JSON.stringify(cfg, null, 2) + "\n");
  }

  /**
   * Acesso pelo IP desativado no painel antigo: só continua desativado se o
   * domínio do painel já aponta para esta VPS. Senão o painel restaurado
   * responderia só no domínio (ainda apontando para o servidor antigo) e
   * ninguém entraria.
   */
  private async adaptStagedPanelDomain(r: BackupRecord, staged: string): Promise<void> {
    const file = path.join(staged, "panel-domain.json");
    if (!existsSync(file)) return;
    const state = JSON.parse(await readFile(file, "utf8")) as { domain?: unknown; ipAccessDisabled?: unknown };
    if (state.ipAccessDisabled !== true) return;
    const domain = typeof state.domain === "string" ? state.domain : null;
    let points = false;
    if (domain && this.opts.panelDomainPointsHere) points = await this.opts.panelDomainPointsHere(domain).catch(() => false);
    if (points) return;
    state.ipAccessDisabled = false;
    await writeFileAtomic(file, JSON.stringify(state, null, 2) + "\n");
    r.warnings.push(
      `O painel antigo tinha o acesso pelo IP desativado. Aqui ele fica ativo, porque ${domain ?? "o domínio do painel"} ainda não aponta para esta VPS (sem isso você não conseguiria entrar). Quando o DNS apontar, desative de novo em Configurações → Domínio do painel.`,
    );
  }

  // -------------------------------------------------------------------------
  // Teste de restauração: prova que o backup restaura, numa cópia descartável
  // -------------------------------------------------------------------------
  //
  // Ligado por padrão (RESTORE_CHECK_DEFAULT: no máximo 1 vez por dia). Depois de
  // um backup do projeto, o painel enfileira (na MESMA fila de backup e
  // restauração, uma operação por vez) o teste: sobe um container descartável da
  // mesma imagem do banco do projeto, sem rede e sem volumes do projeto, com
  // limite de memória, CPU e tempo, restaura o dump nele, confere e remove o
  // container. Os .tar de volumes, pastas e código são só listados (o .7z inteiro
  // é testado ao abrir). Nada do projeto é tocado. O resultado fica em
  // `restoreCheck` do projeto e ao lado do backup (checks[...].restoreCheck).

  private rcOf(targetId: string): StoredRestoreCheck | undefined {
    return this.config.targets[targetId]?.restoreCheck;
  }

  /** Configuração em vigor: a guardada ou o padrão. */
  private restoreCheckSettings(targetId: string): RestoreCheckSettings {
    const s = this.rcOf(targetId)?.settings;
    if (s) return { enabled: s.enabled, frequency: s.frequency };
    return { enabled: this.opts.restoreCheckDefaultEnabled ?? RESTORE_CHECK_DEFAULT.enabled, frequency: RESTORE_CHECK_DEFAULT.frequency };
  }

  /** O banco que o backup do projeto leva (marcado, restaurável); null = só arquivos. `undetected` = o projeto ainda não foi detectado. */
  private sourceDatabase(projectId: string): { db: DetectedDatabase | null; all: DetectedDatabase[]; undetected: boolean } {
    const det = this.config.detections[projectId];
    if (!det || det.error) return { db: null, all: [], undetected: true };
    const choices = this.config.targets[projectTargetId(projectId)]?.choices ?? {};
    const all = det.databases.filter((d) => firstRestorable([d]) && (choices[d.id] ?? d.defaultSelected));
    return { db: all[0] ?? null, all, undetected: false };
  }

  private restoreCheckView(project: Project): RestoreCheckView {
    const id = projectTargetId(project.id);
    const rc = this.rcOf(id);
    const { db, all, undetected } = this.sourceDatabase(project.id);
    return {
      settings: this.restoreCheckSettings(id),
      isDefault: !rc?.settings,
      last: rc?.last ? { ...rc.last } : null,
      unavailableReason: undetected ? "O projeto ainda não foi detectado. Faça o deploy e use Detectar de novo." : null,
      unavailableCode: undetected ? "undetected" : null,
      engine: db?.engine ?? null,
      engines: [...new Set(all.map((d) => d.engine))],
      limits: { memoryMb: RESTORE_CHECK_LIMITS.memoryMb, cpus: RESTORE_CHECK_LIMITS.cpus, restoreMinutes: Math.round(this.restoreCheckTimeoutMs() / 60_000) },
    };
  }

  private restoreCheckTimeoutMs(): number {
    return this.opts.restoreCheckTimeoutMs ?? RESTORE_CHECK_LIMITS.restoreMinutes * 60_000;
  }

  // Bancos temporários de versões anteriores (LEGADO) ------------------------------

  private async forgetTemp(name: string): Promise<void> {
    this.config.restoreCheckTemp = (this.config.restoreCheckTemp ?? []).filter((e) => e.name !== name);
    await this.persistQuiet({ config: true });
  }

  /**
   * LEGADO: apaga os bancos temporários que uma versão anterior do painel criou no servidor de banco de outro
   * projeto e não confirmou como apagados (só os registrados, nunca por padrão de nome).
   */
  private async sweepRestoreCheckTemp(onlyDestination?: string): Promise<void> {
    const docker = this.opts.docker;
    for (const entry of [...(this.config.restoreCheckTemp ?? [])]) {
      if (onlyDestination !== undefined && entry.destinationId !== onlyDestination) continue;
      try {
        const project = await this.opts.projects.get(entry.destinationId);
        if (!project) {
          await this.forgetTemp(entry.name);
          continue;
        }
        const service = this.config.detections[project.id]?.databases.find((d) => d.engine === "postgres")?.service;
        const c = (await docker.projectContainers(project.slug)).find((x) => x.service === service && x.running);
        if (c && (await dropTempDatabase(docker, c.id, entry.name))) await this.forgetTemp(entry.name);
      } catch {
        // não deu para falar com o Docker ou com o projeto agora: o nome continua registrado e a próxima varredura tenta de novo
      }
    }
  }

  // Containers descartáveis registrados -------------------------------------------

  private async registerSandbox(name: string): Promise<void> {
    if (this.rcActive) this.rcActive.sandbox = name;
    const list = (this.config.restoreCheckSandboxes ??= []);
    list.push(name);
    try {
      await this.persist({ config: true });
    } catch (err) {
      // Não gravou: nada será criado, então o nome não fica na memória como se estivesse registrado.
      this.config.restoreCheckSandboxes = (this.config.restoreCheckSandboxes ?? []).filter((n) => n !== name);
      throw err;
    }
  }

  private async forgetSandbox(name: string): Promise<void> {
    this.config.restoreCheckSandboxes = (this.config.restoreCheckSandboxes ?? []).filter((n) => n !== name);
    await this.persistQuiet({ config: true });
  }

  /**
   * Remove os containers descartáveis que sobraram (teste interrompido, painel reiniciado, remoção que falhou):
   * os registrados e os que têm o rótulo do teste com o nome exato tws-rc-<16 hexadecimais>. O Docker só remove
   * um container com o rótulo. Nunca o do teste em andamento (`own` = quem chama é o próprio teste, antes de criar
   * o dele). `projectId`: só os containers desse projeto (pelo rótulo de origem), como ao desligar a opção dele.
   */
  private async sweepSandboxes(opts: { own?: boolean; projectId?: string } = {}): Promise<void> {
    const busy = !opts.own && this.running?.record.operation === "restore_check";
    // com um teste rodando, a varredura geral espera a próxima vez (o nome dele pode ainda não estar registrado)
    if (busy && opts.projectId === undefined) return;
    // e a de um projeto nunca toca no teste em andamento desse projeto
    if (busy && this.rcActive?.projectId === opts.projectId) return;
    const docker = this.opts.docker;
    const names = new Set(opts.projectId === undefined ? (this.config.restoreCheckSandboxes ?? []) : []);
    try {
      for (const e of await docker.listSandboxes()) {
        if (!isSandboxName(e.name)) continue;
        if (opts.projectId === undefined || e.projectId === opts.projectId) names.add(e.name);
      }
    } catch {
      // sem a lista do Docker agora: tenta os registrados
    }
    for (const name of names) {
      if (busy && name === this.rcActive?.sandbox) continue;
      try {
        if (await docker.removeSandbox(name)) {
          if ((this.config.restoreCheckSandboxes ?? []).includes(name)) await this.forgetSandbox(name);
        }
      } catch {
        // o nome continua registrado e a próxima varredura tenta de novo
      }
    }
  }

  /** Liga ou desliga, ou troca a frequência. Nada do projeto é tocado, então não há confirmação digitada. */
  async updateRestoreCheck(projectId: string, req: RestoreCheckSettingsRequest, actor: string): Promise<RestoreCheckView> {
    await this.ensureLoaded();
    const id = projectTargetId(projectId);
    const { project } = await this.resolveTarget(id);
    if (req.frequency !== undefined && !(RESTORE_CHECK_FREQUENCIES as readonly string[]).includes(req.frequency)) {
      throw httpError(400, "invalid_restore_check_frequency", "Frequência inválida.");
    }
    const t = this.target(id);
    const cur = this.restoreCheckSettings(id);
    const next: RestoreCheckSettings = { enabled: req.enabled, frequency: req.frequency ?? cur.frequency };
    t.restoreCheck = { ...t.restoreCheck, settings: next, last: t.restoreCheck?.last ?? null };
    await this.persist({ config: true });
    if (cur.enabled !== next.enabled) {
      this.audit("backups.restore_check", `${project!.name}: teste de restauração ${next.enabled ? "ligado" : "desligado"}.`, actor, project!.name);
    } else if (cur.frequency !== next.frequency) {
      this.audit("backups.restore_check", `${project!.name}: frequência do teste de restauração alterada.`, actor, project!.name);
    }
    // sobra de um teste deste projeto que caiu no meio (só o que o painel criou; nunca o de um teste em andamento)
    if (!next.enabled) await this.sweepSandboxes({ projectId: project!.id });
    return this.restoreCheckView(project!);
  }

  /** Último backup usável (completo): a cópia da VPS, ou a externa quando a da VPS não existe mais. */
  private async latestRestorableBackup(folder: string): Promise<{ fileName: string; source: "local" | "remote"; sizeBytes: number | null } | null> {
    let points: BackupPoint[];
    try {
      points = await this.pointsFor(folder);
    } catch {
      const local: BackupPoint[] = [];
      for (const name of await this.localFiles(folder)) {
        local.push(BackupService.point(name, (await stat(path.join(this.backupsDir, folder, name))).size, true));
      }
      points = this.sortPoints(folder, local);
    }
    for (const p of points) {
      const entry = this.config.checks[BackupService.checkKey(folder, p.fileName)];
      if (p.local && !entry?.local?.incomplete) return { fileName: p.fileName, source: "local", sizeBytes: p.sizeBytes };
      if (p.remote && !entry?.remote?.incomplete) return { fileName: p.fileName, source: "remote", sizeBytes: p.sizeBytes };
    }
    return null;
  }

  /** "Testar restauração": o teste com o último backup. Funciona mesmo com a opção automática desligada; ignora a frequência. */
  async runRestoreCheck(projectId: string, actor: string): Promise<BackupRecord> {
    await this.ensureLoaded();
    const id = projectTargetId(projectId);
    const { project, folder } = await this.resolveTarget(id);
    if (this.sourceDatabase(project!.id).undetected) throw httpError(409, "restore_check_unavailable", "O projeto ainda não foi detectado. Faça o deploy e use Detectar de novo.");
    const file = await this.latestRestorableBackup(folder);
    if (!file) throw httpError(409, "no_backup", RESTORE_CHECK_REASONS.no_backup);
    const queued = this.enqueueRestoreCheck(project!.id, project!.name, { ...file, trigger: "manual", incomplete: false });
    this.audit("backups.restore_check_run", `Teste de restauração de ${project!.name} pedido (${file.fileName}).`, actor, project!.name);
    return queued;
  }

  /** Depois de um backup do projeto: enfileira o teste, se a opção está ligada e a frequência deixa. */
  private async queueAutoRestoreCheck(r: BackupRecord): Promise<void> {
    const s = this.restoreCheckSettings(r.target);
    if (!s.enabled || !r.fileName) return;
    if (this.sourceDatabase(r.target.slice(8)).undetected) return;
    const window = frequencyWindowMs(s.frequency);
    const last = this.rcOf(r.target)?.last;
    // "não executado" também conta: um teste que não roda (imagem ausente, limite) não é repetido a cada backup
    if (window > 0 && last && this.now() - Date.parse(last.startedAt) < window) return;
    this.enqueueRestoreCheck(r.target.slice(8), r.targetName, { fileName: r.fileName, source: "local", sizeBytes: r.sizeBytes, trigger: "auto", incomplete: this.incomplete.has(r) });
  }

  private enqueueRestoreCheck(projectId: string, projectName: string, file: RestoreCheckFile): BackupRecord {
    const id = projectTargetId(projectId);
    const record = this.newRecord(id, projectName, "restore_check", file.trigger === "auto" ? "schedule" : "manual");
    record.fileName = file.fileName;
    const queued = this.enqueue(record, (rec) => this.restoreCheckJob(rec, projectId, file));
    if (queued === record) {
      const t = this.target(id);
      t.restoreCheck = {
        ...t.restoreCheck,
        settings: t.restoreCheck?.settings ?? null,
        last: {
          status: "running",
          trigger: file.trigger,
          startedAt: new Date(this.now()).toISOString(),
          finishedAt: null,
          durationMs: null,
          backupFileName: file.fileName,
          engine: null,
          image: null,
          reasonCode: null,
          reason: null,
          checked: null,
          recordId: record.id,
        },
      };
      void this.persistQuiet({ config: true });
    }
    return queued;
  }

  /** "Cancelar teste": tira da fila, ou para o que está rodando (o container descartável é removido na hora). */
  async cancelRestoreCheck(projectId: string, actor: string): Promise<RestoreCheckView> {
    await this.ensureLoaded();
    const id = projectTargetId(projectId);
    const { project } = await this.resolveTarget(id);
    const qi = this.queue.findIndex((j) => j.record.target === id && j.record.operation === "restore_check");
    if (qi >= 0) {
      const [job] = this.queue.splice(qi, 1);
      const r = job!.record;
      const started = this.now();
      r.startedAt ??= new Date(started).toISOString();
      await this.finishRestoreCheck(r, project!.id, r.fileName ?? "", "not_run", "cancelled", { checked: null, engine: null, image: null, databases: [] }, started);
      r.finishedAt = new Date(this.now()).toISOString();
      await this.persistQuiet({ config: true, history: true });
      void this.pump();
    } else if (this.running?.record.target === id && this.running.record.operation === "restore_check") {
      // o resultado já saiu (o teste está só guardando): o cancelamento que chega tarde não troca o resultado real
      if (!this.rcActive || this.rcActive.done) return this.restoreCheckView(project!);
      this.rcActive.cancelled = true;
      // interrompe o que está rodando (download, 7-Zip, listagem) e remove o container: a fila anda logo
      this.rcActive.abort.abort();
      if (this.rcActive.sandbox) await this.opts.docker.removeSandbox(this.rcActive.sandbox).catch(() => false);
    } else {
      throw httpError(409, "restore_check_not_running", "Nenhum teste de restauração deste projeto está na fila ou em andamento.");
    }
    this.audit("backups.restore_check_cancel", `Teste de restauração de ${project!.name} cancelado.`, actor, project!.name);
    return this.restoreCheckView(project!);
  }

  private async restoreCheckJob(r: BackupRecord, projectId: string, file: RestoreCheckFile): Promise<void> {
    const started = this.now();
    const ctx: RestoreCheckContext = { checked: null, engine: null, image: null, databases: [] };
    let status: "ok" | "failed" | "not_run" = "ok";
    let code: RestoreCheckReasonCode | null = null;
    const active: ActiveRestoreCheck = { recordId: r.id, projectId, sandbox: null, cancelled: false, abort: new AbortController(), done: false };
    this.rcActive = active;
    try {
      await this.restoreCheckBody(r, projectId, file, ctx);
      active.done = true;
    } catch (err) {
      active.done = true;
      if (err instanceof RestoreCheckStop) {
        status = err.status;
        code = err.code;
      } else {
        // nada do erro vai para o log: pode citar valores do banco
        status = "failed";
        code = "restore_failed";
        this.log(`Backups: teste de restauração de ${r.targetName} terminou com erro inesperado.`);
      }
    } finally {
      // cancelado e interrompido no meio: "cancelado" (o que falhou foi por causa do cancelamento);
      // o resultado que já tinha saído inteiro fica como está
      if (active.cancelled && status !== "ok") {
        status = "not_run";
        code = "cancelled";
      }
      this.rcActive = null;
    }
    await this.finishRestoreCheck(r, projectId, file.fileName, status, code, ctx, started);
  }

  /** Guarda o resultado (no projeto e ao lado do backup), fecha o registro e avisa quando falhou. */
  private async finishRestoreCheck(
    r: BackupRecord,
    projectId: string,
    fileName: string,
    status: "ok" | "failed" | "not_run",
    code: RestoreCheckReasonCode | null,
    ctx: RestoreCheckContext,
    started: number,
  ): Promise<void> {
    const id = projectTargetId(projectId);
    const reason = code ? RESTORE_CHECK_REASONS[code] : null;
    const finishedAt = new Date(this.now()).toISOString();
    const last = this.rcOf(id)?.last;
    if (last && last.recordId === r.id) {
      last.status = status;
      last.finishedAt = finishedAt;
      last.durationMs = Math.max(0, this.now() - started);
      last.engine = ctx.engine;
      last.image = ctx.image;
      last.reasonCode = code;
      last.reason = reason;
      last.checked = status === "ok" ? ctx.checked : null;
      last.databases = ctx.databases.length > 0 ? ctx.databases : null;
    }
    this.restoreCheckStale(id, projectId, r.targetName, status);
    // O resultado fica também ao lado do backup testado.
    const project = await this.opts.projects.get(projectId).catch(() => null);
    if (project && fileName) (this.config.checks[BackupService.checkKey(project.slug, fileName)] ??= {}).restoreCheck = { status, at: finishedAt, reasonCode: code, reason };
    if (status === "ok") {
      // nada a acrescentar: a restauração parou no primeiro erro e a conferência bateu
    } else if (status === "not_run") {
      // não executado (limite do teste, imagem ausente, cancelado...): aviso brando, sem alerta de falha
      r.status = "warning";
      r.warnings.push(reason!);
      for (const s of r.steps) if (s.status === "running") s.status = "done";
    } else {
      r.status = "failed";
      r.error = reason;
      for (const s of r.steps) if (s.status === "running") s.status = "failed";
      this.opts.notify?.({
        kind: "backup_failed",
        key: `restore-check-failed:${id}`,
        title: `Teste de restauração de ${r.targetName} falhou`,
        body: [`Backup ${fileName}. ${reason}`.slice(0, 250)],
        path: `/projects/${projectId}/backups`,
      });
    }
  }

  /**
   * 7 dias sem nenhum "ok" num projeto com o teste ligado (falhou, não executado, cancelado...): um aviso
   * brando, UMA vez; volta a valer depois do próximo "ok".
   */
  private restoreCheckStale(id: string, projectId: string, name: string, status: "ok" | "failed" | "not_run"): void {
    const rc = this.rcOf(id);
    if (!rc) return;
    const nowIso = new Date(this.now()).toISOString();
    if (status === "ok") {
      rc.lastOkAt = nowIso;
      rc.staleNotified = false;
      return;
    }
    if (!this.restoreCheckSettings(id).enabled) return;
    const since = rc.lastOkAt ?? (rc.firstAt ??= nowIso);
    if (rc.staleNotified || this.now() - Date.parse(since) < RESTORE_CHECK_STALE_MS) return;
    rc.staleNotified = true;
    const days = Math.floor((this.now() - Date.parse(since)) / (24 * 3_600_000));
    this.opts.notify?.({
      kind: "backup_stale",
      key: `restore-check-stale:${id}`,
      title: rc.lastOkAt ? `${name}: nenhum teste de restauração ok há ${days} dias` : `${name}: o teste de restauração ainda não passou (${days} dias)`,
      body: ["Veja o motivo do último teste na aba Backups do projeto. Este aviso não se repete até um teste passar."],
      path: `/projects/${projectId}/backups`,
    });
  }

  /** O teste foi cancelado ("Cancelar teste")? Para entre um passo e outro. */
  private stopIfCancelled(): void {
    if (this.rcActive?.cancelled) throw new RestoreCheckStop("cancelled");
  }

  private async restoreCheckBody(r: BackupRecord, projectId: string, file: RestoreCheckFile, ctx: RestoreCheckContext): Promise<void> {
    const id = projectTargetId(projectId);
    const docker = this.opts.docker;
    this.step(r, "Conferir o projeto");
    // Automático: a opção pode ter sido desligada enquanto esperava na fila. O pedido à mão vale mesmo desligada.
    if (file.trigger === "auto" && !this.restoreCheckSettings(id).enabled) throw new RestoreCheckStop("turned_off");
    if (file.incomplete) throw new RestoreCheckStop("backup_incomplete");
    const project = await this.opts.projects.get(projectId);
    if (!project) throw new RestoreCheckStop("turned_off");
    // O projeto NÃO é reservado: o teste não toca em nada dele. Deploy, recriar e a limpeza do Docker seguem
    // normalmente; se um deploy trocar o container do banco no meio, o teste continua com a imagem que já pegou.

    const folder = backupFolderFor({ kind: "project", slug: project.slug });
    // Espaço para ABRIR o backup no disco do painel (o arquivo, baixado se é externo, e os dumps extraídos). O da
    // restauração é medido depois, pelo tamanho dos dumps, no disco do Docker.
    let size = file.sizeBytes;
    if (size === null) {
      size =
        file.source === "local"
          ? ((await stat(path.join(this.backupsDir, folder, file.fileName)).catch(() => null))?.size ?? null)
          : ((await this.pointsFor(folder).catch(() => [] as BackupPoint[])).find((p) => p.fileName === file.fileName)?.sizeBytes ?? null);
    }
    if (size === null) throw new RestoreCheckStop("backup_unreadable");
    try {
      // só o download (cópia externa); o espaço para extrair é medido depois, pelo tamanho dos bancos sem compressão
      await this.ensureSpace(size, file.source === "remote" ? 1.5 : 0);
    } catch {
      throw new RestoreCheckStop("no_space");
    }
    const signal = this.rcActive?.abort.signal;

    // Restos de um teste anterior que caiu no meio (só os containers do teste).
    await this.sweepSandboxes({ own: true });
    this.stopIfCancelled();

    const staging = await this.tempDir("teste-restauracao");
    try {
      let opened: { content: string; manifest: Manifest; archive: string; password: string | null };
      try {
        // abrir já testa o .7z inteiro (CRC de cada arquivo, inclusive volumes); só o manifesto e os dumps saem no disco
        opened = await this.openBackup(r, staging, folder, "project", file.fileName, file.source, null, ["manifesto.json", "bancos"], {
          signal,
          // antes de extrair: o tamanho SEM compressão do manifesto e de bancos/ (listagem do 7-Zip), com folga
          beforeExtract: async (archive, password) => {
            const entries = await this.opts.archiver.list(archive, password, signal);
            const bytes = entries.filter((e) => e.path === "manifesto.json" || e.path.startsWith("bancos/")).reduce((a, e) => a + e.size, 0);
            try {
              await this.ensureSpace(bytes, 1.5);
            } catch {
              throw new RestoreCheckStop("no_space");
            }
          },
        });
      } catch (err) {
        this.stopIfCancelled();
        if (err instanceof RestoreCheckStop) throw err;
        throw new RestoreCheckStop(err instanceof NoPassword ? "no_password" : "backup_unreadable");
      }
      this.stopIfCancelled();
      const { content, manifest } = opened;
      const dbItems = manifest.items.filter((i) => i.type === "database" && i.engine !== undefined && firstRestorable([{ engine: i.engine } as DetectedDatabase]));
      const tarItems = manifest.items.filter((i) => i.file && (i.type === "mount" || i.type === "extra" || i.type === "source" || (i.type === "database" && i.engine === "redis")));
      if (dbItems.length === 0 && tarItems.length === 0) throw new RestoreCheckStop("nothing_to_check");

      let checked = { tables: 0, rows: null as number | null, files: 0 };
      let anyRows = false;
      let rowsUnknown = false;
      // TODOS os bancos do backup, um serviço por vez (cada um no seu container descartável).
      for (const item of dbItems) {
        try {
          await checkManifestFiles({ ...manifest, items: [item] }, content);
        } catch {
          throw new RestoreCheckStop("backup_unreadable");
        }
        const engine = item.engine as SandboxEngine;
        const service = item.service ?? "banco";
        ctx.engine ??= engine;
        // checkManifestFiles acima já recusou uma compressão desconhecida
        const compression = dumpCompressionOf(item.compression);
        const dumps: Array<SandboxDump & { rawBytes?: number }> =
          engine === "postgres"
            ? (item.databases ?? []).map((d) => ({ file: path.join(content, d.file), name: d.name, rawBytes: d.rawBytes }))
            : [{ file: path.join(content, item.file ?? ""), name: null, rawBytes: item.rawBytes }];
        const push = (list: ValidatedDatabase[]) => ctx.databases.push(...list.map((d) => ({ service, engine, ...d })));
        if (dumps.length === 0) {
          ctx.databases.push({ service, engine, name: null, status: "empty", tables: 0, rows: null });
          continue;
        }
        // o espaço da restauração vem do tamanho dos dumps SEM compressão (num .zst, a estimativa pelo manifesto)
        let dumpBytes = 0;
        for (const d of dumps) dumpBytes += await dumpRawSize(d.file, compression, d.rawBytes);

        // A MESMA imagem que o banco do projeto roda (o id dela), lida agora; o painel nunca baixa imagem para o teste.
        const container = (await docker.projectContainers(project.slug).catch(() => [] as ProjectContainer[])).find((c) => c.service === item.service);
        const inspected = container ? (await docker.inspect([container.id]).catch(() => []))[0] : undefined;
        const image = inspected?.Image ?? inspected?.Config.Image ?? null;
        if (!image) throw new RestoreCheckStop("image_unavailable");
        ctx.image ??= inspected?.Config.Image ?? image;
        this.step(r, `Restaurar ${service} numa cópia descartável (${inspected?.Config.Image ?? image})`);
        let result: { tables: number; rows: number | null; databases: ValidatedDatabase[] };
        try {
          result = await validateInSandbox({
            docker,
            engine,
            image,
            dumps: dumps.map((d) => ({ file: d.file, name: d.name })),
            compression,
            globalsFile: engine === "postgres" && item.globalsFile ? path.join(content, item.globalsFile) : null,
            id: randomBytes(8).toString("hex"),
            projectId,
            timeoutMs: this.restoreCheckTimeoutMs(),
            startTimeoutMs: this.opts.restoreCheckStartTimeoutMs ?? RESTORE_CHECK_LIMITS.startMinutes * 60_000,
            pollMs: this.opts.readyDelayMs ?? 2000,
            limits: { memoryMb: RESTORE_CHECK_LIMITS.memoryMb, cpus: RESTORE_CHECK_LIMITS.cpus, pids: RESTORE_CHECK_LIMITS.pids },
            // o banco restaurado ocupa o volume anônimo do container (disco do Docker): ~3x o dump, com folga
            spaceBytes: dumpBytes * 3 + 256 * 1024 * 1024,
            fallbackSpace: () => this.ensureSpace(dumpBytes, 3),
            cancelled: () => this.rcActive?.cancelled === true,
            register: (name) => this.registerSandbox(name),
            forget: (name) => this.forgetSandbox(name),
            now: this.now,
          });
        } catch (err) {
          const code = err instanceof RestoreValidationError ? err.code : "restore_failed";
          if (err instanceof RestoreValidationError) push(err.databases);
          if (code === "empty_database") continue; // este serviço não tem tabelas; os outros ainda contam
          throw new RestoreCheckStop(code, RESTORE_CHECK_NOT_RUN.has(code) ? "not_run" : "failed");
        }
        push(result.databases);
        checked.tables += result.tables;
        if (result.rows === null) rowsUnknown = true;
        else {
          anyRows = true;
          checked.rows = (checked.rows ?? 0) + result.rows;
        }
        this.step(r, result.rows === null ? `Conferido ${service}: ${result.tables} tabela(s)` : `Conferido ${service}: ${result.tables} tabela(s) e ${result.rows} linha(s)`);
      }
      if (rowsUnknown && !anyRows) checked.rows = null;
      const testedDb = ctx.databases.some((d) => d.status === "ok");
      // há banco, mas nenhum tem tabelas: diz quais (sem isso o "não executado" se repetiria sem explicação)
      if (dbItems.length > 0 && !testedDb && tarItems.length === 0) throw new RestoreCheckStop("empty_database");

      if (tarItems.length > 0) {
        // Volumes, pastas, código e o Redis: nada é restaurado; cada .tar é lido de dentro do .7z, sem ir para o disco.
        this.step(r, `Conferir ${tarItems.length} arquivo(s) de volumes, pastas e código`);
        for (const item of tarItems) {
          this.stopIfCancelled();
          const f = item.file!;
          if (!MANIFEST_FILE.test(f) || f.split("/").some((seg) => seg === "." || seg === "..")) throw new RestoreCheckStop("backup_unreadable", "failed");
          try {
            await this.opts.archiver.listTar(opened.archive, opened.password, f, signal);
          } catch {
            this.stopIfCancelled();
            throw new RestoreCheckStop("volume_check_failed", "failed");
          }
        }
        checked = { ...checked, files: tarItems.length };
      }
      ctx.checked = checked;
    } finally {
      await rm(staging, { recursive: true, force: true });
    }
  }

  // -------------------------------------------------------------------------
  // Agenda, atraso e lembrete
  // -------------------------------------------------------------------------

  async tick(): Promise<void> {
    await this.ensureLoaded();
    const now = this.now();
    if (this.config.restoreHold && now - Date.parse(this.config.restoreHold.since) > RESTORE_HOLD_MS) {
      this.config.restoreHold = null;
      await this.persistQuiet({ config: true });
    }
    const projects = await this.opts.projects.list();
    const ids = ["panel", "email", ...projects.map((p) => projectTargetId(p.id))];
    for (const id of ids) {
      const t = this.target(id);
      if (!t.enabled) continue;
      const project = id.startsWith("project:") ? projects.find((p) => projectTargetId(p.id) === id)! : null;
      if (project && !project.lastDeployAt) continue;
      if (id === "email" && !(this.emailAvailable ?? (await this.mailAvailable()))) continue;
      // Em pausa só não agenda: o aviso de "sem backup externo há N dias" abaixo continua valendo.
      const paused = this.holdReason(id, project?.createdAt) !== null;
      const slot = currentSlot(now, t.frequencyHours, this.hour);
      if (!paused && (t.lastSlot === null || slot > t.lastSlot)) {
        t.lastSlot = slot;
        let run = true;
        if (id === "panel") {
          const why = await this.panelFreshOverForeign(projects.length);
          if (why) {
            t.heldReason = why;
            this.log(`Backups: ${why}`);
            // o aviso já dado fica registrado à parte: uma falha de listagem antes não o consome e ele não repete
            if (!t.heldNotified && !why.includes("não foi possível conferir")) {
              t.heldNotified = true;
              this.opts.notify?.({
                kind: "backup_stale",
                key: "backup-panel-held",
                title: "Backup automático do painel em pausa: o armazenamento tem backups de outro servidor",
                body: [why.slice(0, 250)],
                path: "/settings/backups",
              });
            }
            run = false;
          } else {
            delete t.heldReason;
            delete t.heldNotified;
          }
        }
        await this.persistQuiet({ config: true });
        if (run) await this.runNow(id, null).catch((err: unknown) => this.log(`Backups: agendado de ${id} não entrou na fila (${reasonOf(err)}).`));
      }
      // Externo atrasado (2 dias ou 2× a frequência), avisado no máximo 1×/dia.
      const d = this.config.destination;
      if (!d) continue;
      const since = Math.max(Date.parse(d.connectedAt), Date.parse(t.enabledSince));
      const verified = t.lastRemoteVerifiedAt ? Date.parse(t.lastRemoteVerifiedAt) : null;
      const noticed = t.lastStaleNoticeAt ? Date.parse(t.lastStaleNoticeAt) : 0;
      if (isRemoteStale({ lastVerifiedAt: verified, since, now, frequencyHours: t.frequencyHours }) && now - noticed > 24 * HOUR_MS) {
        t.lastStaleNoticeAt = new Date(now).toISOString();
        await this.persistQuiet({ config: true });
        const name = id === "panel" ? "Painel" : id === "email" ? "E-mail" : project!.name;
        const days = Math.floor((now - (verified ?? since)) / (24 * HOUR_MS));
        this.opts.notify?.({
          kind: "backup_stale",
          key: `backup-stale:${id}`,
          title: `${name}: sem backup externo conferido há ${days} dias`,
          body: ["Confira em Configurações → Backups o motivo da última falha."],
          path: "/settings/backups",
        });
      }
    }
    const e = this.config.encryption;
    if (
      e.password &&
      this.config.destination &&
      isReminderDue({
        passwordSetAt: e.passwordSetAt ? Date.parse(e.passwordSetAt) : null,
        lastTestOkAt: e.lastTestOk && e.lastTestAt ? Date.parse(e.lastTestAt) : null,
        lastReminderAt: e.lastReminderAt ? Date.parse(e.lastReminderAt) : null,
        now,
      })
    ) {
      e.lastReminderAt = new Date(now).toISOString();
      await this.persistQuiet({ config: true });
      this.opts.notify?.({
        kind: "backup_reminder",
        key: "backup-reminder",
        title: "Você ainda tem sua senha de backup? Teste aqui",
        body: ['Em Configurações → Backups, clique em "Testar minha senha". Sem ela, ninguém consegue abrir os backups externos.'],
        path: "/settings/backups",
      });
    }
  }

  /**
   * O fuso da VPS mudou (Configurações → Fuso horário): a agenda passa a
   * contar as 03:00 no fuso novo. O horário que acabou de "chegar" no fuso
   * novo conta como atendido — senão trocar de Berlim para São Paulo de
   * manhã dispararia na hora um backup das 03:00 que já passou.
   */
  async timezoneChanged(): Promise<void> {
    await this.ensureLoaded();
    const now = this.now();
    for (const t of Object.values(this.config.targets)) {
      const slot = currentSlot(now, t.frequencyHours, this.hour);
      if (t.lastSlot === null || slot > t.lastSlot) t.lastSlot = slot;
    }
    await this.persistQuiet({ config: true });
  }

  start(intervalMs = 60_000): void {
    if (this.timer) return;
    // As cópias de segurança de restauração valem 7 dias: apaga as velhas na partida e uma vez por dia.
    this.inBackground(this.pruneSafetyCopies());
    this.inBackground(this.sweepAllLeftovers());
    this.pruneTimer = setInterval(() => this.inBackground(this.pruneSafetyCopies()), 24 * 3600_000);
    this.pruneTimer.unref();
    this.timer = setInterval(() => {
      this.inBackground(this.tick().catch((err: unknown) => this.log(`Backups: falha na agenda (${reasonOf(err)}).`)));
    }, intervalMs);
    this.timer.unref();
  }

  stop(): void {
    if (this.pruneTimer) clearInterval(this.pruneTimer);
    this.pruneTimer = null;
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
  }
}

// ---------------------------------------------------------------------------
// LEIA-ME de cada backup
// ---------------------------------------------------------------------------

function readme(m: Manifest): string {
  const lines = [
    `Backup do TWS Panel — ${m.name}`,
    `Feito em ${new Date(m.createdAt).toLocaleString("pt-BR")}`,
    "",
    "Este arquivo abre no 7-Zip (Windows), no Keka (Mac) ou com `7z x` no Linux.",
    "Para restaurar pelo painel: aba Backups do projeto (ou Configurações → Backups) → Restaurar.",
    "",
  ];
  if (m.kind === "panel") {
    lines.push(
      "Conteúdo: o diretório de dados do painel (/data do container tws-panel): contas, projetos",
      "cadastrados, configurações, certificados próprios e as chaves que cifram os segredos.",
      "Restaurar sem o painel: pare o painel, copie estes arquivos para o volume paas_data e suba de novo,",
      "ou rode na VPS: sudo bash scripts/restaurar-painel.sh <arquivo.7z>",
      "",
      "Se o arquivo tem senha (cópia externa cifrada), ele também traz _caddy/caddy-data.tar: os certificados HTTPS",
      "e a conta do Let's Encrypt do Caddy (CHAVES PRIVADAS). A restauração os devolve ao volume paas_caddy_data para",
      "a VPS nova não pedir tudo de novo. A cópia da VPS (sem senha) não leva esses arquivos.",
    );
  } else if (m.kind === "email") {
    lines.push(
      "Conteúdo:",
      "- email/stalwart-data.tar: os dados do Stalwart (caixas, mensagens, pastas, regras, contas e chaves DKIM).",
      "- email/stalwart-etc.tar: a configuração do Stalwart.",
      "- email/webmail.tar: preferências e contatos do webmail (se ele estava ativado).",
      "Restaurar sem o painel: pare o container paas-stalwart e extraia stalwart-data.tar no volume paas_stalwart_data.",
    );
  } else {
    if (backupScopeOf(m) === "database") {
      lines.push(
        "Backup SÓ DO BANCO DE DADOS: este arquivo tem só os dumps dos bancos do projeto. Volumes, pastas adicionadas",
        "e código ficaram de fora (estão nos backups completos, os arquivos sem -banco no nome).",
        "",
      );
    }
    if (m.excludedDatabases && m.excludedDatabases.length > 0) {
      lines.push(
        "Ficaram de fora deste backup, por escolha (desmarcados na aba Backups do projeto):",
        ...m.excludedDatabases.map((x) => `- serviço ${x.service}: ${x.names.join(", ")}`),
        "A restauração pelo painel não toca nesses bancos.",
        "",
      );
    }
    if (m.items.some((i) => i.compression !== undefined)) {
      lines.push(
        "Os dumps dos bancos (.zst) estão comprimidos com o zstd: os comandos abaixo os abrem no caminho (zstd -dc).",
        "Para só abrir o arquivo: zstd -d <arquivo>.zst (pacote zstd no Linux; no Windows, o 7-Zip 24.01 ou mais novo).",
        "Backups feitos antes desta versão do painel têm os dumps sem compressão (.sql e .archive puros).",
        "",
      );
    }
    lines.push("Conteúdo:");
    for (const i of m.items) {
      // dump comprimido: o comando abre pelo zstd e passa adiante; dump puro (backup antigo): o arquivo direto
      const feed = (file: string, cmd: string) => (i.compression ? `zstd -dc ${file} | ${cmd}` : `${cmd} < ${file}`);
      if (i.type === "database" && i.engine === "postgres") {
        for (const db of i.databases ?? []) lines.push(`- ${db.file}: banco "${db.name}" (PostgreSQL, serviço ${i.service}). ${feed(db.file, `psql -U <usuário> -d ${db.name}`)}`);
        if (i.globalsFile) lines.push(`- ${i.globalsFile}: usuários e papéis do PostgreSQL.`);
      } else if (i.type === "database" && i.engine === "redis") {
        lines.push(`- ${i.file}: a pasta /data do Redis (serviço ${i.service}), em .tar.`);
      } else if (i.type === "database") {
        const how =
          i.engine === "mongo" ? (i.compression ? `zstd -dc ${i.file} | mongorestore --archive --drop` : `mongorestore --archive=${i.file} --drop`) : feed(i.file!, "mysql -u root -p");
        const which = i.databaseNames ? ` Bancos: ${i.databaseNames.join(", ")}.` : "";
        lines.push(`- ${i.file}: ${BACKUP_ENGINE_LABELS[i.engine!]} (serviço ${i.service}).${which} ${how}`);
      } else if (i.type === "source") {
        lines.push(`- ${i.file}: o código do projeto (pasta ${i.destination}), em .tar.`);
      } else {
        lines.push(`- ${i.file}: ${i.destination} do serviço ${i.service}, em .tar (tar -xf ${i.file} -C <destino>).`);
      }
    }
  }
  return lines.join("\n") + "\n";
}
