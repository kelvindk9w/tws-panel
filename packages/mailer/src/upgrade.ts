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
 *  - a cópia só vale com a marca `COPIA-COMPLETA`, gravada no fim (depois de os dados irem para o disco), depois de
 *    conferir que origem e cópia têm o mesmo número de arquivos, o mesmo total de bytes e a mesma assinatura (nome,
 *    tamanho e data de cada arquivo). A marca guarda essa medição;
 *  - rodar de novo (tentativa interrompida, ou nova troca depois do roteiro de volta) sempre para o servidor antigo e
 *    mede a origem de novo: a cópia guardada só é aproveitada se a marca e a própria pasta da cópia batem com os dados
 *    de agora. Não batem (a 0.11 recebeu e-mail depois da cópia, cópia parcial, marca sem pasta) → a cópia guardada é
 *    apagada e refeita do zero. Nunca se migra sem uma cópia igual aos dados do momento da troca.
 */

/** Pasta base do Stalwart na imagem antiga (linha 0.11). Na nova é `/opt/stalwart` (STALWART_BASE_DIR). */
export const STALWART_LEGACY_BASE_DIR = "/opt/stalwart-mail";

/** Arquivo, na raiz do volume da cópia, que só existe quando a cópia terminou, foi conferida e está no disco. */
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

/**
 * O config.toml é o da linha 0.11 (dados em /opt/stalwart-mail/data)? Um backup do e-mail feito com o container ainda na
 * v0.11 traz esse arquivo junto com os dados no formato dela: restaurados, a v0.15 os migra na primeira partida.
 */
export function isLegacyStalwartConfig(configToml: string): boolean {
  return /^\s*path\s*=\s*"\/opt\/stalwart-mail\/data\/?"/m.test(configToml);
}

/** Folga mínima além do tamanho da cópia: 10% dele, e no mínimo 256 MiB (o resto da VPS continua gravando). */
export function spaceNeeded(bytes: number): number {
  return bytes + Math.max(Math.ceil(bytes * 0.1), 256 * 1024 * 1024);
}

/** Soma, em bytes, do tamanho dos arquivos comuns da pasta atual (sh). */
const SUM_BYTES = "find . -type f -printf '%s\\n' | awk '{s+=$1} END {printf \"%.0f\", s+0}'";

/**
 * Script (sh) que mede a pasta de origem e o espaço livre no volume da cópia, SEM parar o Stalwart (montagens só de
 * leitura). Saída: `existente=N` (bytes de uma cópia guardada antes: a recópia a apaga antes de copiar, então esse
 * espaço conta como livre), `arquivos=N`, `bytes=N` (só arquivos comuns) e `livre=N` (bytes livres no volume da
 * cópia). `$1` = pasta de origem; o volume da cópia fica em /copia.
 */
export const PREFLIGHT_SCRIPT = [
  "set -eu",
  `if [ -d /copia/${BACKUP_DIR} ]; then echo "existente=$(cd /copia/${BACKUP_DIR} && ${SUM_BYTES})"; else echo existente=0; fi`,
  'cd "$1"',
  'echo "arquivos=$(find . | wc -l)"',
  `echo "bytes=$(${SUM_BYTES})"`,
  "echo \"livre=$(df -PB1 /copia | awk 'NR==2 {print $4}')\"",
].join("\n");

/**
 * Script (sh) da cópia, com o Stalwart antigo PARADO. `$1` = pasta de origem; `$2` = imagem antiga.
 *  1. mede a origem: número de arquivos e total de bytes (`arquivos_bytes`) e a assinatura (sha256 da lista de nome,
 *     tamanho e data de cada arquivo; `cp -a` preserva as datas);
 *  2. cópia guardada com marca: só é aproveitada se a medição gravada na marca E a medição da pasta da cópia batem com
 *     a da origem de agora (saída `reaproveitada=1`). Senão (dados mudaram depois da cópia, pasta incompleta), recopia;
 *  3. apaga a cópia guardada (pasta, marca e marca temporária), copia preservando dono, permissões e datas e confere;
 *  4. `sync` (os dados da cópia no disco) e só então grava a marca num arquivo temporário, renomeia (ou existe inteira,
 *     ou não existe) e `sync` de novo.
 * Falha em qualquer passo apaga a cópia, a marca e a temporária (sem lixo no disco, sem marca de uma cópia que não
 * está lá) e sai com erro. Saída: `origem=<arquivos> <bytes>` e `copia=<arquivos> <bytes>`.
 */
