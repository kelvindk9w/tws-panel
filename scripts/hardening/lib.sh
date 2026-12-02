#!/usr/bin/env bash
# lib.sh — helpers comuns dos scripts de hardening do painel PaaS.
# Uso: cada script de fase faz `source "$(dirname "$0")/lib.sh"` APÓS `set -euo pipefail`.
#
# Convenções:
#  - Idempotente: re-executar nunca quebra nem duplica configuração.
#  - Backup de todo arquivo antes de alterar: <arquivo>.paas-backup.<TIMESTAMP>;
#    para arquivos de pastas "*.d" (apt.conf.d, sshd_config.d…), a cópia fica em
#    /var/backups/paas/<mesmo caminho> — dentro da pasta, o programa a leria
#    ou reclamaria dela (o apt mostrava "N: Ignoring file" em todo comando).
#  - --dry-run: mostra o que faria sem alterar nada.
#  - --rollback: restaura os backups mais recentes e desfaz o que for seguro desfazer.
#  - Marcadores `:::PAAS_STEP/:::PAAS_OK/...` são parseados pelo executor (packages/security).
#  - `:::PAAS_ROLLBACK_SCHEDULED <id>` é emitido por schedule_rollback SÓ quando
#    uma reversão automática foi mesmo agendada no host (nunca em dry-run). O
#    executor usa esse marcador — e não os argumentos da fase — para saber que
#    existe uma janela de confirmação correndo no alvo.

# shellcheck shell=bash

PAAS_DRY_RUN="${PAAS_DRY_RUN:-0}"
PAAS_BACKUP_TS="$(date +%Y%m%d-%H%M%S)"
PAAS_STATE_DIR="/etc/paas"
PAAS_BACKUP_ROOT="${PAAS_BACKUP_ROOT:-/var/backups/paas}"
PAAS_ROLLBACK_DELAY="${PAAS_ROLLBACK_DELAY:-300}" # 5 min (alinhado a `at now +5 minutes`)

# needrestart: NUNCA reiniciar serviços sozinho no meio de uma fase.
# O needrestart é acionado pelo hook de dpkg em toda instalação/atualização e,
# no modo automático, reinicia os serviços que usam bibliotecas atualizadas —
# o que inclui docker.service e ssh.service. Reiniciar o Docker derruba o
# container do painel e o container auxiliar onde a fase está rodando; o modo
# interativo é igualmente ruim aqui, porque abriria um menu whiptail no meio do
# log da fase. "l" (list only) só relata o que precisaria reiniciar.
# Valores conferidos em needrestart(1) (Ubuntu noble): (l)ist, (i)nteractive, (a)utomatic.
export NEEDRESTART_MODE="${NEEDRESTART_MODE:-l}"

# ---------------------------------------------------------------------------
# Logging / marcadores de progresso
# ---------------------------------------------------------------------------

step()  { echo ":::PAAS_STEP $*"; }
ok()    { echo ":::PAAS_OK $*"; }
skip()  { echo ":::PAAS_SKIP $*"; }
# Sinal de controle (não é um passo): avisa o executor que existe uma reversão
# automática agendada no host, com a janela correndo. Só schedule_rollback emite.
rollback_scheduled() { echo ":::PAAS_ROLLBACK_SCHEDULED $*"; }
info()  { echo "[paas] $*"; }
warn()  { echo "[paas] WARN: $*" >&2; }
die()   { echo ":::PAAS_FAIL $*" >&2; echo "[paas] ERROR: $*" >&2; exit 1; }

# ---------------------------------------------------------------------------
# Execução com suporte a dry-run
# ---------------------------------------------------------------------------

# run <cmd> [args...] — executa comando (sem shell) ou só imprime em dry-run.
run() {
  if [ "$PAAS_DRY_RUN" = "1" ]; then
    echo "[dry-run] $*"
    return 0
  fi
  "$@"
}

# run_sh "<comando shell>" — para pipelines/redirects. Em dry-run só imprime.
run_sh() {
  if [ "$PAAS_DRY_RUN" = "1" ]; then
    echo "[dry-run] sh: $1"
    return 0
  fi
  bash -c "$1"
}

# write_file <dest> — lê stdin e grava em <dest> (com backup prévio). Dry-run: imprime o conteúdo.
write_file() {
  local dest="$1"
  local content
  content="$(cat)"
  if [ "$PAAS_DRY_RUN" = "1" ]; then
    echo "[dry-run] escreveria $dest:"
    echo "$content" | sed 's/^/    | /'
    return 0
  fi
  backup_file "$dest"
  mkdir -p "$(dirname "$dest")"
  printf '%s\n' "$content" > "$dest"
  info "arquivo escrito: $dest"
}

