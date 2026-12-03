/**
 * upgrade.ts — a troca do servidor de e-mail da linha 0.11 (`stalwartlabs/mail-server:v0.11.8`) para a 0.15
 * (`stalwartlabs/stalwart:v0.15.5`) nas instalações que já existem. Aqui fica só a parte sem Docker (decisões, scripts
 * e leitura das respostas); quem executa é StalwartManager.upgradeIfNeeded (server.ts) e quem decide quando é o
 * MailService (apps/server).
 *
 * Por que é delicado (conferido no código da tag v0.15.5, crates/migration/src/lib.rs, e num Stalwart real): na
 * primeira partida, a 0.15 reconhece o banco da 0.11 (sem a marca de versão do esquema) e MIGRA tudo sozinha —
 * fila, relatórios, contas e mensagens — antes de abrir as portas. Não há volta: a 0.11 não lê o banco migrado
 * (UPGRADING/v0_12.md: "it is not possible to downgrade the database once it has been migrated"). Por isso, antes de
 * subir a 0.15 pela primeira vez, o painel copia a pasta inteira do Stalwart antigo (dados e configuração) para um
 * volume à parte, confere a cópia e só então troca o container.
 *
 * Regras:
 *  - a cópia só começa se houver espaço livre para ela com folga (senão o disco da VPS inteira enche no meio);
 *  - durante a cópia o Stalwart antigo fica parado (RocksDB não se copia com o servidor gravando); se a cópia falhar,
 *    a cópia parcial é apagada e o antigo volta a rodar como estava;
 *  - a cópia só vale com a marca `COPIA-COMPLETA`, gravada no fim, depois de conferir que origem e cópia têm o mesmo
 *    número de arquivos e o mesmo total de bytes. Rodar de novo com a marca presente não copia outra vez (a cópia é a
 *    do Stalwart ANTIGO; copiar de novo depois da migração gravaria por cima dela dados que a 0.11 não lê);
 *  - sem a marca (tentativa anterior interrompida), a cópia parcial é apagada e refeita do zero.
 */

/** Pasta base do Stalwart na imagem antiga (linha 0.11). Na nova é `/opt/stalwart` (STALWART_BASE_DIR). */
export const STALWART_LEGACY_BASE_DIR = "/opt/stalwart-mail";

/** Arquivo, na raiz do volume da cópia, que só existe quando a cópia terminou e foi conferida. */
export const BACKUP_MARKER = "COPIA-COMPLETA";

/** Pasta, dentro do volume da cópia, com a pasta base inteira do Stalwart antigo (etc/ e data/). */
export const BACKUP_DIR = "stalwart-mail";

/** Volume da cópia do Stalwart antigo, derivado do volume de dados (paas_stalwart_data → paas_stalwart_data_copia_v0_11). */
export function backupVolumeName(dataVolume: string): string {
  return `${dataVolume}_copia_v0_11`;
}

/**
 * O container roda a imagem antiga (repositório `stalwartlabs/mail-server`, com ou sem `docker.io/`)? É ela que guarda
 * os dados no formato da 0.11 e exige a cópia antes da troca.
 */