export const COPY_SCRIPT = [
  "set -u",
  `medir() { ( cd "$1" && printf '%s %s' "$(find . | wc -l)" "$(${SUM_BYTES})" ); }`,
  "assinar() { ( cd \"$1\" && find . -type f -printf '%P %s %T@\\n' | LC_ALL=C sort | sha256sum | cut -d' ' -f1 ); }",
  `falhou() { echo "$1" >&2; rm -rf /copia/${BACKUP_DIR} /copia/${BACKUP_MARKER} /copia/${BACKUP_MARKER}.tmp; exit 3; }`,
  'origem="$(medir "$1")" || falhou "não consegui medir a origem"',
  'assinatura="$(assinar "$1")" || falhou "não consegui medir a origem"',
  `if [ -f /copia/${BACKUP_MARKER} ] && [ -d /copia/${BACKUP_DIR} ]; then`,
  `  marcada="$(sed -n 's/^arquivos_bytes=//p' /copia/${BACKUP_MARKER}) $(sed -n 's/^assinatura=//p' /copia/${BACKUP_MARKER})"`,
  `  guardada="$(medir /copia/${BACKUP_DIR}) $(assinar /copia/${BACKUP_DIR})"`,
  '  if [ "$marcada" = "$origem $assinatura" ] && [ "$guardada" = "$origem $assinatura" ]; then',
  '    echo "reaproveitada=1"; echo "origem=$origem"; echo "copia=$origem"; exit 0',
  "  fi",
  '  echo "a cópia guardada não é igual aos dados de agora; copio de novo" >&2',
  "fi",
  `rm -rf /copia/${BACKUP_DIR} /copia/${BACKUP_MARKER} /copia/${BACKUP_MARKER}.tmp || falhou "não consegui apagar a cópia anterior"`,
  `mkdir -p /copia/${BACKUP_DIR} || falhou "não consegui criar a pasta da cópia"`,
  `cp -a "$1/." /copia/${BACKUP_DIR}/ || falhou "a cópia falhou (disco cheio ou erro de leitura)"`,
  `copia="$(medir /copia/${BACKUP_DIR})" || falhou "não consegui medir a cópia"`,
  'echo "origem=$origem"',
  'echo "copia=$copia"',
  '[ "$origem" = "$copia" ] || falhou "a cópia não confere com a origem (origem $origem, cópia $copia)"',
  `[ "$(assinar /copia/${BACKUP_DIR})" = "$assinatura" ] || falhou "a cópia não confere com a origem (nomes, tamanhos ou datas diferentes)"`,
  'sync || falhou "não consegui gravar a cópia no disco"',
  `printf 'arquivos_bytes=%s\\nassinatura=%s\\nimagem=%s\\ndata=%s\\n' "$origem" "$assinatura" "$2" "$(date -u +%Y-%m-%dT%H:%M:%SZ)" > /copia/${BACKUP_MARKER}.tmp || falhou "não consegui gravar a marca da cópia"`,
  `mv /copia/${BACKUP_MARKER}.tmp /copia/${BACKUP_MARKER} || falhou "não consegui gravar a marca da cópia"`,
  'sync || falhou "não consegui gravar a marca da cópia no disco"',
].join("\n");

export interface PreflightResult {
  files: number;
  bytes: number;
  /** Bytes livres no volume da cópia. */
  available: number;
  /** Bytes de uma cópia guardada antes (apagada antes de copiar de novo, então conta como espaço disponível). */
  existing: number;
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
  const files = count(field(stdout, "arquivos"));
  const bytes = count(field(stdout, "bytes"));
  const available = count(field(stdout, "livre"));
  const existing = count(field(stdout, "existente"));
  if (files === null || bytes === null || available === null || existing === null) return null;
  return { files, bytes, available, existing };
}