# ---------------------------------------------------------------------------
# Backup / restore
# ---------------------------------------------------------------------------

# backup_base <arquivo> — prefixo das cópias de segurança do arquivo: ao lado
# dele, ou espelhado em $PAAS_BACKUP_ROOT quando ele está numa pasta "*.d".
backup_base() {
  local file="$1" dir
  dir="$(dirname "$file")"
  case "$dir" in
    *.d) echo "${PAAS_BACKUP_ROOT}${dir}/$(basename "$file")" ;;
    *)   echo "$file" ;;
  esac
}

# migrate_dotd_backups — move para $PAAS_BACKUP_ROOT as cópias que versões
# anteriores deixaram DENTRO de pastas "*.d" de /etc. Uma vez por execução,
# nunca em dry-run; o desfazer continua achando cada cópia (latest_backup).
PAAS_BACKUPS_MIGRATED=0
migrate_dotd_backups() {
  [ "$PAAS_DRY_RUN" = "1" ] && return 0
  [ "$PAAS_BACKUPS_MIGRATED" = "1" ] && return 0
  PAAS_BACKUPS_MIGRATED=1
  local old new
  while IFS= read -r old; do
    [ -n "$old" ] || continue
    new="$(backup_base "${old%%.paas-backup.*}").paas-backup.${old##*.paas-backup.}"
    mkdir -p "$(dirname "$new")"
    mv -f "$old" "$new" && info "backup movido para fora da pasta de configuração: $new"
  done < <(find /etc -type f -path '*.d/*' -name '*.paas-backup.*' 2>/dev/null)
}

# latest_backup <arquivo> — caminho da cópia mais recente (vazio se não houver).
latest_backup() {
  local file="$1"
  ls -1t "$(backup_base "$file")".paas-backup.* "${file}".paas-backup.* 2>/dev/null | head -n 1 || true
}

# backup_file <arquivo> — copia para <backup_base>.paas-backup.<TS> (uma vez por execução).
backup_file() {
  local file="$1"
  [ -e "$file" ] || return 0
  local dest
  dest="$(backup_base "$file").paas-backup.${PAAS_BACKUP_TS}"
  if [ "$PAAS_DRY_RUN" = "1" ]; then
    echo "[dry-run] backup: $file -> $dest"
    return 0
  fi
  migrate_dotd_backups
  mkdir -p "$(dirname "$dest")"
  cp -a "$file" "$dest"
  info "backup criado: $dest"
}

# restore_latest_backup <arquivo> — restaura o backup .paas-backup.* mais recente.
restore_latest_backup() {
  local file="$1"
  local latest
  migrate_dotd_backups
  latest="$(latest_backup "$file")"
  if [ -z "$latest" ]; then
    if [ -e "$file" ]; then
      # sem backup: remove o arquivo que nós criamos (ex.: drop-ins novos)
      run rm -f "$file"
      info "sem backup de $file — arquivo removido"
    else
      info "nada a restaurar em $file"
    fi
    return 0
  fi
  if [ "$PAAS_DRY_RUN" = "1" ]; then
    echo "[dry-run] restauraria $latest -> $file"
    return 0
  fi
  cp -a "$latest" "$file"
  info "restaurado: $latest -> $file"
}

# restore_backup_or_keep <arquivo> — para arquivos DO SISTEMA (sshd_config,
# login.defs, issue…): restaura o backup mais recente se houver; SEM backup,
# mantém o arquivo como está. Nunca apaga. restore_latest_backup apaga quando
# não há backup (certo para os arquivos que o painel CRIA), e usada num
# arquivo do sistema que a fase nunca copiou ela removia o /etc/ssh/sshd_config
# — o SSH não subiria no próximo reinício (achado nos testes da fase 02).
restore_backup_or_keep() {
  local file="$1"
  local latest
  migrate_dotd_backups
  latest="$(latest_backup "$file")"
  if [ -z "$latest" ]; then
    info "sem backup de $file — mantido como está"
    return 0
  fi
  if [ "$PAAS_DRY_RUN" = "1" ]; then
    echo "[dry-run] restauraria $latest -> $file"
    return 0
  fi
  cp -a "$latest" "$file"
  info "restaurado: $latest -> $file"
}

# ---------------------------------------------------------------------------
# Serviços (tolerante a ambientes sem systemd, ex.: containers)
# ---------------------------------------------------------------------------