export function isLegacyStalwartImage(image: string): boolean {
  const repo = image.split("@")[0]!.replace(/:[^/:]*$/, "").replace(/^docker\.io\//, "");
  return repo === "stalwartlabs/mail-server";
}

/** Folga mínima além do tamanho da cópia: 10% dele, e no mínimo 256 MiB (o resto da VPS continua gravando). */
export function spaceNeeded(bytes: number): number {
  return bytes + Math.max(Math.ceil(bytes * 0.1), 256 * 1024 * 1024);
}

/**
 * Script (sh) que mede a pasta de origem e o espaço livre no volume da cópia, SEM parar o Stalwart (montagens só de
 * leitura). Saída: `marca=0|1`, `arquivos=N`, `bytes=N` (só arquivos comuns), `livre=N` (bytes livres no volume da
 * cópia). `$1` = pasta de origem; o volume da cópia fica em /copia.
 */
export const PREFLIGHT_SCRIPT = [
  "set -eu",
  `if [ -f /copia/${BACKUP_MARKER} ]; then echo marca=1; else echo marca=0; fi`,
  'cd "$1"',
  'echo "arquivos=$(find . | wc -l)"',
  "echo \"bytes=$(find . -type f -printf '%s\\n' | awk '{s+=$1} END {printf \"%.0f\", s+0}')\"",
  "echo \"livre=$(df -PB1 /copia | awk 'NR==2 {print $4}')\"",
].join("\n");

/**
 * Script (sh) da cópia, com o Stalwart antigo PARADO: apaga uma cópia parcial de antes, copia a pasta de origem
 * preservando dono, permissões e datas (`cp -a`), confere número de arquivos e total de bytes e só então grava a
 * marca (gravada num arquivo temporário e renomeada: ou existe inteira, ou não existe). Falha em qualquer passo apaga
 * a cópia parcial (não deixa o disco cheio de lixo) e sai com erro. `$1` = pasta de origem; `$2` = imagem antiga.
 * Saída: `origem=<arquivos> <bytes>` e `copia=<arquivos> <bytes>`.
 */
export const COPY_SCRIPT = [
  "set -u",
  `rm -rf /copia/${BACKUP_DIR} /copia/${BACKUP_MARKER} /copia/${BACKUP_MARKER}.tmp`,
  "medir() { ( cd \"$1\" && printf '%s %s' \"$(find . | wc -l)\" \"$(find . -type f -printf '%s\\n' | awk '{s+=$1} END {printf \"%.0f\", s+0}')\" ); }",
  `falhou() { echo "$1" >&2; rm -rf /copia/${BACKUP_DIR} /copia/${BACKUP_MARKER}.tmp; exit 3; }`,
  `mkdir -p /copia/${BACKUP_DIR} || falhou "não consegui criar a pasta da cópia"`,
  `cp -a "$1/." /copia/${BACKUP_DIR}/ || falhou "a cópia falhou (disco cheio ou erro de leitura)"`,
  'origem="$(medir "$1")" || falhou "não consegui medir a origem"',
  `copia="$(medir /copia/${BACKUP_DIR})" || falhou "não consegui medir a cópia"`,
  'echo "origem=$origem"',
  'echo "copia=$copia"',
  '[ "$origem" = "$copia" ] || falhou "a cópia não confere com a origem (origem $origem, cópia $copia)"',
  `printf 'arquivos_bytes=%s\\nimagem=%s\\ndata=%s\\n' "$origem" "$2" "$(date -u +%Y-%m-%dT%H:%M:%SZ)" > /copia/${BACKUP_MARKER}.tmp || falhou "não consegui gravar a marca da cópia"`,
  `mv /copia/${BACKUP_MARKER}.tmp /copia/${BACKUP_MARKER} || falhou "não consegui gravar a marca da cópia"`,
  "sync",
].join("\n");

export interface PreflightResult {
  /** A cópia completa (com a marca) já existe. */
  marker: boolean;
  files: number;
  bytes: number;
  /** Bytes livres no volume da cópia. */
  available: number;
}

function field(stdout: string, name: string): string | null {
  const line = stdout.split("\n").find((l) => l.startsWith(`${name}=`));
  return line === undefined ? null : line.slice(name.length + 1).trim();
}

function count(value: string | null): number | null {
  return value !== null && /^\d+$/.test(value) ? Number(value) : null;
}

/** Lê a saída do PREFLIGHT_SCRIPT; null = saída fora do formato (trata-se como falha, nunca como "pode copiar"). */
export function parsePreflight(stdout: string): PreflightResult | null {
  const marker = field(stdout, "marca");
  const files = count(field(stdout, "arquivos"));
  const bytes = count(field(stdout, "bytes"));
  const available = count(field(stdout, "livre"));
  if ((marker !== "0" && marker !== "1") || files === null || bytes === null || available === null) return null;
  return { marker: marker === "1", files, bytes, available };
}

/** Lê a saída do COPY_SCRIPT: a contagem da origem e da cópia, que precisam ser iguais. null = fora do formato. */
export function parseCopyResult(stdout: string): { files: number; bytes: number } | null {
  const origem = field(stdout, "origem");
  const copia = field(stdout, "copia");
  if (origem === null || copia === null || origem !== copia) return null;
  const m = /^(\d+) (\d+)$/.exec(origem);
  return m ? { files: Number(m[1]), bytes: Number(m[2]) } : null;
}

/** Por que a atualização não aconteceu (o Stalwart antigo continua no ar em todos os casos). */
export type UpgradeBlockReason = "pull_failed" | "inspect_failed" | "no_space" | "copy_failed";

export type StalwartUpgradeOutcome =
  /** O container já roda a imagem fixada (ou nem existe: o start() o cria já na versão nova). */
  | { kind: "current" }
  | { kind: "missing" }
  /** Trocado: container recriado na imagem nova e iniciado (a migração dos dados roda na partida). */
  | { kind: "upgraded"; from: string; backupVolume: string | null; copied: { files: number; bytes: number } | null }
  /** Não trocado; o container antigo segue como estava (rodando, se estava). */
  | { kind: "blocked"; reason: UpgradeBlockReason; detail: string; backupVolume: string };

/** Formata bytes para a mensagem (MiB/GiB com uma casa). */
export function formatBytes(bytes: number): string {
  const mib = bytes / (1024 * 1024);
  return mib >= 1024 ? `${(mib / 1024).toFixed(1)} GiB` : `${mib.toFixed(1)} MiB`;
}

/** Estado da atualização guardado pelo painel (mail.json → stalwartUpgrade). */
export interface StalwartUpgradeRecord {
  state: "done" | UpgradeBlockReason | "start_failed";
  at: string;
  detail: string | null;
  backupVolume: string | null;
  /** Nomes de exibição lidos do Stalwart antigo antes da troca (a migração os perde); some quando reaplicados. */
  displayNames?: Record<string, string>;
}

const ROLLBACK_HINT =
  "Para voltar à versão anterior, siga o roteiro \"Voltar para a versão anterior\" na documentação do e-mail (comoFuncionaSistema/email/atualizar-servidor.json): ele põe de volta a cópia dos dados e a imagem antiga.";

/**
 * Aviso que a página E-mail mostra enquanto a atualização não terminou (null = nada a avisar). Em português simples:
 * o que aconteceu, que o servidor antigo continua no ar e o que fazer.
 */
export function upgradeStatusMessage(record: StalwartUpgradeRecord | null | undefined): string | null {
  if (!record) return null;
  const why = record.detail ? ` Motivo: ${record.detail}` : "";
  switch (record.state) {
    case "done":
      return null;
    case "no_space":
      return `A atualização do servidor de e-mail (para corrigir falhas de segurança da Stalwart) está pendente: falta espaço em disco para guardar antes uma cópia dos dados.${why} O servidor continua na versão anterior, funcionando. Libere espaço; o painel tenta de novo sozinho na próxima sincronização (de hora em hora).`;
    case "pull_failed":
    case "inspect_failed":
      return `A atualização do servidor de e-mail (para corrigir falhas de segurança da Stalwart) está pendente: não deu para preparar a versão nova.${why} O servidor continua na versão anterior, funcionando; o painel tenta de novo na próxima sincronização.`;
    case "copy_failed":
      return `A atualização do servidor de e-mail (para corrigir falhas de segurança da Stalwart) não foi feita: a cópia dos dados, feita antes de atualizar, falhou e foi descartada.${why} O servidor voltou a rodar na versão anterior, com os dados intactos. O painel tenta de novo em algumas horas; para tentar agora, pare e inicie o servidor nesta página.`;
    case "start_failed":
      return `O servidor de e-mail foi trocado para a versão nova, mas não subiu.${why} A cópia dos dados antigos está guardada no volume ${record.backupVolume ?? "da cópia"}. Tente iniciar de novo (a migração dos dados continua de onde parou). ${ROLLBACK_HINT}`;
  }
}

/** Tempo entre tentativas automáticas depois de uma cópia que falhou (cada tentativa para o e-mail por um momento). */
export const COPY_RETRY_MS = 6 * 60 * 60 * 1000;

/**
 * A atualização deve ser tentada agora? Pedido do usuário (iniciar o servidor) sempre tenta. Sozinho: depois de uma
 * cópia que falhou, só passado COPY_RETRY_MS; depois de uma partida que falhou, nunca (precisa de alguém olhar). Os
 * outros bloqueios (espaço, imagem) não param o e-mail e são conferidos de novo a cada sincronização.
 */
export function shouldAttemptUpgrade(record: StalwartUpgradeRecord | null | undefined, now: number, forced: boolean): boolean {
  if (forced || !record) return true;
  if (record.state === "start_failed") return false;
  if (record.state !== "copy_failed") return true;
  const at = Date.parse(record.at);
  return !Number.isFinite(at) || now - at >= COPY_RETRY_MS;
}