/** O que a cópia guardou: a contagem conferida e se era a cópia de antes, aproveitada por ser igual aos dados de agora. */
export interface CopyResult {
  files: number;
  bytes: number;
  reused: boolean;
}

/** Lê a saída do COPY_SCRIPT: a contagem da origem e da cópia, que precisam ser iguais. null = fora do formato. */
export function parseCopyResult(stdout: string): CopyResult | null {
  const origem = field(stdout, "origem");
  const copia = field(stdout, "copia");
  if (origem === null || copia === null || origem !== copia) return null;
  const m = /^(\d+) (\d+)$/.exec(origem);
  return m ? { files: Number(m[1]), bytes: Number(m[2]), reused: field(stdout, "reaproveitada") === "1" } : null;
}

/**
 * Por que a atualização não aconteceu (o Stalwart antigo continua no ar em todos os casos). `swap_failed`: a cópia
 * ficou pronta, mas a troca do container falhou antes de remover o antigo (rede, configuração, remoção); o antigo
 * volta a rodar.
 */
export type UpgradeBlockReason = "pull_failed" | "inspect_failed" | "no_space" | "copy_failed" | "swap_failed";

export type StalwartUpgradeOutcome =
  /** O container já roda a imagem fixada (ou nem existe: o start() o cria já na versão nova). */
  | { kind: "current" }
  | { kind: "missing" }
  /** Trocado: container recriado na imagem nova e iniciado (a migração dos dados roda na partida). */
  | { kind: "upgraded"; from: string; backupVolume: string | null; copied: CopyResult | null }
  /** Não trocado; o container antigo segue como estava (rodando, se estava, ou se a troca anterior o deixou parado). */
  | { kind: "blocked"; reason: UpgradeBlockReason; detail: string; backupVolume: string };

/** Formata bytes para a mensagem (MiB/GiB com uma casa). */
export function formatBytes(bytes: number): string {
  const mib = bytes / (1024 * 1024);
  return mib >= 1024 ? `${(mib / 1024).toFixed(1)} GiB` : `${mib.toFixed(1)} MiB`;
}

/** Estado da atualização guardado pelo painel (mail.json → stalwartUpgrade). */
export interface StalwartUpgradeRecord {
  /**
   * `in_progress`: gravado ANTES de parar o servidor antigo e mantido até a versão nova responder. Se o painel cair no
   * meio (cópia, troca do container, migração), a sincronização seguinte vê este estado e retoma a troca, ou religa a
   * versão anterior se a troca não puder seguir.
   */
  state: "done" | "in_progress" | UpgradeBlockReason | "start_failed";
  at: string;
  detail: string | null;
  backupVolume: string | null;
  /** Nomes de exibição lidos do Stalwart antigo antes da troca (a migração os perde); some quando reaplicados. */
  displayNames?: Record<string, string>;
  /** Troca feita, mas a reconstrução do índice de busca ou o recálculo de cota falhou: a sincronização tenta de novo. */
  maintenancePending?: UpgradeMaintenanceTask[];
  /**
   * Os dados da v0.11 vieram de uma restauração de backup (feito com o container ainda na v0.11), não de uma troca do
   * painel: não há cópia (backupVolume null; o backup restaurado é ela) e a migração roda na próxima partida da versão
   * nova. Sem container, a sincronização não o cria: espera o Iniciar.
   */
  restored?: true;
}