has_systemd() {
  [ -d /run/systemd/system ] && command -v systemctl >/dev/null 2>&1
}

# svc_enable_now <unit> — enable + start, com fallback para `service` ou skip.
svc_enable_now() {
  local unit="$1"
  if [ "$PAAS_DRY_RUN" = "1" ]; then
    echo "[dry-run] habilitaria e iniciaria serviço: $unit"
    return 0
  fi
  if has_systemd; then
    systemctl enable --now "$unit" || warn "falha ao habilitar $unit (continuando)"
  elif command -v service >/dev/null 2>&1; then
    service "$unit" start || warn "sem systemd: não foi possível iniciar $unit (continuando)"
  else
    warn "sem systemd/service: $unit não iniciado"
  fi
}

# svc_reload_or_restart <unit>
svc_reload_or_restart() {
  local unit="$1"
  if [ "$PAAS_DRY_RUN" = "1" ]; then
    echo "[dry-run] recarregaria serviço: $unit"
    return 0
  fi
  if has_systemd; then
    systemctl reload "$unit" 2>/dev/null || systemctl restart "$unit" || warn "falha ao recarregar $unit"
  elif command -v service >/dev/null 2>&1; then
    service "$unit" reload 2>/dev/null || service "$unit" restart || warn "falha ao recarregar $unit"
  else
    warn "sem systemd/service: $unit não recarregado"
  fi
}

# svc_disable_mask <unit> — desabilita e mascara, tolerante a unidade inexistente.
svc_disable_mask() {
  local unit="$1"
  if [ "$PAAS_DRY_RUN" = "1" ]; then
    echo "[dry-run] desabilitaria e mascararia: $unit"
    return 0
  fi
  if has_systemd; then
    systemctl disable --now "$unit" 2>/dev/null || true
    systemctl mask "$unit" 2>/dev/null || true
    info "serviço desabilitado/mascarado: $unit"
  else
    info "sem systemd: nada a fazer para $unit"
  fi
}

# ---------------------------------------------------------------------------
# Portas reais do SSH
# ---------------------------------------------------------------------------
# detect_ssh_ports — imprime, separadas por espaço e sem repetição, as portas
# em que o SSH deste servidor atende de fato. O firewall e o fail2ban
# presumiam a 22: numa VPS com o sshd em 2222, a fase 03 ativava "deny
# incoming" liberando só a 22 e trancava novas conexões (achado 24).
# Fontes, todas somadas (liberar uma porta a mais do SSH é seguro; esquecer
# uma é o que tranca o acesso):
#  1. `sshd -T` — a configuração efetiva (inclui sshd_config.d);
#  2. `ss -tlnp` — portas em que o processo sshd está escutando agora;
#  3. ssh.socket — ativação por socket do systemd (Ubuntu 22.10+), em que
#     quem escuta é o systemd, não o sshd;
#  4. sem nada acima: linhas "Port" dos arquivos de configuração;
#  5. a porta da sessão atual do operador ($SSH_CONNECTION), sempre somada.
# Sem nenhuma porta encontrada, cai para a 22 (padrão do OpenSSH).
detect_ssh_ports() {
  local found=""
  if command -v sshd >/dev/null 2>&1; then
    found="$found $(sshd -T 2>/dev/null | awk '$1 == "port" {print $2}' || true)"
  fi
  if command -v ss >/dev/null 2>&1; then
    found="$found $(ss -H -tlnp 2>/dev/null | awk '/"sshd"/ {n = split($4, a, ":"); print a[n]}' || true)"
  fi
  if has_systemd && systemctl is-active --quiet ssh.socket 2>/dev/null; then
    found="$found $(systemctl show ssh.socket -p Listen --value 2>/dev/null | grep -oE ':[0-9]+ ' | tr -d ': ' || true)"
  fi
  if [ -z "${found//[[:space:]]/}" ]; then
    found="$(cat /etc/ssh/sshd_config /etc/ssh/sshd_config.d/*.conf 2>/dev/null \
      | awk 'tolower($1) == "port" {print $2}' || true)"
  fi
  # 5. A porta da sessão SSH do próprio operador ($SSH_CONNECTION = "ip porta
  #    ip porta-local"): se ele está conectado nela, ela funciona — cobre sshd
  #    parado ou `sshd -T` falhando (ex.: Port num Include fora de sshd_config.d).
  local session_port
  session_port="$(printf '%s' "${SSH_CONNECTION:-}" | awk '{print $4}')"
  case "$session_port" in
    ''|*[!0-9]*) ;;
    *) found="$found $session_port" ;;
  esac
  local ports
  # shellcheck disable=SC2086 # separação por espaço é intencional
  ports="$(printf '%s\n' $found | grep -E '^[0-9]+$' | awk '$1 >= 1 && $1 <= 65535' | sort -un | tr '\n' ' ' || true)"
  ports="${ports% }"
  echo "${ports:-22}"
}

