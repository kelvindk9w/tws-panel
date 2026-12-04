/**
 * backups.ts — backups do painel, do e-mail e dos projetos (Configurações →
 * Backups e aba Backups de cada projeto).
 *
 * Princípio combinado com o dono do produto: o código NÃO entra no backup
 * (ele vem do GitHub). Entra só o que não existe em outro lugar: bancos de
 * dados (dump pela ferramenta do próprio banco), volumes e pastas com
 * arquivos dos usuários, o diretório de dados do painel e os dados do
 * servidor de e-mail.
 *
 * Cada backup é um arquivo .7z que abre no 7-Zip/Keka sem o painel. A cópia
 * na VPS fica sem senha; a cópia externa (armazenamento compatível com S3,
 * como o Cloudflare R2) pode ir cifrada com AES-256 e nomes cifrados.
 */

/** Pasta raiz no armazenamento externo. */
export const BACKUP_ROOT_FOLDER = "TWS Panel Backups";

/** A cada quantas horas o backup roda. */
export type BackupFrequencyHours = 24 | 12 | 6;
export const BACKUP_FREQUENCIES: readonly BackupFrequencyHours[] = [24, 12, 6];

/** Hora do primeiro backup do dia, no fuso da VPS (de madrugada). */
export const DEFAULT_BACKUP_HOUR = 3;
/** Cópias guardadas na VPS por item. */
export const DEFAULT_LOCAL_KEEP = 2;
/** Cópias guardadas no armazenamento externo por item. */
export const DEFAULT_REMOTE_KEEP = 5;
export const MAX_BACKUP_KEEP = 60;
/** Tamanho mínimo da senha dos backups. */
export const MIN_BACKUP_PASSWORD_LENGTH = 12;
export const MAX_BACKUP_PASSWORD_LENGTH = 200;
/** De quanto em quanto tempo o painel pergunta se a pessoa ainda tem a senha. */
export const BACKUP_PASSWORD_REMINDER_DAYS = 90;

/** O que pode ter backup. */
export type BackupTargetKind = "panel" | "email" | "project";

/**
 * Identificador de um item: "panel", "email" ou "project:<id do projeto>".
 */
export type BackupTargetId = string;

/** Pasta do item no armazenamento (e na VPS). */
export function backupFolderFor(target: { kind: "panel" } | { kind: "email" } | { kind: "project"; slug: string }): string {
  if (target.kind === "panel") return "_painel";
  if (target.kind === "email") return "_email";
  return target.slug;
}

function pad(n: number): string {
  return String(n).padStart(2, "0");
}