/** Manutenção pedida ao servidor depois da troca: reconstrução do índice de busca e recálculo de cota. */
export type UpgradeMaintenanceTask = "reindex" | "quota";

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
    case "in_progress":
      if (record.restored) {
        return "Os dados do e-mail restaurados vieram de um backup feito na versão anterior do servidor e precisam ser convertidos para a versão nova. Se o servidor estiver parado, clique em Iniciar: ele sobe, converte os dados (alguns minutos, mais quando há muito e-mail guardado) e o painel termina a atualização (nomes de exibição, regras de spam, índice de busca e cota). Se o servidor já estiver ligado, a conversão está em andamento e o painel termina sozinho, mesmo que reinicie no meio.";
      }
      if (record.detail) {
        return `A atualização do servidor de e-mail parou e ele está fora do ar. Motivo: ${record.detail}. O painel não cria a versão nova sem a cópia completa dos dados antigos (ela converteria os dados sem volta); os dados continuam no volume, sem conversão. Para voltar a ter e-mail, siga os passos 2 e 5 do roteiro "Voltar para a versão anterior" na documentação do e-mail (comoFuncionaSistema/email/atualizar-servidor.json): painel na versão anterior e Iniciar.`;
      }
      return "O servidor de e-mail está sendo atualizado para a versão nova (correções de segurança da Stalwart). Enquanto isso ele fica fora do ar: alguns minutos, mais quando há muito e-mail guardado (antes de trocar, o painel copia os dados). Quem enviar mensagem nesse tempo tem o envio repetido pelo próprio servidor de quem enviou. Não é preciso fazer nada; se o painel reiniciar no meio, ele continua sozinho na próxima sincronização.";
    case "no_space":
      return `A atualização do servidor de e-mail (para corrigir falhas de segurança da Stalwart) está pendente: falta espaço em disco para guardar antes uma cópia dos dados.${why} O servidor continua na versão anterior, funcionando. Libere espaço; o painel tenta de novo sozinho na próxima sincronização (de hora em hora).`;
    case "pull_failed":
    case "inspect_failed":
      return `A atualização do servidor de e-mail (para corrigir falhas de segurança da Stalwart) está pendente: não deu para preparar a versão nova.${why} O servidor continua na versão anterior, funcionando; o painel tenta de novo na próxima sincronização.`;
    case "copy_failed":
      return `A atualização do servidor de e-mail (para corrigir falhas de segurança da Stalwart) não foi feita: a cópia dos dados, feita antes de atualizar, falhou e foi descartada.${why} O servidor voltou a rodar na versão anterior, com os dados intactos. O painel tenta de novo em algumas horas; para tentar agora, pare e inicie o servidor nesta página.`;
    case "swap_failed":
      return `A atualização do servidor de e-mail (para corrigir falhas de segurança da Stalwart) não foi feita: a cópia dos dados ficou pronta, mas a troca do container falhou antes de remover o antigo.${why} O servidor voltou a rodar na versão anterior, com os dados intactos. O painel tenta de novo em algumas horas; para tentar agora, pare e inicie o servidor nesta página.`;
    case "start_failed":
      if (record.restored) {
        return `O servidor de e-mail na versão nova não respondeu enquanto convertia os dados restaurados de um backup da versão anterior.${why} Tente iniciar de novo nesta página (a conversão continua de onde parou). O arquivo do backup continua guardado: se for preciso, restaure-o de novo.`;
      }
      return `O servidor de e-mail foi trocado para a versão nova, mas não subiu.${why} A cópia dos dados antigos está guardada no volume ${record.backupVolume ?? "da cópia"}. Tente iniciar de novo (a migração dos dados continua de onde parou). ${ROLLBACK_HINT}`;
  }
}

/**
 * Tempo entre tentativas automáticas depois de uma cópia ou troca que falhou (cada tentativa para o e-mail por um
 * momento).
 */
export const COPY_RETRY_MS = 6 * 60 * 60 * 1000;

/**
 * A atualização deve ser tentada agora? Pedido do usuário (iniciar o servidor) sempre tenta, e uma troca interrompida
 * (`in_progress`) sempre continua. Sozinho: depois de uma cópia ou troca que falhou, só passado COPY_RETRY_MS; depois
 * de uma partida que falhou, nunca (precisa de alguém olhar). Os outros bloqueios (espaço, imagem) não param o e-mail
 * e são conferidos de novo a cada sincronização.
 */
export function shouldAttemptUpgrade(record: StalwartUpgradeRecord | null | undefined, now: number, forced: boolean): boolean {
  if (forced || !record) return true;
  if (record.state === "start_failed") return false;
  if (record.state !== "copy_failed" && record.state !== "swap_failed") return true;
  const at = Date.parse(record.at);
  return !Number.isFinite(at) || now - at >= COPY_RETRY_MS;
}