# ---------------------------------------------------------------------------
# Porta do SSH no ssh.socket (fase 02 com --port)
# ---------------------------------------------------------------------------
# ssh_socket_port_write <conf> <marca> <porta> — grava a porta no ssh.socket
# (fase 02 com --port): zera a lista do socket e deixa só <porta>. Um <conf> que
# já existia (do operador, com o mesmo nome) vira cópia de segurança antes, e o
# desfazer o devolve. A <marca> registra que o arquivo agora é do painel.
ssh_socket_port_write() {
  local conf="$1" mark="$2" port="$3"
  if [ "$PAAS_DRY_RUN" = "1" ]; then
    echo "[dry-run] gravaria $conf com ListenStream=$port"
    return 0
  fi
  backup_file "$conf"
  mkdir -p "$(dirname "$conf")" "$(dirname "$mark")"
  printf '[Socket]\nListenStream=\nListenStream=%s\n' "$port" > "$conf"
  touch "$mark"
  info "ssh.socket: porta $port gravada em $conf"
}

# ssh_socket_port_revert <conf> <marca> — desfaz a porta que a fase 02 gravou
# no ssh.socket (<conf>, com --port) e faz o socket voltar a escutar onde a
# configuração restaurada manda. Devolve 0 se desfez algo, 1 se não havia nada
# do painel a desfazer.
#
# Só mexe no <conf> quando a <marca> diz que foi o painel que o gravou, e nunca
# apaga a pasta ssh.socket.d inteira: nela ficam também o override do operador
# (`systemctl edit ssh.socket` grava override.conf) e o addresses.conf que o
# Ubuntu 22.10–23.10 migrou do sshd_config. A versão anterior apagava a pasta
# toda no desfazer e na reversão automática, mesmo quando a fase rodou sem
# --port: o SSH de quem tinha mudado a porta por ali voltava para a 22 no
# próximo reinício — e quem tem a 22 bloqueada no provedor ficava trancado.
#
# Depois de mudar o <conf>: `systemctl daemon-reload` relê os arquivos, mas o
# socket continua escutando nas portas antigas até ser reiniciado (é o que o
# sshd_config do Ubuntu 24.04 manda fazer depois de mudar a Port). Sem o
# restart, a reversão automática deixava o SSH só na porta nova — a mesma que
# tinha trancado o operador. O restart só acontece com o ssh.socket ATIVO: no
# Ubuntu 22.04 quem atende é o ssh.service, e ligar o socket o derrubaria.
ssh_socket_port_revert() {
  local conf="$1" mark="$2"
  if [ ! -e "$mark" ]; then
    info "porta do ssh.socket não foi gravada pelo painel — $(dirname "$conf") fica como está"
    return 1
  fi
  restore_latest_backup "$conf"
  run rm -f "$mark"
  if [ "$PAAS_DRY_RUN" != "1" ]; then
    # só some se ficou vazia (nada do operador lá dentro)
    rmdir "$(dirname "$conf")" 2>/dev/null || true
  fi
  if has_systemd; then
    run systemctl daemon-reload || warn "systemctl daemon-reload falhou"
    if systemctl is-active --quiet ssh.socket 2>/dev/null; then
      run systemctl restart ssh.socket || warn "restart do ssh.socket falhou"
    fi
  fi
  return 0
}

# ---------------------------------------------------------------------------
# Pacotes
# ---------------------------------------------------------------------------

# pkg_installed <pkg> — instalado DE FATO (estado "ii" do dpkg).
# `dpkg -s` também sai 0 no estado "rc" (removido sem purge, só restam os
# arquivos de configuração): apt_install pulava a reinstalação e a fase caía
# depois por falta do binário (achado 25). Mesma regra do scanner
# (packages/security/src/checks.ts, DPKG_INSTALLED).
# shellcheck disable=SC2016 # ${db:...} é formato do dpkg-query, não variável do shell
pkg_installed() {
  dpkg-query -W -f='${db:Status-Abbrev}' "$1" 2>/dev/null | grep -q '^ii '
}