/** "AAAA-MM-DD_HH-MM" no horário local (o fuso da VPS). */
export function backupFileStamp(d: Date): string {
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}_${pad(d.getHours())}-${pad(d.getMinutes())}`;
}

// ---------------------------------------------------------------------------
// Escopo do backup: completo (o padrão) ou só os bancos de dados
// ---------------------------------------------------------------------------

/**
 * O que um backup leva:
 *  - full: tudo o que o item tem marcado (bancos, volumes, pastas…) — o padrão;
 *  - database: só os dumps dos bancos de dados do projeto.
 *
 * Registro, manifesto ou nome de arquivo sem a informação (os anteriores a
 * esta opção) valem como `full`.
 */
export type BackupScope = "full" | "database";
export const BACKUP_SCOPES: readonly BackupScope[] = ["full", "database"];
export const DEFAULT_BACKUP_SCOPE: BackupScope = "full";
/** Sufixo do nome do arquivo de um backup só do banco, antes da extensão: `AAAA-MM-DD_HH-MM-banco.7z`. */
export const BACKUP_DATABASE_FILE_SUFFIX = "-banco";

export function isBackupScope(value: unknown): value is BackupScope {
  return value === "full" || value === "database";
}

/**
 * Escopo de um registro (BackupRecord) ou de um manifesto (manifesto.json).
 * Sem o campo (registro ou manifesto antigo) ou com um valor que esta versão
 * não conhece: `full`.
 */
export function backupScopeOf(source: { scope?: unknown } | null | undefined): BackupScope {
  const scope = source?.scope;
  return isBackupScope(scope) ? scope : DEFAULT_BACKUP_SCOPE;
}

// ---------------------------------------------------------------------------
// Nome do arquivo
// ---------------------------------------------------------------------------

/**
 * `AAAA-MM-DD_HH-MM[-N][-banco].7z`: data e hora locais, o número de colisão
 * opcional (2, 3…, quando já existe um arquivo com o mesmo minuto) e o sufixo
 * do backup só do banco. A colisão vem ANTES do `-banco`, para o sufixo do
 * escopo ficar sempre colado na extensão.
 */
const FILE_RE = /^(\d{4})-(\d{2})-(\d{2})_(\d{2})-(\d{2})(?:-(\d{1,3}))?(-banco)?\.7z$/;
/** Maior número de colisão que o nome comporta (três dígitos). */
export const MAX_BACKUP_FILE_SEQ = 999;

/** O que o nome de um arquivo de backup diz. */
export interface ParsedBackupFileName {
  /** Data e hora do nome, no fuso local (o da VPS). */
  stamp: Date;
  /** Número de colisão; 1 quando o nome não tem (o primeiro do minuto). */
  seq: number;
  scope: BackupScope;
}

function daysInMonth(year: number, month: number): number {
  return new Date(Date.UTC(year, month, 0)).getUTCDate();
}

/**
 * Lê um nome gerado pelo painel; null para qualquer outra coisa: outra
 * extensão, caminho, sufixo desconhecido (`-db`, `-BANCO`, `-banco-2`), data
 * ou hora impossível (mês 13, 31 de abril, 24h, minuto 60).
 */
export function parseBackupFileName(name: string): ParsedBackupFileName | null {
  const m = FILE_RE.exec(name);
  if (!m) return null;
  const [year, month, day, hour, minute] = [m[1], m[2], m[3], m[4], m[5]].map(Number) as [number, number, number, number, number];
  if (month < 1 || month > 12 || day < 1 || day > daysInMonth(year, month) || hour > 23 || minute > 59) return null;
  return {
    stamp: new Date(year, month - 1, day, hour, minute),
    seq: m[6] === undefined ? 1 : Number(m[6]),
    scope: m[7] === undefined ? "full" : "database",
  };
}

/** Nome gerado pelo painel (sem barra, sem "..", sempre .7z), de qualquer escopo. */
export function isValidBackupFileName(name: string): boolean {
  return parseBackupFileName(name) !== null;
}

/** Data de um arquivo de backup pelo nome; null se não for um nome do painel. */
export function parseBackupFileStamp(name: string): Date | null {
  return parseBackupFileName(name)?.stamp ?? null;
}

/** Escopo de um arquivo pelo nome (`-banco` = só o banco); null se não for um nome do painel. */
export function backupScopeFromFileName(name: string): BackupScope | null {
  return parseBackupFileName(name)?.scope ?? null;
}

/** Carimbo exato de backupFileStamp, sem número de colisão nem sufixo. */
const STAMP_RE = /^\d{4}-\d{2}-\d{2}_\d{2}-\d{2}$/;

/**
 * Monta o nome do arquivo: `stamp` vem de backupFileStamp (só
 * `AAAA-MM-DD_HH-MM`, nada depois); `seq` 1 (padrão) não leva número, 2 a 999
 * levam `-N`. Lança RangeError para um carimbo ou número que não formariam um
 * nome válido, ou cujo nome não seria lido de volta com o mesmo escopo e o
 * mesmo número (um carimbo com `-banco` ou `-2` embutido, por exemplo).
 */
export function backupFileName(stamp: string, scope: BackupScope = DEFAULT_BACKUP_SCOPE, seq = 1): string {
  if (!Number.isInteger(seq) || seq < 1 || seq > MAX_BACKUP_FILE_SEQ) throw new RangeError(`Número de colisão inválido no nome do backup: ${seq}`);
  if (!isBackupScope(scope)) throw new RangeError(`Escopo inválido no nome do backup: ${JSON.stringify(scope)}`);
  const name = `${stamp}${seq === 1 ? "" : `-${seq}`}${scope === "database" ? BACKUP_DATABASE_FILE_SUFFIX : ""}.7z`;
  const parsed = STAMP_RE.test(stamp) ? parseBackupFileName(name) : null;
  if (!parsed || parsed.scope !== scope || parsed.seq !== seq) throw new RangeError(`Carimbo inválido no nome do backup: ${JSON.stringify(stamp)}`);
  return name;
}

/**
 * Ordena do mais antigo ao mais novo. O nome tem a hora LOCAL (que muda com o
 * fuso da VPS) e o número de colisão (`-2`) ordena ANTES do original como
 * texto, então o nome sozinho não serve: manda a data UTC que o painel
 * registrou (`when`); sem ela, a data do nome; no empate, o número de colisão
 * (sem número = 1); por fim, o próprio nome. Mesma regra do `orderBackups`
 * do serviço, lendo o número de colisão também nos nomes com `-banco`.
 */
export function orderBackupFiles(names: readonly string[], when: (name: string) => number | null): string[] {
  const time = (n: string): number => when(n) ?? parseBackupFileStamp(n)?.getTime() ?? 0;
  const seq = (n: string): number => parseBackupFileName(n)?.seq ?? 1;
  return [...names].sort((a, b) => time(a) - time(b) || seq(a) - seq(b) || (a < b ? -1 : a > b ? 1 : 0));
}

// ---------------------------------------------------------------------------
// Retenção: as N mais novas de CADA escopo
// ---------------------------------------------------------------------------

/**
 * O que a retenção apaga numa lista (`files` do mais antigo ao mais novo):
 * as cópias além das `keep` mais novas, MENOS a última cópia completa se
 * nenhuma das que ficam for completa (cópias incompletas seguidas nunca
 * levam embora a última completa). `protect` (o arquivo recém-criado) nunca
 * é apagado. Mesma regra do `retentionVictims` do serviço, sem olhar o escopo.
 */
export function backupRetentionVictims(files: readonly string[], keep: number, isComplete: (file: string) => boolean, protect?: string): string[] {
  const victims = files.slice(0, Math.max(0, files.length - keep));
  const candidates = (list: string[]): string[] => list.filter((f) => f !== protect);
  if (files.slice(victims.length).some(isComplete)) return candidates(victims);
  const lastComplete = [...victims].reverse().find(isComplete);
  return candidates(lastComplete ? victims.filter((f) => f !== lastComplete) : victims);
}

/**
 * Retenção contando cada escopo à parte: `keep` backups completos E `keep`
 * backups só do banco. Um backup só do banco nunca faz apagar um completo
 * (e vice-versa). O escopo sai do nome do arquivo (`-banco`); nome que não
 * é de backup do painel não conta e nunca é apagado. Numa lista só de
 * backups completos o resultado é igual ao de backupRetentionVictims.
 */
export function scopedRetentionVictims(files: readonly string[], keep: number, isComplete: (file: string) => boolean, protect?: string): string[] {
  const victims = new Set<string>();
  for (const scope of BACKUP_SCOPES) {
    const group = files.filter((f) => backupScopeFromFileName(f) === scope);
    for (const f of backupRetentionVictims(group, keep, isComplete, protect)) victims.add(f);
  }
  return files.filter((f) => victims.has(f));
}

/** Limites de cópias de um item (os mesmos de BackupTargetSettings). */
export interface BackupRetentionLimits {
  localKeep: number;
  remoteKeep: number;
}

export interface BackupRetentionInput extends BackupRetentionLimits {
  /** Cópias na VPS, do mais antigo ao mais novo (ver orderBackupFiles). */
  local: readonly string[];
  /** Cópias no armazenamento externo, do mais antigo ao mais novo. */
  remote: readonly string[];
  /** A cópia está completa (sem a marca de incompleta). Sem informação = completa. */
  isComplete: (where: BackupCopyWhere, file: string) => boolean;
  /** Arquivo recém-criado: nunca é apagado. */
  protect?: string;
}

/** O que apagar na VPS e fora, cada escopo contado à parte. */
export function planBackupRetention(input: BackupRetentionInput): Record<BackupCopyWhere, string[]> {
  return {
    local: scopedRetentionVictims(input.local, input.localKeep, (f) => input.isComplete("local", f), input.protect),
    remote: scopedRetentionVictims(input.remote, input.remoteKeep, (f) => input.isComplete("remote", f), input.protect),
  };
}

// ---------------------------------------------------------------------------
// Progresso por bytes (barra com taxa e previsão de término)
// ---------------------------------------------------------------------------

/** Fases com bytes para medir: dump dos bancos, compactação, envio e conferência da cópia externa. */
export type BackupProgressPhase = "dump" | "compress" | "upload" | "verify";
export const BACKUP_PROGRESS_PHASES: readonly BackupProgressPhase[] = ["dump", "compress", "upload", "verify"];

/** Progresso da fase atual de um backup (o que a tela mostra). */
export interface BackupProgress {
  phase: BackupProgressPhase;
  /** Bytes feitos na fase. */
  bytesDone: number;
  /** Total da fase; null = desconhecido. */
  bytesTotal: number | null;
  /** O total é uma estimativa (ex.: tamanho do banco antes do dump) e pode ser ultrapassado. */
  totalEstimated: boolean;
  /** Taxa em bytes por segundo (média móvel exponencial); null = ainda sem amostra. */
  bytesPerSecond: number | null;
  /** Segundos que faltam; null = sem previsão (pouca amostra, total desconhecido, taxa zero). */
  etaSeconds: number | null;
}

/** Só há previsão depois deste tempo de amostra na fase. */
export const BACKUP_PROGRESS_MIN_SAMPLE_MS = 5_000;
/** Meia-vida da média móvel: uma amostra de 10 s atrás pesa metade de uma de agora. */
export const BACKUP_PROGRESS_HALF_LIFE_MS = 10_000;

/** Uma leitura do medidor de bytes. */
export interface BackupProgressSample {
  phase: BackupProgressPhase;
  bytesDone: number;
  /** null, 0, negativo ou não numérico = desconhecido. */
  bytesTotal: number | null;
  totalEstimated: boolean;
  /** Relógio em milissegundos (Date.now() ou o relógio do teste). */
  atMs: number;
}

/** Estado da taxa entre uma leitura e outra (o serviço guarda e devolve a cada leitura). */
export interface BackupProgressMeter {
  phase: BackupProgressPhase;
  phaseStartedAtMs: number;
  lastAtMs: number;
  lastBytes: number;
  bytesPerSecond: number | null;
}

export interface BackupProgressOptions {
  minSampleMs?: number;
  halfLifeMs?: number;
}

function cleanBytes(n: number | null | undefined): number {
  return typeof n === "number" && Number.isFinite(n) && n > 0 ? n : 0;
}

function cleanTotal(n: number | null | undefined): number | null {
  return typeof n === "number" && Number.isFinite(n) && n > 0 ? n : null;
}

/**
 * Próxima leitura: atualiza a taxa (média móvel exponencial com peso pelo
 * tempo entre as leituras) e calcula a previsão. Fase nova (ou primeira
 * leitura) zera a taxa. Relógio parado ou voltando não mexe no medidor (os
 * bytes entram na leitura seguinte); bytes voltando (a fase recomeçou) não
 * mexem na taxa, e a contagem segue do valor novo.
 * A previsão só sai com pelo mínimo de amostra na fase, taxa positiva e
 * total conhecido; nunca é negativa nem infinita. Total estimado já
 * ultrapassado: sem previsão (a estimativa errou).
 */
export function nextBackupProgress(
  meter: BackupProgressMeter | null,
  sample: BackupProgressSample,
  options: BackupProgressOptions = {},
): { meter: BackupProgressMeter; progress: BackupProgress } {
  const minSampleMs = options.minSampleMs ?? BACKUP_PROGRESS_MIN_SAMPLE_MS;
  const halfLifeMs = options.halfLifeMs ?? BACKUP_PROGRESS_HALF_LIFE_MS;
  const at = Number.isFinite(sample.atMs) ? sample.atMs : (meter?.lastAtMs ?? 0);
  const bytesDone = cleanBytes(sample.bytesDone);
  const bytesTotal = cleanTotal(sample.bytesTotal);

  let next: BackupProgressMeter;
  if (!meter || meter.phase !== sample.phase) {
    next = { phase: sample.phase, phaseStartedAtMs: at, lastAtMs: at, lastBytes: bytesDone, bytesPerSecond: null };
  } else {
    const dt = at - meter.lastAtMs;
    const delta = bytesDone - meter.lastBytes;
    if (dt <= 0) {
      next = meter;
    } else if (delta < 0) {
      next = { ...meter, lastAtMs: at, lastBytes: bytesDone };
    } else {
      const instant = (delta * 1000) / dt;
      const alpha = 1 - Math.exp((-dt * Math.LN2) / halfLifeMs);
      const rate = meter.bytesPerSecond === null ? instant : meter.bytesPerSecond + alpha * (instant - meter.bytesPerSecond);
      next = { ...meter, lastAtMs: at, lastBytes: bytesDone, bytesPerSecond: Number.isFinite(rate) ? rate : meter.bytesPerSecond };
    }
  }

  let etaSeconds: number | null = null;
  const rate = next.bytesPerSecond;
  if (bytesTotal !== null && rate !== null && rate > 0 && at - next.phaseStartedAtMs >= minSampleMs) {
    const remaining = bytesTotal - bytesDone;
    if (remaining <= 0) etaSeconds = sample.totalEstimated && remaining < 0 ? null : 0;
    else {
      const eta = Math.ceil(remaining / rate);
      etaSeconds = Number.isFinite(eta) ? eta : null;
    }
  }

  return {
    meter: next,
    progress: {
      phase: sample.phase,
      bytesDone,
      bytesTotal,
      totalEstimated: bytesTotal !== null && sample.totalEstimated,
      bytesPerSecond: rate,
      etaSeconds,
    },
  };
}

/** Fração feita (0 a 1) para a barra; null com total desconhecido. Total estimado ultrapassado fica em 1. */
export function backupProgressFraction(progress: Pick<BackupProgress, "bytesDone" | "bytesTotal">): number | null {
  const total = cleanTotal(progress.bytesTotal);
  if (total === null) return null;
  return Math.min(1, cleanBytes(progress.bytesDone) / total);
}

/** Quantas horas para trás os backups guardados alcançam. */
export function backupCoverageHours(frequencyHours: number, keep: number): number {
  return Math.max(0, frequencyHours * keep);
}

/** "os últimos 5 dias", "as últimas 12 horas"… para a frase "seus backups cobrem …". */
export function formatBackupCoverage(hours: number): string {
  if (hours <= 0) return "nenhum período";
  if (hours === 1) return "a última 1 hora";
  if (hours <= 24 || (hours < 48 && hours % 24 !== 0)) return `as últimas ${hours} horas`;
  const days = Math.floor(hours / 24);
  const rest = hours % 24;
  return rest === 0 ? `os últimos ${days} dias` : `os últimos ${days} dias e ${rest} horas`;
}

// ---------------------------------------------------------------------------
// Senha dos backups
// ---------------------------------------------------------------------------

export interface BackupPasswordStrength {
  /** 0 (muito fraca) a 4 (forte). */
  score: 0 | 1 | 2 | 3 | 4;
  label: "Curta demais" | "Fraca" | "Razoável" | "Boa" | "Forte";
  /** Pode ser usada: tem o tamanho mínimo e não é óbvia. */
  ok: boolean;
}

/**
 * Estimativa simples (sem dicionário): tamanho, variedade de caracteres e
 * penalidade para repetição e sequência. Serve para orientar enquanto a
 * pessoa digita; quem decide o mínimo é o tamanho.
 */
export function backupPasswordStrength(password: string): BackupPasswordStrength {
  if (password.length < MIN_BACKUP_PASSWORD_LENGTH) {
    return { score: password.length === 0 ? 0 : 1, label: "Curta demais", ok: false };
  }
  const unique = new Set(password).size;
  let sequential = 0;
  for (let i = 1; i < password.length; i++) {
    const diff = password.charCodeAt(i) - password.charCodeAt(i - 1);
    if (diff === 1 || diff === -1 || diff === 0) sequential++;
  }
  if (unique <= 3 || sequential / (password.length - 1) > 0.6) {
    return { score: 1, label: "Fraca", ok: false };
  }
  let pool = 0;
  if (/[a-z]/.test(password)) pool += 26;
  if (/[A-Z]/.test(password)) pool += 26;
  if (/[0-9]/.test(password)) pool += 10;
  if (/[^a-zA-Z0-9]/.test(password)) pool += 20;
  const bits = Math.log2(pool) * Math.min(password.length, unique * 2);
  if (bits >= 100) return { score: 4, label: "Forte", ok: true };
  if (bits >= 72) return { score: 3, label: "Boa", ok: true };
  return { score: 2, label: "Razoável", ok: true };
}

// ---------------------------------------------------------------------------
// Detecção (aba Backups do projeto)
// ---------------------------------------------------------------------------

export type BackupDatabaseEngine = "postgres" | "mysql" | "mariadb" | "mongo" | "redis";

export const BACKUP_ENGINE_LABELS: Readonly<Record<BackupDatabaseEngine, string>> = {
  postgres: "PostgreSQL",
  mysql: "MySQL",
  mariadb: "MariaDB",
  mongo: "MongoDB",
  redis: "Redis",
};

/** Um banco encontrado num serviço do projeto. */
export interface DetectedDatabase {
  /** "db:<serviço>". */
  id: string;
  service: string;
  engine: BackupDatabaseEngine;
  image: string;
  /** Banco e usuário lidos do ambiente do container (nunca a senha). */
  databaseName: string | null;
  user: string | null;
  /** Marcado por padrão (Redis vem desmarcado: costuma ser cache). */
  defaultSelected: boolean;
  /** Como o backup é feito, em uma frase. */
  method: string;
  /** Como o motor foi reconhecido: pela imagem (padrão) ou por outros sinais (variáveis, porta, binário no container). */
  detectedBy?: "image" | "signals" | "probe";
  /** A sonda viu o servidor do banco RODANDO (confiança alta); sem isso, um dump que falha não derruba o backup. */
  serverRunning?: boolean;
  /**
   * Só PostgreSQL e MySQL/MariaDB: os bancos que existem dentro deste servidor, com o tamanho de cada um (lidos
   * na detecção; os de sistema ficam de fora). null = não deu para listar agora (motivo em `databasesError`);
   * ausente = detecção anterior a esta lista (ou motor sem a escolha por banco).
   */
  databases?: DatabaseListEntry[] | null;
  /** Por que a lista de bancos não veio (servidor parado, erro ao consultar). */
  databasesError?: string | null;
}

/** Um banco dentro de um servidor de banco (PostgreSQL, MySQL/MariaDB). */
export interface DatabaseListEntry {
  name: string;
  /** Tamanho em bytes; null = desconhecido (sem permissão para medir). */
  sizeBytes: number | null;
}

/**
 * Bancos deixados de fora do backup, por servidor: "db:<serviço>" → nomes DESMARCADOS. Guarda as exclusões (não
 * as inclusões): um banco criado depois entra sozinho. Ausente/vazio = todos entram (configuração antiga).
 */
export type BackupExcludedDatabases = Record<string, string[]>;

/** Bancos que ficaram de fora de UM backup, por escolha (registro, manifesto e pontos de restauração). */
export interface ExcludedDatabasesOfService {
  service: string;
  names: string[];
}

/** Motores em que dá para escolher banco por banco (os outros são copiados inteiros). */
export const DATABASE_CHOICE_ENGINES: readonly BackupDatabaseEngine[] = ["postgres", "mysql", "mariadb"];

export function allowsDatabaseChoice(engine: BackupDatabaseEngine): boolean {
  return DATABASE_CHOICE_ENGINES.includes(engine);
}

/** No máximo quantos bancos desmarcados por servidor (e servidores com exclusão) o painel aceita guardar. */
export const MAX_EXCLUDED_DATABASES = 500;
export const MAX_EXCLUDED_DATABASE_SERVICES = 50;
/** Nome de banco aceito numa exclusão (PostgreSQL: 63 bytes; MySQL: 64 caracteres; com folga). */
export const MAX_DATABASE_NAME_LENGTH = 128;

/** Nome de banco que pode ser guardado numa exclusão: texto de 1 a 128 caracteres, sem caractere nulo. */
export function isValidDatabaseName(name: unknown): name is string {
  return typeof name === "string" && name.length > 0 && name.length <= MAX_DATABASE_NAME_LENGTH && !name.includes("\0");
}

/** Os bancos da lista que entram no backup (os não desmarcados), na ordem da lista. */
export function includedDatabaseNames(list: readonly DatabaseListEntry[], excluded: readonly string[] | undefined): string[] {
  const out = new Set(excluded ?? []);
  return list.map((d) => d.name).filter((n) => !out.has(n));
}

/**
 * Todos os bancos (conhecidos) do servidor estão desmarcados: o servidor fica fora do backup, como se estivesse
 * desmarcado. Lista desconhecida ou vazia = não (quem decide é a lista lida na hora do backup).
 */
export function allDatabasesExcluded(db: Pick<DetectedDatabase, "engine" | "databases">, excluded: readonly string[] | undefined): boolean {
  if (!allowsDatabaseChoice(db.engine) || !db.databases || db.databases.length === 0) return false;
  return includedDatabaseNames(db.databases, excluded).length === 0;
}

/** Um volume nomeado ou pasta montada de um serviço. */
export interface DetectedMount {
  /** "mnt:<serviço>:<destino>". */
  id: string;
  service: string;
  type: "volume" | "bind";
  /** Nome do volume (volume) ou caminho no servidor (bind). */
  source: string;
  /** Caminho dentro do container. */
  destination: string;
  sizeBytes: number | null;
  /** Já entra pelo dump do banco: não é oferecido. */
  coveredByDump: boolean;
  /** Montagem de um arquivo só (geralmente configuração do repositório). */
  isFile: boolean;
  defaultSelected: boolean;
  /** Por que veio (ou não) marcado. */
  reason: string;
  /**
   * Parece a pasta de dados de um banco (PostgreSQL, MySQL/MariaDB, MongoDB) num serviço que o painel não
   * reconheceu como banco. Copiar essa pasta com o banco ligado NÃO é um backup confiável: vem desmarcada e,
   * se a pessoa marcar, o backup sai como incompleto (não vale como backup de banco).
   */
  suspectedDatabase?: BackupDatabaseEngine;
}

/** Arquivos gravados fora de volume num container (somem a cada deploy). */
export interface UnsavedWrites {
  service: string;
  count: number;
  /** Alguns caminhos de exemplo. */
  samples: string[];
}

/** Pasta que o painel não detectou, adicionada à mão. */
export interface ExtraBackupFolder {
  id: string;
  service: string;
  path: string;
}

export interface ProjectBackupDetection {
  detectedAt: string;
  databases: DetectedDatabase[];
  mounts: DetectedMount[];
  unsavedWrites: UnsavedWrites[];
  /** O código não vem do GitHub (envio/pasta do servidor): oferecemos a pasta do código. */
  sourceFolder: { path: string; sizeBytes: number | null } | null;
  /** O que não deu para conferir (container parado, Docker fora). */
  error: string | null;
}

// ---------------------------------------------------------------------------
// Situação (GET /api/backups)
// ---------------------------------------------------------------------------

export type BackupProvider = "r2" | "s3";

export interface BackupDestinationInfo {
  type: "s3";
  provider: BackupProvider;
  endpoint: string;
  region: string;
  bucket: string;
  /** Só o fim da chave de acesso, para conferir qual está em uso. */
  accessKeyHint: string;
  connectedAt: string;
  testedAt: string | null;
}

export interface BackupEncryptionInfo {
  /** Cifrar a cópia externa (vem ligado). */
  enabled: boolean;
  passwordSet: boolean;
  passwordSetAt: string | null;
  /** A pessoa marcou "Guardei a senha em lugar seguro". */
  acknowledgedAt: string | null;
  lastTestAt: string | null;
  lastTestOk: boolean | null;
}

/**
 * `cancelled` = alguém pediu "Cancelar backup" (na fila ou rodando). Não é falha: não dispara `backup_failed`, não
 * entra nas contagens de falha e não faz a agenda rodar de novo na hora.
 */
export type BackupRunStatus = "queued" | "running" | "success" | "warning" | "failed" | "cancelled";
/** `cancelled` = a cópia externa foi cancelada junto com o backup (a da VPS, se já tinha sido salva, ficou). */
export type BackupRemoteState = "none" | "uploading" | "uploaded" | "verified" | "failed" | "skipped" | "cancelled";

/**
 * Em que etapa está um backup (o que o "Cancelar backup" interrompe e o que acontece com o que já foi feito):
 *  - queued: na fila (sai da fila; nada foi feito);
 *  - waiting_deploy: esperando o deploy do projeto terminar (para de esperar);
 *  - checks: conferências e espaço em disco (para entre um passo e outro);
 *  - dump: dump dos bancos (o processo no container também é interrompido; o banco não muda);
 *  - files: cópia de volumes, pastas, código ou do diretório do painel;
 *  - email_stopped: cópia do e-mail com o servidor parado (a cópia para; ele é religado sempre);
 *  - compress_local: montando a cópia da VPS (nada novo entra na VPS; as cópias antigas ficam);
 *  - local_saved: a cópia da VPS já foi salva (ela fica; a externa não é feita);
 *  - compress_remote: montando a cópia externa cifrada (ela é apagada; a da VPS fica);
 *  - upload: enviando ao armazenamento externo (o envio é interrompido e descartado; a da VPS fica);
 *  - remote_verify: conferindo a cópia externa (ela fica como "enviada, não conferida"; a da VPS fica);
 *  - remote_cleanup: apagando as cópias externas antigas: ponto sem volta, o cancelamento é ignorado.
 */
export const BACKUP_STAGES = [
  "queued",
  "waiting_deploy",
  "checks",
  "dump",
  "files",
  "email_stopped",
  "compress_local",
  "local_saved",
  "compress_remote",
  "upload",
  "remote_verify",
  "remote_cleanup",
] as const;
export type BackupStage = (typeof BACKUP_STAGES)[number];

/** Um backup cancelado (ou com o cancelamento pedido e ainda parando). */
export interface BackupCancelInfo {
  /** Quando foi pedido. */
  at: string;
  /** Quem pediu (usuário da sessão ou nome do token). */
  by: string;
  /** Etapa em que estava quando o pedido chegou. */
  stage: BackupStage;
  /** A cópia da VPS já tinha sido salva e ficou (cancelou só a externa). */
  localKept: boolean;
}

/**
 * Dá para cancelar este registro agora? Só backup (não restauração, conferência nem teste de restauração), na fila ou
 * rodando, sem um cancelamento já pedido e fora do ponto sem volta (apagar as cópias externas antigas).
 */
export function backupCancellable(record: Pick<BackupRecord, "operation" | "status" | "stage" | "cancel">): boolean {
  if (record.operation !== "backup" || record.cancel) return false;
  if (record.status === "queued") return true;
  return record.status === "running" && record.stage !== "remote_cleanup";
}

export interface BackupRunStep {
  label: string;
  status: "pending" | "running" | "done" | "failed" | "skipped";
}

/** Qual cópia de um backup: a da VPS ou a do armazenamento externo. */
export type BackupCopyWhere = "local" | "remote";

/**
 * Resultado da conferência de uma cópia ("Conferir"):
 *  - ok: íntegra (tamanho, hash quando conhecido e `7z t`);
 *  - failed: não abriu, hash ou tamanho diferente, ou sem senha quando deveria ter;
 *  - missing: a cópia não existe mais (a retenção apagou);
 *  - needs_password: não abre com a senha guardada; falta a senha da época.
 */
export type BackupCheckStatus = "ok" | "failed" | "missing" | "needs_password";

export interface BackupCheckResult {
  status: BackupCheckStatus;
  at: string;
  reason: string | null;
}

/** Uma cópia dentro de uma conferência (um item da fila de "Conferir todos"). */
export interface BackupVerifyItem {
  target: BackupTargetId;
  targetName: string;
  fileName: string;
  where: BackupCopyWhere;
  status: BackupCheckStatus | "pending" | "running";
  reason: string | null;
}

export interface BackupVerifySummary {
  ok: number;
  failed: number;
  missing: number;
  needsPassword: number;
}

/** "Conferir" (um backup) ou "Conferir todos" (de um item ou de tudo). */
export interface BackupVerifyRequest {
  /** Sem nome = todos os backups do item (ou de tudo, em /api/backups/verify). */
  fileName?: string;
  /** Qual cópia; padrão as duas. */
  where?: BackupCopyWhere | "both";
  /** Senha da época, quando a guardada não abre a cópia externa. Nunca é guardada. */
  password?: string;
}

/** Item especial das conferências gerais. */
export const BACKUP_ALL_TARGETS = "all";

/** Um backup, uma restauração ou uma conferência (histórico). */
export interface BackupRecord {
  id: string;
  /** Item; "all" numa conferência de todos os backups. */
  target: BackupTargetId;
  targetName: string;
  operation: "backup" | "restore" | "verify" | "restore_check";
  trigger: "schedule" | "manual";
  status: BackupRunStatus;
  queuedAt: string;
  startedAt: string | null;
  finishedAt: string | null;
  fileName: string | null;
  sizeBytes: number | null;
  /** Cópia na VPS. */
  local: boolean;
  remote: BackupRemoteState;
  remoteEncrypted: boolean;
  remoteDetail: string | null;
  steps: BackupRunStep[];
  warnings: string[];
  error: string | null;
  /** Backup: a cópia da VPS ainda existe (preenchido na situação). */
  localExists?: boolean;
  /** Backup: última conferência da cópia da VPS. */
  localCheck?: BackupCheckResult | null;
  /** Backup: última conferência da cópia externa (a automática, depois do envio, conta). */
  remoteCheck?: BackupCheckResult | null;
  /** Conferência: cada cópia e o resumo. */
  verify?: { items: BackupVerifyItem[]; summary: BackupVerifySummary };
  /** Backup: resultado do teste de restauração deste arquivo (null/ausente = não testado). */
  restoreCheck?: BackupRestoreCheckMark | null;
  /** Backup: o que ele leva. Ausente (registros anteriores a esta opção) = completo; leia com backupScopeOf. */
  scope?: BackupScope;
  /** Backup em andamento: progresso por bytes da fase atual (ausente/null = sem medição). */
  progress?: BackupProgress | null;
  /** Backup na fila ou rodando: a etapa atual (o "Cancelar backup" diz o que acontece nela). Some no fim. */
  stage?: BackupStage | null;
  /** Backup com "Cancelar backup" pedido: quem, quando, em que etapa e se a cópia da VPS ficou. */
  cancel?: BackupCancelInfo | null;
  /**
   * Backup: bancos que ficaram de fora POR ESCOLHA (desmarcados). Não é backup incompleto: não alerta e não muda a
   * retenção. Ausente = nenhum (ou registro anterior a esta opção).
   */
  excludedDatabases?: ExcludedDatabasesOfService[];
}

export interface BackupTargetSettings {
  enabled: boolean;
  frequencyHours: BackupFrequencyHours;
  localKeep: number;
  remoteKeep: number;
}

export interface BackupTargetStatus extends BackupTargetSettings {
  id: BackupTargetId;
  kind: BackupTargetKind;
  name: string;
  /** Pasta no armazenamento (e na VPS). */
  folder: string;
  lastBackup: BackupRecord | null;
  lastSuccessAt: string | null;
  lastRemoteVerifiedAt: string | null;
  nextRunAt: string | null;
  /** E-mail: o servidor de e-mail existe nesta instalação. */
  available: boolean;
  /**
   * Só projetos: true = segue o "Padrão dos projetos" (Configurações →
   * Backups) e muda junto com ele; false = configuração própria.
   */
  followsDefaults?: boolean;
  /**
   * Por que o backup automático deste item está em pausa (texto para a tela);
   * ausente/null = a agenda está valendo. Hoje: logo depois de restaurar o
   * painel de outro servidor, ou painel recém-instalado que não deve
   * sobrescrever os backups de outro servidor.
   */
  pausedReason?: string | null;
  /** Só projetos: resumo do teste de restauração (selo em Configurações → Backups). */
  restoreCheck?: { enabled: boolean; last: RestoreCheckResult | null };
}

export interface BackupsStatus {
  destination: BackupDestinationInfo | null;
  encryption: BackupEncryptionInfo;
  targets: BackupTargetStatus[];
  /** "Padrão dos projetos": com o que um projeto novo nasce. */
  projectDefaults: BackupTargetSettings;
  running: BackupRecord | null;
  queued: BackupRecord[];
  history: BackupRecord[];
  /** Fuso da VPS, ex.: "UTC-03:00". */
  timezone: string;
  /** Nome do fuso da VPS, ex.: "America/Sao_Paulo" (Configurações → Fuso horário). */
  timezoneName?: string;
  backupHour: number;
  /** O 7-Zip está instalado no container do painel. */
  archiverAvailable: boolean;
  /** Onde ficam as cópias na VPS. */
  localPath: string;
}

/** Aba Backups do projeto. */
export interface ProjectBackupView {
  target: BackupTargetStatus;
  detection: ProjectBackupDetection | null;
  /** Escolha da pessoa por item (ausente = o padrão de cada um). */
  choices: Record<string, boolean>;
  /** Bancos desmarcados de cada servidor (ausente = nenhum: todos entram). */
  excludedDatabases: BackupExcludedDatabases;
  extraFolders: ExtraBackupFolder[];
  history: BackupRecord[];
  destinationConnected: boolean;
  /** "Validar o backup restaurando numa cópia descartável". */
  restoreCheck: RestoreCheckView;
}

// ---------------------------------------------------------------------------
// Teste de restauração (valida o backup restaurando numa cópia descartável)
// ---------------------------------------------------------------------------

export const RESTORE_CHECK_FREQUENCIES = ["each", "daily", "weekly"] as const;
/** each = após cada backup; daily/weekly = no máximo uma vez por dia/semana. */
export type RestoreCheckFrequency = (typeof RESTORE_CHECK_FREQUENCIES)[number];
export type RestoreCheckStatus = "ok" | "failed" | "not_run" | "running";

/**
 * Padrão de um projeto que nunca mexeu na opção: LIGADO, no máximo uma vez
 * por dia. Um teste por vez (a fila dos backups), com memória e CPU limitadas,
 * cabe numa VPS pequena com vários projetos; quem quiser desliga por projeto.
 */
export const RESTORE_CHECK_DEFAULT: Readonly<{ enabled: boolean; frequency: RestoreCheckFrequency }> = { enabled: true, frequency: "daily" };

/** Limites do container descartável do teste (iguais para todos os projetos). */
export const RESTORE_CHECK_LIMITS = {
  /** Memória (e memória + swap) do container, em MB. */
  memoryMb: 1024,
  /** CPUs. */
  cpus: 1,
  /** Processos. */
  pids: 512,
  /** Prazo para o banco do container ficar pronto, em minutos. */
  startMinutes: 3,
  /** Prazo da restauração, em minutos. */
  restoreMinutes: 30,
} as const;

/**
 * Por que o teste não rodou, ou falhou, em um código estável (a tela traduz;
 * `reason` é o mesmo texto em português, com o detalhe curto).
 */
export type RestoreCheckReasonCode =
  | "turned_off"
  | "nothing_to_check"
  | "project_busy"
  | "image_unavailable"
  | "sandbox_failed"
  | "no_backup"
  | "backup_incomplete"
  | "no_password"
  | "ambiguous_database"
  | "empty_database"
  | "no_space"
  | "timeout"
  | "panel_restarted"
  | "restart_before_start"
  | "cleanup_failed"
  | "unsafe_dump"
  | "restore_failed"
  | "sanity_failed"
  | "volume_check_failed"
  | "backup_unreadable"
  | "cancelled"
  | "memory_limit";

/** Um banco do backup no teste: restaurado e conferido, sem nenhuma tabela (não há o que provar) ou o que falhou. */
export interface RestoreCheckDatabaseResult {
  /** Serviço do compose. */
  service: string;
  engine: BackupDatabaseEngine;
  /** Nome do banco (PostgreSQL: um por dump); null = o dump leva todos os bancos do servidor (MySQL, MariaDB, MongoDB). */
  name: string | null;
  status: "ok" | "empty" | "failed";
  tables: number;
  /** Linhas (ou documentos) conferidas; null quando o motor não permite comparar com o dump. */
  rows: number | null;
}

export interface RestoreCheckSettings {
  enabled: boolean;
  frequency: RestoreCheckFrequency;
}

export interface RestoreCheckResult {
  status: RestoreCheckStatus;
  trigger: "auto" | "manual";
  startedAt: string;
  finishedAt: string | null;
  durationMs: number | null;
  /** Backup usado (nome do arquivo). */
  backupFileName: string | null;
  /** Motor do banco restaurado (null = o backup não tinha banco: só os arquivos foram conferidos). */
  engine?: BackupDatabaseEngine | null;
  /** Imagem do container descartável (a mesma do banco do projeto). */
  image?: string | null;
  reasonCode: RestoreCheckReasonCode | null;
  /** Motivo curto em português, sem dados do banco. */
  reason: string | null;
  /**
   * O que a conferência encontrou (só números). tables: tabelas (ou coleções do MongoDB) restauradas;
   * rows: linhas (ou documentos) conferidas, null quando o motor não permite comparar com o dump;
   * files: arquivos .tar de volumes, pastas e código listados sem erro. Só quando o resultado é ok.
   */
  checked: { tables: number; rows: number | null; files?: number } | null;
  /** Cada banco do backup e o que aconteceu com ele (null/ausente = nenhum banco chegou a ser testado). */
  databases?: RestoreCheckDatabaseResult[] | null;
  /** Registro de histórico desta execução. */
  recordId: string | null;
}

/** Resultado do teste de restauração de UM backup (aparece ao lado dele no histórico). */
export interface BackupRestoreCheckMark {
  status: Exclude<RestoreCheckStatus, "running">;
  at: string;
  reasonCode: RestoreCheckReasonCode | null;
  reason: string | null;
}

/** Por que a opção não está disponível no projeto (a tela traduz; `unavailableReason` é o texto em português). */
export type RestoreCheckUnavailableCode = "undetected";

export interface RestoreCheckView {
  /** Configuração em vigor (a guardada, ou o padrão RESTORE_CHECK_DEFAULT). */
  settings: RestoreCheckSettings;
  /** true = a pessoa nunca mexeu na opção: vale o padrão. */
  isDefault: boolean;
  last: RestoreCheckResult | null;
  /** Não dá para usar a opção neste projeto (motivo); null = disponível. */
  unavailableReason: string | null;
  unavailableCode: RestoreCheckUnavailableCode | null;
  /** Motor do banco que o backup leva (null = sem banco: o teste confere só os arquivos). */
  engine: BackupDatabaseEngine | null;
  /** Motores de todos os bancos restauráveis marcados (o teste restaura todos, um por vez). */
  engines: BackupDatabaseEngine[];
  limits: { memoryMb: number; cpus: number; restoreMinutes: number };
}

export interface RestoreCheckSettingsRequest {
  enabled: boolean;
  frequency?: RestoreCheckFrequency;
}

/** Um backup disponível para restaurar. */
export interface BackupPoint {
  fileName: string;
  at: string;
  sizeBytes: number | null;
  local: boolean;
  remote: boolean;
  /** O que o backup leva, pelo nome do arquivo (`-banco` = só o banco). O servidor sempre preenche; ausente = completo. */
  scope?: BackupScope;
  /**
   * Bancos que ficaram de fora deste backup por escolha, quando o painel sabe (backup feito ou restaurado por
   * ele). Ausente = nenhum ou desconhecido (cópia de outro servidor): a restauração diz ao ler o manifesto.
   */
  excludedDatabases?: ExcludedDatabasesOfService[];
}

/** "Restaurar de outro servidor": o que existe no armazenamento. */
export interface BackupCatalog {
  panel: BackupPoint[];
  email: BackupPoint[];
  projects: Array<{ folder: string; projectId: string | null; projectName: string | null; points: BackupPoint[] }>;
}

// ---------------------------------------------------------------------------
// Pedidos
// ---------------------------------------------------------------------------

export interface BackupDestinationRequest {
  provider: BackupProvider;
  endpoint: string;
  region: string;
  bucket: string;
  accessKeyId: string;
  /** Vazio ao editar = manter a chave secreta guardada. */
  secretAccessKey?: string;
}

export interface BackupPasswordRequest {
  password: string;
  acknowledged: boolean;
}

export interface BackupTargetSettingsRequest {
  enabled?: boolean;
  frequencyHours?: BackupFrequencyHours;
  localKeep?: number;
  remoteKeep?: number;
  choices?: Record<string, boolean>;
  /** Por servidor ("db:<serviço>"): a lista enviada SUBSTITUI a guardada; lista vazia = todos entram. */
  excludedDatabases?: BackupExcludedDatabases;
  extraFolders?: Array<{ service: string; path: string }>;
}

/** "Fazer backup agora" / "Só o banco". */
export interface BackupRunRequest {
  scope?: BackupScope;
  /**
   * Bancos desmarcados SÓ PARA ESTA EXECUÇÃO, por servidor: a lista enviada vale no lugar da guardada para aquele
   * servidor; servidor ausente = a escolha guardada. A configuração salva não muda.
   */
  excludedDatabases?: BackupExcludedDatabases;
}

/** "Padrão dos projetos" (só frequência, cópias e ligado/desligado). */
export interface BackupDefaultsRequest {
  enabled?: boolean;
  frequencyHours?: BackupFrequencyHours;
  localKeep?: number;
  remoteKeep?: number;
}

/** "Aplicar também nestes projetos". */
export interface BackupApplyDefaultsRequest {
  projectIds: string[];
}

export interface BackupApplyDefaultsResult {
  applied: Array<{ id: string; name: string }>;
  /** Ids que não são de nenhum projeto. */
  missing: string[];
}

export interface BackupRestoreRequest {
  fileName: string;
  source: "local" | "remote";
  /** O nome do item digitado pela pessoa (confirmação). */
  confirm: string;
  /** Projeto sem containers (VPS nova): publica do GitHub antes de restaurar. */
  redeploy?: boolean;
  /** Restaurar um PROJETO sobrescreve o banco atual: exige a senha de login e, com 2FA, o código (nunca guardados nem auditados). */
  currentPassword?: string;
  code?: string;
}

// ---------------------------------------------------------------------------
// Kit de recuperação
// ---------------------------------------------------------------------------

export interface RecoveryKitInput {
  password: string;
  generatedAt: Date;
  destination: { provider: BackupProvider; endpoint: string; bucket: string } | null;
  /** Onde ficam as cópias na VPS (caminho no servidor). */
  localPath: string;
}

/** Arquivo .txt com a senha, onde os backups ficam e como restaurar. */
export function buildRecoveryKit(input: RecoveryKitInput): string {
  const d = input.destination;
  const where = d
    ? d.provider === "r2"
      ? `Cloudflare R2 — bucket "${d.bucket}" (${d.endpoint})`
      : `armazenamento compatível com S3 — bucket "${d.bucket}" (${d.endpoint})`
    : "armazenamento externo ainda não conectado";
  const lines = [
    "TWS Panel — kit de recuperação dos backups",
    `Gerado em ${input.generatedAt.toLocaleString("pt-BR")}`,
    "",
    "GUARDE ESTE ARQUIVO EM LUGAR SEGURO (gerenciador de senhas, pendrive guardado ou impresso).",
    "Sem esta senha, ninguém, nem a TWS, consegue abrir seus backups externos.",
    "Quem tiver esta senha e acesso ao seu armazenamento consegue abri-los.",
    "",
    "SENHA DOS BACKUPS",
    `  ${input.password}`,
    "",
    "Se você trocar a senha no painel, os backups novos usam a nova e os antigos continuam com esta.",
    "",
    "O QUE ESTE KIT NÃO TEM",
    "- As chaves de acesso ao armazenamento (Access Key ID e Secret Access Key). Elas NÃO estão neste arquivo, de propósito:",
    "  quem tem o kit e as chaves chega aos seus backups. Guarde-as à parte, num gerenciador de senhas.",
    "- Numa VPS nova você precisa das DUAS coisas: a senha acima e as chaves de acesso. Sem as chaves não dá para baixar nada.",
    "- Perdeu as chaves? Crie um token novo para o mesmo bucket no provedor (no Cloudflare: R2 → Manage API tokens).",
    "  Os arquivos já guardados continuam legíveis com o token novo.",
    "",
    "ONDE OS BACKUPS FICAM",
    `- Cópia externa (com a senha acima): ${where}`,
    `  - ${BACKUP_ROOT_FOLDER}/_painel/  o painel (contas, projetos cadastrados, configurações e chaves)`,
    `  - ${BACKUP_ROOT_FOLDER}/_email/   o e-mail (caixas, mensagens, contas, regras e chaves DKIM)`,
    `  - ${BACKUP_ROOT_FOLDER}/<projeto>/  bancos de dados e arquivos de cada projeto`,
    "  - Cada arquivo tem o nome AAAA-MM-DD_HH-MM.7z (data e hora do backup no horário da VPS).",
    "    O backup só do banco de dados de um projeto termina em -banco: AAAA-MM-DD_HH-MM-banco.7z (só os dumps dos bancos,",
    "    sem volumes nem pastas). Dois backups no mesmo minuto ganham um número: AAAA-MM-DD_HH-MM-2.7z, AAAA-MM-DD_HH-MM-2-banco.7z.",
    `- Cópia na VPS (sem senha, as mais recentes): ${input.localPath}`,
    "",
    "RESTAURAR COM O PAINEL",
    "1. Projeto: abra o projeto → aba Backups → Restaurar, escolha a data e confirme digitando o nome do projeto.",
    "2. Painel ou e-mail: Configurações → Backups → Restaurar.",
    "",
    "RESTAURAR NUMA VPS NOVA",
    "1. Instale o TWS Panel na VPS nova (scripts/install.sh) e conclua o assistente de instalação.",
    "2. Em Configurações → Backups, clique em Restaurar de outro servidor.",
    "3. Informe o mesmo armazenamento: o endpoint e o bucket estão acima; as chaves de acesso você guardou à parte (não estão neste kit).",
    "   Depois informe esta senha. As chaves que você digitar na VPS nova continuam valendo depois de restaurar o painel.",
    "4. Restaure primeiro o painel. Ele reinicia; entre de novo com o usuário e a senha do painel antigo.",
    "5. Depois restaure cada projeto, marcando a publicação antes (o painel publica o projeto: do GitHub, ou a partir do código que estava no backup, nos projetos de upload e de pasta do servidor; depois põe os dados de volta) e o e-mail.",
    "6. Aponte o DNS (registros A, MX e o PTR no provedor) para o IP da VPS nova.",
    "",
    "RESTAURAR SEM O PAINEL",
    "1. Baixe o arquivo .7z do armazenamento (no Cloudflare: R2 → seu bucket → o arquivo → Download).",
    "2. Abra com o 7-Zip (Windows, 7-zip.org) ou o Keka (Mac). Ele pede a senha acima.",
    "   No Linux: 7z x AAAA-MM-DD_HH-MM.7z   (ou 7zz x …)",
    "3. Dentro há um LEIA-ME.txt explicando cada arquivo:",
    "   - bancos/: os dumps dos bancos comprimidos com o zstd (.sql.zst ou .archive.zst).",
    "     Para só abrir um: zstd -d <arquivo>.zst (pacote zstd no Linux; no Windows, o 7-Zip 24.01 ou mais novo).",
    "     Backups feitos antes da compressão têm os dumps puros (.sql ou .archive): use os comandos sem o zstd -dc.",
    "   - volumes/ e pastas/: arquivos .tar com o conteúdo de cada pasta.",
    "4. PostgreSQL: zstd -dc bancos/<serviço>/<banco>.sql.zst | psql -U <usuário> -d <banco>",
    "   MySQL/MariaDB: zstd -dc bancos/<serviço>.sql.zst | mysql -u root -p",
    "   MongoDB: zstd -dc bancos/<serviço>.archive.zst | mongorestore --archive --drop",
    "   Dump puro (backup antigo): psql -U <usuário> -d <banco> < bancos/<serviço>/<banco>.sql (e assim com os outros).",
    "   Pastas: tar -xf volumes/<nome>.tar -C <pasta de destino>",
    "5. Painel: o conteúdo do arquivo é o diretório de dados (/data do container tws-panel).",
    "   Na VPS: sudo bash scripts/restaurar-painel.sh <arquivo.7z>",
    "",
  ];
  return lines.join("\n");
}