# pkg_known <pkg> — o dpkg ainda guarda algo do pacote (instalado OU só a
# configuração, "rc"). Usado pelo purge, que também limpa esses restos.
pkg_known() { dpkg -s "$1" >/dev/null 2>&1; }

# apt_install <pkgs...> — instala se ausente (idempotente).
apt_install() {
  local missing=()
  local pkg
  for pkg in "$@"; do
    pkg_installed "$pkg" || missing+=("$pkg")
  done
  if [ "${#missing[@]}" -eq 0 ]; then
    info "pacotes já instalados: $*"
    return 0
  fi
  run env DEBIAN_FRONTEND=noninteractive apt-get install -y "${missing[@]}"
}

# ---------------------------------------------------------------------------
# Pacotes que REINICIAM o daemon do Docker
# ---------------------------------------------------------------------------
# O painel roda DENTRO de um container, e as fases rodam num container auxiliar
# (PTY via nsenter — apps/server/src/services/docker-socket.ts). Quem mantém os
# dois de pé é o daemon do Docker. Atualizar qualquer um destes pacotes reinicia
# o daemon e derruba, no meio do dpkg, o canal por onde a própria fase está
# sendo executada.
#
# Nomes conferidos em docs.docker.com/engine/install/ubuntu (repositório oficial)
# e no próprio get.docker.com — que é o instalador usado por scripts/install.sh.
# Os dois últimos são a alternativa do arquivo do Ubuntu (docker.io/containerd),
# que entra pelas mesmas origens que o unattended-upgrades atualiza sozinho.
PAAS_DOCKER_PKGS="docker-ce docker-ce-cli docker-ce-rootless-extras containerd.io docker-buildx-plugin docker-compose-plugin docker-model-plugin docker.io containerd"

# Pacotes que ESTE script colocou em hold (para desfazer no fim / no trap).
PAAS_DOCKER_HELD_BY_US=""

# paas_docker_pkgs_installed — lista (uma por linha) os pacotes do Docker presentes.
paas_docker_pkgs_installed() {
  local pkg
  for pkg in $PAAS_DOCKER_PKGS; do
    pkg_installed "$pkg" && echo "$pkg"
  done
  return 0
}

# paas_docker_pkgs_pending — lista os pacotes do Docker que um full-upgrade
# atualizaria AGORA (usa a simulação do apt; precisa rodar ANTES do hold).
paas_docker_pkgs_pending() {
  local sim pkg
  sim="$(apt-get -s full-upgrade 2>/dev/null | grep -E '^Inst ' || true)"
  [ -n "$sim" ] || return 0
  for pkg in $PAAS_DOCKER_PKGS; do
    printf '%s\n' "$sim" | grep -qE "^Inst ${pkg} " && echo "$pkg"
  done
  return 0
}

# paas_docker_hold — segura os pacotes do Docker durante o upgrade desta fase.
# Lê `apt-mark showhold` ANTES: o que já estava em hold foi decisão do operador
# e NÃO é desfeito depois. Registra um trap para devolver o estado mesmo se o
# script morrer no meio.
paas_docker_hold() {
  local already pkg to_hold=""
  already="$(apt-mark showhold 2>/dev/null || true)"
  for pkg in $(paas_docker_pkgs_installed); do
    if printf '%s\n' "$already" | grep -qxF "$pkg"; then
      info "$pkg já estava em hold (decisão do operador) — será mantido assim"
    else
      to_hold="$to_hold $pkg"
    fi
  done
  # shellcheck disable=SC2086
  set -- $to_hold
  if [ $# -eq 0 ]; then
    info "nenhum pacote do Docker a segurar"
    return 0
  fi
  if [ "$PAAS_DRY_RUN" = "1" ]; then
    echo "[dry-run] apt-mark hold $*"
    return 0
  fi
  # O trap é armado ANTES do hold: se o apt-mark falhar no meio da lista, o
  # unhold ainda roda para o que já tiver sido segurado.
  PAAS_DOCKER_HELD_BY_US="$*"
  trap 'paas_docker_unhold' EXIT
  trap 'paas_docker_unhold; exit 130' INT
  trap 'paas_docker_unhold; exit 143' TERM HUP
  apt-mark hold "$@" >/dev/null || warn "apt-mark hold falhou para: $*"
  info "pacotes do Docker segurados durante esta fase: $*"
}

# paas_docker_unhold — devolve ao estado anterior SÓ o que nós seguramos.
# Idempotente: pode ser chamado pelo fluxo normal e de novo pelo trap.
paas_docker_unhold() {
  local held="$PAAS_DOCKER_HELD_BY_US"
  [ -n "$held" ] || return 0
  PAAS_DOCKER_HELD_BY_US=""
  trap - EXIT INT TERM HUP
  if [ "$PAAS_DRY_RUN" = "1" ]; then
    echo "[dry-run] apt-mark unhold $held"
    return 0
  fi
  # shellcheck disable=SC2086
  apt-mark unhold $held >/dev/null || warn "apt-mark unhold falhou para: $held"
  info "hold temporário removido: $held"
}

# apt_purge_if_installed <pkgs...> — purge com simulação prévia (spec 5.2).
apt_purge_if_installed() {
  local installed=()
  local pkg
  for pkg in "$@"; do
    pkg_known "$pkg" && installed+=("$pkg")
  done
  if [ "${#installed[@]}" -eq 0 ]; then
    info "nenhum dos pacotes está instalado: $*"
    return 0
  fi
  if [ "$PAAS_DRY_RUN" = "1" ]; then
    echo "[dry-run] purgaria: ${installed[*]}"
    apt-get -s purge "${installed[@]}" 2>/dev/null | grep -E '^(Remv|Purg)' || true
    return 0
  fi
  env DEBIAN_FRONTEND=noninteractive apt-get purge -y "${installed[@]}"
}

# ---------------------------------------------------------------------------
# Rollback automático agendado (SSH/firewall)
# ---------------------------------------------------------------------------
# schedule_rollback <id> <arquivo-de-reversão>
# Agenda a execução do arquivo de reversão em 5 minutos via `at`; se `at` não
# estiver disponível, usa um processo em background com sleep. O agendamento é
# cancelado por confirm_rollback (acionado via --confirm após o operador
# comprovar que ainda tem acesso ao servidor).

schedule_rollback() {
  local id="$1"
  local revert_script="$2"
  local pidfile="${PAAS_STATE_DIR}/pending-rollback-${id}.pid"
  local jobfile="${PAAS_STATE_DIR}/pending-rollback-${id}.at"
  if [ "$PAAS_DRY_RUN" = "1" ]; then
    echo "[dry-run] agendaria rollback automático em ${PAAS_ROLLBACK_DELAY}s: $revert_script"
    return 0
  fi
  mkdir -p "$PAAS_STATE_DIR"
  chmod 700 "$revert_script"
  if command -v at >/dev/null 2>&1; then
    svc_enable_now atd || true
    local job
    job="$(echo "bash '$revert_script'" | at "now + $((PAAS_ROLLBACK_DELAY / 60)) minutes" 2>&1 | grep -oE 'job [0-9]+' | awk '{print $2}' || true)"
    if [ -n "$job" ]; then
      echo "$job" > "$jobfile"
      info "rollback agendado via at (job $job) em $((PAAS_ROLLBACK_DELAY / 60)) min"
      rollback_scheduled "$id"
      return 0
    fi
    warn "agendamento via at falhou; usando timer em background"
  fi
  # Fallback sem `at`: processo em background sobrevive à sessão.
  setsid nohup bash -c "sleep '${PAAS_ROLLBACK_DELAY}'; bash '$revert_script'" \
    >"/var/log/paas-rollback-${id}.log" 2>&1 &
  echo "$!" > "$pidfile"
  info "rollback agendado via timer em background (pid $(cat "$pidfile")) em ${PAAS_ROLLBACK_DELAY}s"
  rollback_scheduled "$id"
}

# confirm_rollback <id> — cancela o rollback agendado (operador confirmou acesso).
# cancel_scheduled_rollback <id> — tira a reversão agendada da fila (at/timer).
# Devolve 0 se havia algo agendado. Usada pelo --confirm (acesso confirmado) e
# pelo --rollback (o operador desfez AGORA: sem isso a reversão agendada rodaria
# de novo minutos depois, sobre uma configuração já restaurada).
cancel_scheduled_rollback() {
  local id="$1"
  local pidfile="${PAAS_STATE_DIR}/pending-rollback-${id}.pid"
  local jobfile="${PAAS_STATE_DIR}/pending-rollback-${id}.at"
  local cancelled=0
  if [ -f "$jobfile" ]; then
    local job
    job="$(cat "$jobfile")"
    if [ "$PAAS_DRY_RUN" = "1" ]; then
      echo "[dry-run] cancelaria job at $job"
    else
      atrm "$job" 2>/dev/null || true
    fi
    rm -f "$jobfile"
    cancelled=1
  fi
  if [ -f "$pidfile" ]; then
    local pid
    pid="$(cat "$pidfile")"
    if [ "$PAAS_DRY_RUN" = "1" ]; then
      echo "[dry-run] cancelaria timer pid $pid"
    else
      kill "$pid" 2>/dev/null || true
    fi
    rm -f "$pidfile"
    cancelled=1
  fi
  [ "$cancelled" = "1" ]
}

# pending_rollback_alive <id> — 0 se a reversão agendada de <id> ainda vai
# rodar: job do `at` ainda na fila ou processo do timer vivo. Arquivos de uma
# reversão que já rodou (job fora da fila, processo morto) não contam.
pending_rollback_alive() {
  local id="$1"
  local pidfile="${PAAS_STATE_DIR}/pending-rollback-${id}.pid"
  local jobfile="${PAAS_STATE_DIR}/pending-rollback-${id}.at"
  if [ -f "$jobfile" ] && command -v atq >/dev/null 2>&1; then
    local job
    job="$(cat "$jobfile")"
    if [ -n "$job" ] && atq 2>/dev/null | awk '{print $1}' | grep -qx "$job"; then
      return 0
    fi
  fi
  if [ -f "$pidfile" ]; then
    local pid
    pid="$(cat "$pidfile")"
    if [ -n "$pid" ] && kill -0 "$pid" 2>/dev/null; then
      return 0
    fi
  fi
  return 1
}

# require_no_pending_rollback <id> — recusa reaplicar a fase enquanto a
# aplicação anterior aguarda confirmação. Reaplicar por cima sobrescrevia o
# backup e o agendamento da anterior: a reversão antiga ficava órfã e rodava
# assim mesmo, e confirmar a antiga cancelava a proteção da nova (achado 23).
# Chamada no começo da aplicação, antes de qualquer mudança.
require_no_pending_rollback() {
  local id="$1"
  pending_rollback_alive "$id" || return 0
  if [ "$PAAS_DRY_RUN" = "1" ]; then
    warn "a aplicação anterior desta fase ($id) está aguardando confirmação de acesso — confirme ou desfaça antes de aplicar de verdade"
    return 0
  fi
  die "a aplicação anterior desta fase ($id) está aguardando confirmação de acesso — confirme (--confirm) ou desfaça (--rollback) antes de aplicar de novo"
}

confirm_rollback() {
  if cancel_scheduled_rollback "$1"; then
    info "rollback agendado CANCELADO ($1) — acesso confirmado pelo operador"
  else
    info "nenhum rollback pendente para $1"
  fi
}

# ---------------------------------------------------------------------------
# Execução DESTACADA da fase (sobrevive à queda do canal)
# ---------------------------------------------------------------------------
# Por que: a fase é disparada pelo painel DENTRO de um canal efêmero — o PTY
# (container auxiliar criado pelo daemon do Docker) ou o helper do host bridge.
# Qualquer coisa que derrube esse canal (rede caindo, aba fechada, reinício do
# daemon do Docker) matava o apt/dpkg no meio. Aqui a fase é lançada com setsid
# (sessão própria, reparentada ao init), com a saída indo para um arquivo de log
# e o código de saída para um arquivo próprio. O canal só ACOMPANHA o log: se
# ele cair, a fase continua, e o painel reatacha depois pelo mesmo id.
#
# Arquivos em <dir> (default ${PAAS_STATE_DIR}/runs), criados com umask 022 —
# legíveis por qualquer usuário DE PROPÓSITO: no modo senha o acompanhamento
# roda como o usuário comum do terminal e não pode pedir a senha do sudo a cada
# leitura. O que fica legível é a mesma saída que já rola no terminal dele.
#   <id>.log       saída combinada (stdout+stderr) da fase
#   <id>.pid       pid do processo destacado
#   <id>.exit      código de saída — escrito SÓ no fim (é o sinal de "terminou")
#   <script>.lock  trava por FASE (flock), mantida pelo processo destacado
#                  enquanto ele vive: a mesma fase nunca roda duas vezes.
PAAS_RUN_DIR_DEFAULT="${PAAS_STATE_DIR}/runs"

# paas_run_stream <log> <exitf> <pid> — transmite o log e termina com o marcador
# :::PAAS_RUN_END <código|-> <ok|dead>. Com o pid vivo usa `tail --pid`, que
# drena o arquivo e sai sozinho quando o processo morre (sem corrida de leitura).
paas_run_stream() {
  local log="$1" exitf="$2" pid="$3"
  if [ -n "$pid" ] && [ "$pid" != "0" ] && [ -d "/proc/$pid" ]; then
    tail -c +1 -f --pid="$pid" "$log" 2>/dev/null || true
  else
    cat "$log" 2>/dev/null || true
  fi
  # O código de saída é gravado logo depois que o processo morre: pequena folga.
  local i=0
  while [ ! -e "$exitf" ] && [ "$i" -lt 15 ]; do
    sleep 1
    i=$((i + 1))
  done
  if [ -e "$exitf" ]; then
    local code
    code="$(tr -dc '0-9' < "$exitf" | head -c 3)"
    printf '\n:::PAAS_RUN_END %s ok\n' "${code:-1}"
  else
    printf '\n:::PAAS_RUN_END - dead\n'
  fi
}

# paas_run_detached <dir> <id> <script> [args...] — lança a fase destacada e
# acompanha até o fim. Chamado pelo painel como:
#   bash <dir-dos-scripts>/lib.sh --paas-run-detached '<dir>' <id> <script> [args]
paas_run_detached() {
  local dir="$1" id="$2" script="$3"
  shift 3
  local here
  here="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
  local log="$dir/$id.log" exitf="$dir/$id.exit" pidf="$dir/$id.pid" lock="$dir/$script.lock"
  umask 022
  mkdir -p "$dir" || { printf ':::PAAS_RUN_FAIL sem acesso a %s\n' "$dir"; return 70; }
  chmod 755 "$dir" 2>/dev/null || true
  # A trava é aberta no fd 9 e HERDADA pelo processo destacado: quando este
  # shell sai, o lock continua de pé porque o filho ainda tem o fd aberto.
  exec 9>>"$lock" || { printf ':::PAAS_RUN_FAIL sem acesso a %s\n' "$lock"; return 70; }
  if ! flock -n 9; then
    printf ':::PAAS_RUN_BUSY %s\n' "$script"
    return 75
  fi
  : > "$log"
  chmod 644 "$log" 2>/dev/null || true
  rm -f "$exitf"
  # O corpo do filho é literal (aspas simples): nada é interpolado — os dados
  # chegam como argv, então nenhum argumento vira shell.
  setsid nohup bash -c '
    log="$1"; exitf="$2"; target="$3"; shift 3
    bash "$target" "$@" > "$log" 2>&1
    printf "%s\n" "$?" > "$exitf.parcial"
    mv -f "$exitf.parcial" "$exitf"
  ' paas-run "$log" "$exitf" "$here/$script" "$@" < /dev/null > /dev/null 2>&1 &
  local child=$!
  printf '%s\n' "$child" > "$pidf"
  chmod 644 "$pidf" 2>/dev/null || true
  printf ':::PAAS_RUN_STARTED %s %s\n' "$id" "$child"
  paas_run_stream "$log" "$exitf" "$child"
}

# paas_run_follow <dir> <id> — reatache: reexibe o log desde o início e segue
# até o fim. É também o caminho da reconciliação (execução já terminada devolve
# o log completo e o código na hora; execução inexistente devolve "missing").
paas_run_follow() {
  local dir="$1" id="$2"
  local log="$dir/$id.log" exitf="$dir/$id.exit" pidf="$dir/$id.pid"
  if [ ! -e "$log" ]; then
    printf ':::PAAS_RUN_END - missing\n'
    return 0
  fi
  paas_run_stream "$log" "$exitf" "$(cat "$pidf" 2>/dev/null || echo 0)"
}

# ---------------------------------------------------------------------------
# Parsing de argumentos comum
# ---------------------------------------------------------------------------

paas_usage_common() {
  cat <<'EOF'
Opções comuns:
  --dry-run    mostra o que faria sem alterar nada
  --rollback   desfaz as alterações desta fase (restaura backups mais recentes)
  --confirm    cancela o rollback automático agendado (fases SSH/firewall)
EOF
}

# ---------------------------------------------------------------------------
# Despacho quando lib.sh é EXECUTADO (não sourced) pelo painel
# ---------------------------------------------------------------------------
# Os sentinelas abaixo não são opção de nenhuma fase, então um `source lib.sh`
# feito por um script de fase (que herda os argumentos dele: --dry-run,
# --rollback, --confirm, --user, --pubkey) nunca cai aqui.
case "${1:-}" in
  --paas-run-detached)
    shift
    paas_run_detached "$@"
    exit $?
    ;;
  --paas-run-follow)
    shift
    paas_run_follow "$@"
    exit $?
    ;;
esac
