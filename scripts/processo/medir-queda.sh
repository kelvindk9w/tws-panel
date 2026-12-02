#!/usr/bin/env bash
# =============================================================================
# medir-queda.sh — mede se um site sai do ar durante um deploy ou uma
# atualização do painel.
#
# Faz requisições contínuas a uma ou mais URLs (todas ao mesmo tempo, cada uma
# no seu ritmo) até o Ctrl+C ou o fim da --duracao. No fim imprime, para cada
# URL: o total de requisições, as falhas por tipo, o maior intervalo sem
# resposta 2xx (com começo e fim), as janelas com falha e as trocas de versão.
#
# Roda na máquina de quem testa ou na própria VPS de testes; só faz requisições
# HTTP, nada no servidor. Depende só de bash, curl e coreutils (date, sleep,
# mktemp), que vêm no Ubuntu padrão. O guia de uso está em
# docs/processo/forma-de-trabalhar.md (seção "Medir queda").
#
# Uso:
#   scripts/processo/medir-queda.sh [opções] URL [URL...]
#
# Exemplo (dois projetos durante a atualização do painel, por 10 minutos):
#   scripts/processo/medir-queda.sh -d 10m --versao-cabecalho X-Versao \
#     https://app1.example.com/ https://app2.example.com/api/health \
#     > resumo.txt 2> falhas.log
#
# Opções:
#   -i, --intervalo SEG      tempo entre o início de duas requisições à mesma
#                            URL, em segundos (padrão 0.1, cerca de 10 por
#                            segundo; mínimo 0.01). Aceita ponto ou vírgula.
#   -d, --duracao TEMPO      para sozinho depois de TEMPO: segundos, ou com
#                            sufixo s, m ou h (90, 90s, 5m, 1h). Sem ela, mede
#                            até o Ctrl+C.
#   -t, --timeout SEG        tempo máximo de cada requisição (padrão 5).
#   --limite-travado SEG     a partir de quanto tempo sem resposta a requisição
#                            em andamento no fim da medição conta como site
#                            travado (veja "Fim da medição"). Padrão: o maior
#                            entre 1 s e o dobro da última resposta 2xx daquela
#                            URL. Nunca passa do --timeout.
#   -L, --seguir             segue redirecionamentos. Sem ela, um 301/302 conta
#                            como falha: aponte para uma URL que responda 2xx.
#   -k, --inseguro           aceita certificado TLS inválido (VPS de testes ainda
#                            sem certificado). Sem ela, isso é falha "tls".
#   --versao-cabecalho NOME  lê a versão no cabeçalho NOME das respostas 2xx e
#                            registra quando ela muda (ex.: X-Versao).
#   --versao-texto REGEX     lê a versão no corpo das respostas 2xx: o trecho
#                            que casa com a expressão regular estendida REGEX
#                            (o primeiro grupo entre parênteses, se houver).
#                            Ex.: 'versao: ([0-9.]+)'.
#   -h, --help               esta ajuda.
#
# Tipos de falha (o status HTTP, quando houve, sai em cada linha de falha):
#   timeout               sem resposta dentro do --timeout
#   conexao_recusada      nada escutando na porta (ou a porta bloqueada)
#   conexao_interrompida  a conexão caiu no meio ou veio vazia
#   tls                   erro de TLS (certificado, handshake)
#   dns                   o nome não resolveu
#   pagina_atualizando    a página "Atualizando" do painel: 503 com o cabeçalho
#                         X-Tws-Painel: pagina=atualizando (ou, sem o cabeçalho,
#                         o título "Atualizando" no corpo)
#   pagina_indisponivel   a página "temporariamente indisponível" do painel
#   pagina_manutencao     a página "em manutenção" do painel
#   http_NNN              outra resposta fora de 2xx (ex.: http_502)
#   curl_NN               outro erro do curl (código NN do curl)
#
# Saída: o andamento e cada falha vão para a saída de erro (o terminal); o
# resumo vai para a saída padrão. Os horários seguem o fuso da máquina (TZ).
#
# Fim da medição: a requisição em andamento no Ctrl+C ou no fim da --duracao
# não vira sucesso nem falha. Se ela estava sem resposta havia mais que o
# limite de travado (o maior entre 1 s e o dobro da última resposta 2xx da
# URL, ou o --limite-travado; nunca acima do --timeout), o site travou: o tempo
# desde a última 2xx entra no maior intervalo e nas janelas, como intervalo
# aberto, e conta como queda. Um site lento, mas saudável, não é acusado.
#
# Código de saída: 0 nenhuma queda · 1 alguma falha, nenhuma requisição
# concluída ou requisição travada no fim · 2 erro de uso.
# =============================================================================
set -euo pipefail

PREFIXO="[medir-queda]"
MAX_URLS=20
MAX_JANELAS=50
# Limite de travado: requisição sem resposta há pelo menos isto no fim da medição conta como queda. Padrão: o
# maior entre LIMITE_PENDENTE_PADRAO_MS e o dobro da última resposta 2xx da URL (um site lento, mas saudável, não é
# acusado); nunca acima do --timeout.
LIMITE_PENDENTE_PADRAO_MS=1000

log()  { printf '%s %s\n' "$PREFIXO" "$*" >&2; }
erro() { printf '%s[erro] %s\n' "$PREFIXO" "$*" >&2; }
uso()  { erro "$*"; erro "veja: $0 --help"; exit 2; }

ajuda() { sed -n '3,/^# =====/p' "$0" | sed -e '$d' -e 's/^# \{0,1\}//'; }

# -----------------------------------------------------------------------------
# Tempo em milissegundos. Com bash 5 sai do $EPOCHREALTIME (sem processo novo a
# cada requisição); antes disso, do date. O resultado fica em AGORA (sem $(...),
# que abriria um subshell por chamada).
# -----------------------------------------------------------------------------
AGORA=0
if [ -n "${EPOCHREALTIME:-}" ]; then
  agora_ms() {
    local t="${EPOCHREALTIME/[.,]/}"   # o separador decimal segue o locale
    AGORA=$((10#${t:0:${#t}-3}))
  }
else
  agora_ms() { AGORA="$(date +%s%3N)"; }
fi

# Horário legível de um instante em ms ("2026-12-02 10:01:02.100"), no fuso da máquina.
HORA=""
hora() {
  local ms="$1"
  printf -v HORA '%(%Y-%m-%d %H:%M:%S)T.%03d' "$((ms / 1000))" "$((ms % 1000))"
}
hora_curta() {
  local ms="$1"
  printf -v HORA '%(%H:%M:%S)T.%03d' "$((ms / 1000))" "$((ms % 1000))"
}

# Duração em ms como "4,812 s".
DUR=""
duracao() {
  local ms="$1"
  printf -v DUR '%d,%03d s' "$((ms / 1000))" "$((ms % 1000))"
}

# "0.1", "0,25", "5" → ms em MS. Devolve 1 se o texto não é um número de segundos.
MS=0
seg_para_ms() {
  local txt="$1" inteiro frac
  [[ "$txt" =~ ^([0-9]{1,7})([.,]([0-9]{1,3}))?$ ]] || return 1
  inteiro="${BASH_REMATCH[1]}"
  frac="${BASH_REMATCH[3]}000"
  MS=$((10#$inteiro * 1000 + 10#${frac:0:3}))
}

# Duração com sufixo opcional (s, m, h) → ms em MS.
tempo_para_ms() {
  local txt="$1" mult=1
  case "$txt" in
    *h) mult=3600; txt="${txt%h}" ;;
    *m) mult=60;   txt="${txt%m}" ;;
    *s) txt="${txt%s}" ;;
  esac
  seg_para_ms "$txt" || return 1
  MS=$((MS * mult))
}

# URL para mostrar: sem usuário e senha embutidos (https://usuario:senha@...). A parte de usuário e
# máquina vai até o primeiro /, ? ou #; dentro dela, tudo até o ÚLTIMO @ é usuário e senha (a senha
# pode ter @). Um @ depois disso (no caminho ou na consulta) não é senha e fica como está.
URL_VISIVEL=""
url_visivel() {
  local autoridade
  URL_VISIVEL="$1"
  if [[ "$URL_VISIVEL" =~ ^(https?://)([^/?#]*)(.*)$ ]]; then
    autoridade="${BASH_REMATCH[2]}"
    if [[ "$autoridade" == *@* ]]; then
      URL_VISIVEL="${BASH_REMATCH[1]}***@${autoridade##*@}${BASH_REMATCH[3]}"
    fi
  fi
}

falhas_txt() { if [ "$1" = 1 ]; then printf '1 falha'; else printf '%d falhas' "$1"; fi; }

DESCRICAO=""
descrever() {
  case "$1" in
    timeout)              DESCRICAO="sem resposta dentro do timeout" ;;
    conexao_recusada)     DESCRICAO="nada escutando na porta" ;;
    conexao_interrompida) DESCRICAO="a conexão caiu no meio ou veio vazia" ;;
    tls)                  DESCRICAO="erro de TLS (certificado, handshake)" ;;
    dns)                  DESCRICAO="o nome não resolveu" ;;
    pagina_atualizando)   DESCRICAO="página \"Atualizando\" do painel" ;;
    pagina_indisponivel)  DESCRICAO="página \"temporariamente indisponível\" do painel" ;;
    pagina_manutencao)    DESCRICAO="página \"em manutenção\" do painel" ;;
    http_*)               DESCRICAO="resposta HTTP ${1#http_}" ;;
    curl_*)               DESCRICAO="erro ${1#curl_} do curl" ;;
    *)                    DESCRICAO="" ;;
  esac
}

# -----------------------------------------------------------------------------
# Opções
# -----------------------------------------------------------------------------
INTERVALO_TXT="0.1"
DURACAO_TXT=""
DURACAO_DADA=0
TIMEOUT_TXT="5"
LIMITE_TXT=""
SEGUIR=0
INSEGURO=0
VERSAO_CABECALHO=""
VERSAO_TEXTO=""
URLS=()

precisa_valor() { [ "$#" -ge 2 ] || uso "a opção $1 precisa de um valor"; }

while [ "$#" -gt 0 ]; do
  case "$1" in
    -h|--help) ajuda; exit 0 ;;
    -i|--intervalo) precisa_valor "$@"; INTERVALO_TXT="$2"; shift 2 ;;
    --intervalo=*) INTERVALO_TXT="${1#*=}"; shift ;;
    -d|--duracao) precisa_valor "$@"; DURACAO_TXT="$2"; DURACAO_DADA=1; shift 2 ;;
    --duracao=*) DURACAO_TXT="${1#*=}"; DURACAO_DADA=1; shift ;;
    -t|--timeout) precisa_valor "$@"; TIMEOUT_TXT="$2"; shift 2 ;;
    --timeout=*) TIMEOUT_TXT="${1#*=}"; shift ;;
    --limite-travado) precisa_valor "$@"; LIMITE_TXT="$2"; [ -n "$2" ] || uso "--limite-travado vazio"; shift 2 ;;
    --limite-travado=*) LIMITE_TXT="${1#*=}"; [ -n "$LIMITE_TXT" ] || uso "--limite-travado vazio"; shift ;;
    -L|--seguir) SEGUIR=1; shift ;;
    -k|--inseguro) INSEGURO=1; shift ;;
    --versao-cabecalho) precisa_valor "$@"; VERSAO_CABECALHO="$2"; [ -n "$2" ] || uso "--versao-cabecalho vazio"; shift 2 ;;
    --versao-cabecalho=*) VERSAO_CABECALHO="${1#*=}"; [ -n "$VERSAO_CABECALHO" ] || uso "--versao-cabecalho vazio"; shift ;;
    --versao-texto) precisa_valor "$@"; VERSAO_TEXTO="$2"; [ -n "$2" ] || uso "--versao-texto vazio"; shift 2 ;;
    --versao-texto=*) VERSAO_TEXTO="${1#*=}"; [ -n "$VERSAO_TEXTO" ] || uso "--versao-texto vazio"; shift ;;
    --) shift; URLS+=("$@"); break ;;
    -*) uso "opção desconhecida: $1" ;;
    *) URLS+=("$1"); shift ;;
  esac
done

[ "${#URLS[@]}" -gt 0 ] || uso "informe ao menos uma URL"
[ "${#URLS[@]}" -le "$MAX_URLS" ] || uso "no máximo $MAX_URLS URLs por vez"
for url in "${URLS[@]}"; do
  [[ "$url" =~ ^https?://[^[:space:][:cntrl:]]+$ ]] || uso "URL inválida (use http:// ou https://, sem espaços): $url"
done

seg_para_ms "$INTERVALO_TXT" || uso "intervalo inválido: '$INTERVALO_TXT' (segundos, ex.: 0.1)"
INTERVALO_MS="$MS"
[ "$INTERVALO_MS" -ge 10 ] || uso "intervalo muito curto: '$INTERVALO_TXT' (mínimo 0.01 s)"

seg_para_ms "$TIMEOUT_TXT" || uso "timeout inválido: '$TIMEOUT_TXT' (segundos, ex.: 5)"
TIMEOUT_MS="$MS"
[ "$TIMEOUT_MS" -ge 100 ] || uso "timeout muito curto: '$TIMEOUT_TXT' (mínimo 0.1 s)"
[ "$TIMEOUT_MS" -le 600000 ] || uso "timeout muito longo: '$TIMEOUT_TXT' (máximo 600 s)"
# 0 = limite automático, calculado por URL no resumo.
LIMITE_FIXO_MS=0
if [ -n "$LIMITE_TXT" ]; then
  seg_para_ms "$LIMITE_TXT" || uso "limite de travado inválido: '$LIMITE_TXT' (segundos, ex.: 3)"
  LIMITE_FIXO_MS="$MS"
  [ "$LIMITE_FIXO_MS" -ge 100 ] || uso "limite de travado muito curto: '$LIMITE_TXT' (mínimo 0.1 s)"
fi

DURACAO_MS=0
if [ "$DURACAO_DADA" = 1 ]; then
  tempo_para_ms "$DURACAO_TXT" || uso "duração inválida: '$DURACAO_TXT' (ex.: 90, 90s, 5m, 1h)"
  DURACAO_MS="$MS"
  [ "$DURACAO_MS" -gt 0 ] || uso "a duração precisa ser maior que zero"
fi

if [ -n "$VERSAO_CABECALHO" ] && ! [[ "$VERSAO_CABECALHO" =~ ^[A-Za-z0-9_.-]{1,100}$ ]]; then
  uso "nome de cabeçalho inválido: '$VERSAO_CABECALHO'"
fi
if [ -n "$VERSAO_CABECALHO" ] && [ -n "$VERSAO_TEXTO" ]; then
  uso "use --versao-cabecalho ou --versao-texto, não as duas"
fi
if [ -n "$VERSAO_TEXTO" ]; then
  # Expressão inválida faz o [[ =~ ]] devolver 2; testa uma vez antes de começar.
  set +e
  [[ "" =~ $VERSAO_TEXTO ]] 2>/dev/null
  # shellcheck disable=SC2319 # é o código do próprio [[ ]] que interessa: 2 = expressão inválida
  rc=$?
  set -e
  [ "$rc" != 2 ] || uso "expressão regular inválida em --versao-texto: '$VERSAO_TEXTO'"
fi

for cmd in curl sleep mktemp; do
  command -v "$cmd" >/dev/null 2>&1 || uso "comando necessário não encontrado: $cmd"
done
if [ -z "${EPOCHREALTIME:-}" ]; then
  command -v date >/dev/null 2>&1 || uso "comando necessário não encontrado: date"
fi

# -----------------------------------------------------------------------------
# Um medidor por URL (em segundo plano). Cada requisição vira uma linha no
# arquivo de registros: "início fim tipo status versão" (ms, ms, ok ou tipo da
# falha, status HTTP ou 000, versão ou "-"). O resumo sai desses arquivos.
# -----------------------------------------------------------------------------
if ! PASTA="$(mktemp -d "${TMPDIR:-/tmp}/medir-queda.XXXXXX")"; then
  erro "não foi possível criar a pasta temporária em ${TMPDIR:-/tmp}"
  exit 2
fi
trap 'rm -rf "$PASTA"' EXIT

# Classifica a resposta: TIPO (ok ou tipo da falha) a partir do código do curl,
# do status e dos cabeçalhos/corpo gravados.
TIPO=""
classificar() {
  local rc="$1" status="$2" cab="$3" corpo="$4" linha painel="" texto=""
  case "$rc" in
    0) ;;
    28) TIPO="timeout"; return ;;
    7) TIPO="conexao_recusada"; return ;;
    6) TIPO="dns"; return ;;
    35|51|53|54|58|59|60|64|66|77|80|82|83|90|91|98) TIPO="tls"; return ;;
    18|52|55|56) TIPO="conexao_interrompida"; return ;;
    *) TIPO="curl_$rc"; return ;;
  esac
  if [[ "$status" =~ ^2[0-9][0-9]$ ]]; then TIPO="ok"; return; fi
  # Página de erro do próprio painel (caddy.ts: cabeçalho X-Tws-Painel). Com -L vêm vários blocos de
  # cabeçalhos; vale o último.
  while IFS= read -r linha || [ -n "$linha" ]; do
    linha="${linha%$'\r'}"
    case "${linha,,}" in
      http/*) painel="" ;;
      x-tws-painel:*) painel="${linha#*:}" ;;
    esac
  done < "$cab"
  if [[ "$painel" =~ pagina=(atualizando|indisponivel|manutencao) ]]; then
    TIPO="pagina_${BASH_REMATCH[1]}"; return
  fi
  if [ "$status" = 503 ]; then
    IFS= read -r -d '' texto < "$corpo" || true
    if [[ "$texto" == *"<title>Atualizando"* ]]; then TIPO="pagina_atualizando"; return; fi
  fi
  TIPO="http_$status"
}

# Versão da resposta (só nas 2xx): VERSAO, ou vazio.
VERSAO=""
ler_versao() {
  local cab="$1" corpo="$2" linha nome texto=""
  VERSAO=""
  if [ -n "$VERSAO_CABECALHO" ]; then
    nome="${VERSAO_CABECALHO,,}:"
    while IFS= read -r linha || [ -n "$linha" ]; do
      linha="${linha%$'\r'}"
      case "${linha,,}" in
        http/*) VERSAO="" ;;
        "$nome"*) VERSAO="${linha#*:}" ;;
      esac
    done < "$cab"
  elif [ -n "$VERSAO_TEXTO" ]; then
    IFS= read -r -d '' texto < "$corpo" || true
    if [[ "$texto" =~ $VERSAO_TEXTO ]]; then
      if [ "${#BASH_REMATCH[@]}" -gt 1 ]; then VERSAO="${BASH_REMATCH[1]}"; else VERSAO="${BASH_REMATCH[0]}"; fi
    fi
  fi
  VERSAO="${VERSAO//[[:cntrl:]]/ }"
  VERSAO="${VERSAO#"${VERSAO%%[! ]*}"}"   # tira espaços do começo
  VERSAO="${VERSAO%"${VERSAO##*[! ]}"}"   # e do fim
  VERSAO="${VERSAO:0:80}"
}

medir() {
  local n="$1" url="$2" registros="$3"
  local cab="$PASTA/cab.$n" corpo="$PASTA/corpo.$n" saida="$PASTA/saida.$n"
  local curl_pid="" sono_pid="" rc status ini fim base k alvo espera limite limite_txt
  local ok_anterior=1 falhas_seguidas=0 ultimo_ok=0 versao_atual="" espera_txt
  trap - EXIT
  # O Ctrl+C chega ao script principal; ele encerra os medidores com TERM. A requisição em andamento não
  # vira sucesso nem falha: fica registrada como "pendente" (com o horário em que começou), e o resumo
  # conta o tempo que ela passou sem resposta.
  trap 'if [ -n "$curl_pid" ]; then printf "%s 0 pendente 000 -\n" "$ini" >> "$registros"; kill "$curl_pid" 2>/dev/null || true; fi; if [ -n "$sono_pid" ]; then kill "$sono_pid" 2>/dev/null || true; fi; exit 0' TERM

  # --globoff: [] e {} da URL são texto (ex.: ?filtro[status]=x), não listas de endereços do curl.
  local -a args=(-q -sS --globoff -o "$corpo" -D "$cab" -w '%{http_code}'
    -H 'Cache-Control: no-cache' -A 'medir-queda (tws-panel)')
  [ "$SEGUIR" = 1 ] && args+=(-L --max-redirs 10)
  [ "$INSEGURO" = 1 ] && args+=(-k)

  agora_ms
  base="$AGORA"
  ultimo_ok="$AGORA"
  k=0
  while :; do
    agora_ms
    ini="$AGORA"
    if [ "$FIM_MS" -gt 0 ] && [ "$ini" -ge "$FIM_MS" ]; then break; fi

    # Com --duracao, nenhuma requisição passa do fim da medição: o tempo máximo dela é o que falta.
    limite="$TIMEOUT_MS"
    if [ "$FIM_MS" -gt 0 ] && [ "$((FIM_MS - ini))" -lt "$limite" ]; then limite=$((FIM_MS - ini)); fi
    printf -v limite_txt '%d.%03d' "$((limite / 1000))" "$((limite % 1000))"

    : > "$cab"; : > "$corpo"
    LC_ALL=C curl "${args[@]}" --max-time "$limite_txt" --connect-timeout "$limite_txt" --url "$url" > "$saida" 2>/dev/null &
    curl_pid=$!
    rc=0
    wait "$curl_pid" || rc=$?
    curl_pid=""
    status=""
    IFS= read -r status < "$saida" || true
    [[ "$status" =~ ^[0-9]{3}$ ]] || status="000"
    agora_ms
    fim="$AGORA"
    # Cortada pelo fim da medição antes do --timeout: ainda não é timeout; fica "pendente", como no Ctrl+C.
    if [ "$rc" = 28 ] && [ "$limite" -lt "$TIMEOUT_MS" ]; then
      printf '%s 0 pendente 000 -\n' "$ini" >> "$registros"
      break
    fi

    classificar "$rc" "$status" "$cab" "$corpo"
    if [ "$TIPO" = ok ]; then
      ler_versao "$cab" "$corpo"
      printf '%s %s ok %s %s\n' "$ini" "$fim" "$status" "${VERSAO:--}" >> "$registros"
      if [ "$ok_anterior" = 0 ]; then
        hora_curta "$fim"; duracao "$((fim - ultimo_ok))"
        log "$HORA [$n] voltou a responder 2xx depois de $DUR sem 2xx ($(falhas_txt "$falhas_seguidas"))"
      fi
      if [ -n "$VERSAO" ] && [ "$VERSAO" != "$versao_atual" ]; then
        hora_curta "$fim"
        if [ -z "$versao_atual" ]; then
          log "$HORA [$n] versão: $VERSAO"
        else
          log "$HORA [$n] versão mudou: $versao_atual -> $VERSAO"
        fi
        versao_atual="$VERSAO"
      fi
      ok_anterior=1
      falhas_seguidas=0
      ultimo_ok="$fim"
    else
      printf '%s %s %s %s -\n' "$ini" "$fim" "$TIPO" "$status" >> "$registros"
      ok_anterior=0
      falhas_seguidas=$((falhas_seguidas + 1))
      hora_curta "$ini"
      if [ "$status" = 000 ]; then
        log "$HORA [$n] falha: $TIPO (sem resposta HTTP) em $((fim - ini)) ms"
      else
        log "$HORA [$n] falha: $TIPO (HTTP $status) em $((fim - ini)) ms"
      fi
    fi

    # Ritmo fixo: a requisição k começa em base + k × intervalo. Se uma requisição lenta passou de um
    # intervalo inteiro, recomeça a conta a partir de agora (sem rajada para "compensar").
    k=$((k + 1))
    alvo=$((base + k * INTERVALO_MS))
    if [ "$FIM_MS" -gt 0 ] && [ "$alvo" -ge "$FIM_MS" ]; then break; fi
    agora_ms
    espera=$((alvo - AGORA))
    if [ "$espera" -gt 0 ]; then
      printf -v espera_txt '%d.%03d' "$((espera / 1000))" "$((espera % 1000))"
      LC_ALL=C sleep "$espera_txt" &
      sono_pid=$!
      wait "$sono_pid" || true
      sono_pid=""
    elif [ "$espera" -lt "$((-INTERVALO_MS))" ]; then
      base="$AGORA"
      k=0
    fi
  done
}

# -----------------------------------------------------------------------------
# Resumo de uma URL a partir do arquivo de registros.
# -----------------------------------------------------------------------------
TIPOS_CONHECIDOS="pagina_atualizando pagina_indisponivel pagina_manutencao conexao_recusada conexao_interrompida timeout tls dns"

resumir() {
  local n="$1" url="$2" registros="$3"
  local total=0 ok=0 falhas=0 ini fim tipo status versao
  local ultimo_ok="$INICIO_MS" maior=-1 maior_ini=0 maior_fim=0 maior_aberto=0
  local em_falha=0 jan_falhas=0 jan_n=0 gap t lista chave pend_ini=0 pend_ms=0 pend_queda=0
  local ult_ok_dur=0 limite_pend
  local versao_atual="" versao_t=0 versao_inicial=""
  local -A tipos=() jan_tipos=()
  local -a janelas=() mudancas=() ordem=()

  # Fecha a janela com falha que terminou em "$1" (aberta=1: sem 2xx até o fim da medição).
  fechar_janela() {
    local fim_j="$1" aberta="$2" texto nota=""
    jan_n=$((jan_n + 1))
    if [ "$jan_n" -le "$MAX_JANELAS" ]; then
      lista=""
      for chave in $TIPOS_CONHECIDOS "${!jan_tipos[@]}"; do
        [ -n "${jan_tipos[$chave]:-}" ] || continue
        lista="${lista:+$lista, }$chave ${jan_tipos[$chave]}"
        unset "jan_tipos[$chave]"
      done
      [ -z "$lista" ] || lista=" ($lista)"
      if [ "$aberta" = 1 ]; then
        nota=" (fim da medição, sem voltar a 2xx)"
        if [ "$pend_queda" = 1 ]; then
          duracao "$pend_ms"
          nota=" (fim da medição, sem resposta: a última requisição esperava havia $DUR)"
        fi
      fi
      hora "$ultimo_ok"; texto="$jan_n) $HORA a "
      hora "$fim_j"; duracao "$((fim_j - ultimo_ok))"
      texto+="$HORA$nota · $DUR sem 2xx · $(falhas_txt "$jan_falhas")$lista"
      janelas+=("$texto")
    fi
    jan_tipos=()
    jan_falhas=0
    em_falha=0
  }

  if [ -f "$registros" ]; then
    while read -r ini fim tipo status versao; do
      [[ "$ini" =~ ^[0-9]+$ && "$fim" =~ ^[0-9]+$ ]] || continue
      # Requisição sem resposta no fim da medição (Ctrl+C ou fim da --duracao): sempre a última.
      if [ "$tipo" = pendente ]; then pend_ini="$ini"; continue; fi
      total=$((total + 1))
      if [ "$tipo" = ok ]; then
        ok=$((ok + 1))
        ult_ok_dur=$((fim - ini))
        gap=$((fim - ultimo_ok))
        if [ "$gap" -gt "$maior" ]; then maior="$gap"; maior_ini="$ultimo_ok"; maior_fim="$fim"; fi
        if [ "$em_falha" = 1 ]; then fechar_janela "$fim" 0; fi
        ultimo_ok="$fim"
        if [ "$versao" != "-" ] && [ -n "$versao" ]; then
          if [ -z "$versao_inicial" ]; then
            versao_inicial="$versao"
            hora "$fim"; versao_t="$fim"
            mudancas+=("primeira resposta com versão às $HORA: $versao")
          elif [ "$versao" != "$versao_atual" ]; then
            hora "$versao_t"; t="$HORA"
            hora "$fim"
            mudancas+=("mudou de $versao_atual para $versao às $HORA (a última resposta com $versao_atual foi às $t)")
          fi
          versao_atual="$versao"
          versao_t="$fim"
        fi
      else
        falhas=$((falhas + 1))
        if [ -z "${tipos[$tipo]:-}" ]; then ordem+=("$tipo"); fi
        tipos[$tipo]=$(( ${tipos[$tipo]:-0} + 1 ))
        jan_tipos[$tipo]=$(( ${jan_tipos[$tipo]:-0} + 1 ))
        jan_falhas=$((jan_falhas + 1))
        em_falha=1
      fi
    done < "$registros"
  fi

  # Uma requisição sem resposta há pelo menos o limite de travado no fim da medição é o site travado: conta
  # como queda. Abaixo disso, é só a requisição normal que estava em andamento. O limite acompanha o tempo
  # normal de resposta da URL (o dobro da última 2xx, no mínimo LIMITE_PENDENTE_PADRAO_MS), ou é o
  # --limite-travado; nunca passa do --timeout.
  if [ "$LIMITE_FIXO_MS" -gt 0 ]; then
    limite_pend="$LIMITE_FIXO_MS"
  else
    limite_pend=$((2 * ult_ok_dur))
    [ "$limite_pend" -ge "$LIMITE_PENDENTE_PADRAO_MS" ] || limite_pend="$LIMITE_PENDENTE_PADRAO_MS"
  fi
  [ "$limite_pend" -le "$TIMEOUT_MS" ] || limite_pend="$TIMEOUT_MS"
  if [ "$pend_ini" -gt 0 ]; then
    pend_ms=$((FIM_GERAL_MS - pend_ini))
    if [ "$pend_ms" -ge "$limite_pend" ]; then pend_queda=1; fi
  fi
  # Sem 2xx do último sucesso até o fim da medição: o intervalo fica aberto.
  gap=$((FIM_GERAL_MS - ultimo_ok))
  if [ "$em_falha" = 1 ] || [ "$ok" = 0 ] || [ "$pend_queda" = 1 ]; then
    if [ "$gap" -gt "$maior" ]; then maior="$gap"; maior_ini="$ultimo_ok"; maior_fim="$FIM_GERAL_MS"; maior_aberto=1; fi
  fi
  if [ "$em_falha" = 1 ] || [ "$pend_queda" = 1 ]; then fechar_janela "$FIM_GERAL_MS" 1; fi
  QUEDA=0
  if [ "$falhas" -gt 0 ] || [ "$total" = 0 ] || [ "$pend_queda" = 1 ]; then QUEDA=1; fi

  url_visivel "$url"
  printf '\n[%s] %s\n' "$n" "$URL_VISIVEL"
  if [ "$total" = 0 ]; then
    duracao "$((FIM_GERAL_MS - INICIO_MS))"
    printf '  Nenhuma requisição concluída: nenhuma resposta em %s de medição.\n' "$DUR"
    return
  fi
  printf '  Requisições: %d · sucessos (2xx): %d · falhas: %d\n' "$total" "$ok" "$falhas"
  if [ "$pend_queda" = 1 ]; then
    duracao "$limite_pend"; t="$DUR"
    duracao "$pend_ms"
    printf '  Sem resposta no fim da medição: a última requisição esperava havia %s (conta como queda; limite de travado: %s)\n' "$DUR" "$t"
  fi
  if [ "$falhas" = 0 ]; then
    printf '  Falhas por tipo: nenhuma\n'
  else
    printf '  Falhas por tipo:\n'
    for chave in $TIPOS_CONHECIDOS "${ordem[@]}"; do
      [ -n "${tipos[$chave]:-}" ] || continue
      descrever "$chave"
      printf '    %s: %d (%s)\n' "$chave" "${tipos[$chave]}" "$DESCRICAO"
      unset "tipos[$chave]"
    done
  fi
  hora "$maior_ini"; t="$HORA"
  hora "$maior_fim"; duracao "$maior"
  if [ "$ok" = 0 ]; then
    printf '  Maior intervalo sem resposta 2xx: %s, de %s a %s (nenhuma resposta 2xx na medição)\n' "$DUR" "$t" "$HORA"
  elif [ "$maior_aberto" = 1 ]; then
    printf '  Maior intervalo sem resposta 2xx: %s, de %s a %s (fim da medição, sem voltar a 2xx)\n' "$DUR" "$t" "$HORA"
  else
    printf '  Maior intervalo sem resposta 2xx: %s, de %s a %s\n' "$DUR" "$t" "$HORA"
  fi
  if [ "$jan_n" = 0 ]; then
    printf '  Janelas com falha: nenhuma\n'
  else
    printf '  Janelas com falha: %d (da última resposta 2xx antes da falha à primeira depois)\n' "$jan_n"
    for t in "${janelas[@]}"; do printf '    %s\n' "$t"; done
    if [ "$jan_n" -gt "$MAX_JANELAS" ]; then printf '    ... e mais %d janelas\n' "$((jan_n - MAX_JANELAS))"; fi
  fi
  if [ -n "$VERSAO_CABECALHO$VERSAO_TEXTO" ]; then
    if [ "${#mudancas[@]}" = 0 ]; then
      printf '  Versão: nenhuma resposta 2xx trouxe versão\n'
    else
      printf '  Versão:\n'
      for t in "${mudancas[@]}"; do printf '    %s\n' "$t"; done
      if [ "${#mudancas[@]}" = 1 ]; then printf '    não mudou durante a medição\n'; fi
    fi
  fi
}

# -----------------------------------------------------------------------------
# Principal
# -----------------------------------------------------------------------------
agora_ms
INICIO_MS="$AGORA"
FIM_MS=0
[ "$DURACAO_MS" -gt 0 ] && FIM_MS=$((INICIO_MS + DURACAO_MS))

# A trava do Ctrl+C vem antes das mensagens e dos medidores: um Ctrl+C logo no começo também mostra o resumo.
# Os medidores não a herdam (num subshell o trap volta ao padrão, e cada medidor arma o seu).
INTERROMPIDO=0
trap 'INTERROMPIDO=1' INT TERM

duracao "$INTERVALO_MS"; intervalo_legivel="$DUR"
for i in "${!URLS[@]}"; do
  url_visivel "${URLS[$i]}"
  log "[$((i + 1))] $URL_VISIVEL (uma requisição a cada $intervalo_legivel)"
done
if [ "$FIM_MS" -gt 0 ]; then
  duracao "$DURACAO_MS"
  log "medindo por $DUR; Ctrl+C encerra antes e mostra o resumo"
else
  log "medindo até o Ctrl+C, que encerra e mostra o resumo"
fi

PIDS=()
for i in "${!URLS[@]}"; do
  medir "$((i + 1))" "${URLS[$i]}" "$PASTA/registros.$((i + 1))" </dev/null &
  PIDS+=("$!")
done

# Espera em fatias curtas, conferindo o Ctrl+C a cada uma. Um `wait` direto no medidor não serve: se o Ctrl+C
# chega antes de o `wait` começar (durante o lançamento), o `wait` não volta, e sem --duracao o medidor
# nunca termina sozinho.
algum_vivo() {
  local p
  for p in "${PIDS[@]}"; do
    if kill -0 "$p" 2>/dev/null; then return 0; fi
  done
  return 1
}
while [ "$INTERROMPIDO" = 0 ] && algum_vivo; do
  LC_ALL=C sleep 0.2 &
  wait "$!" || true
done
if [ "$INTERROMPIDO" = 1 ]; then
  kill -TERM "${PIDS[@]}" 2>/dev/null || true
  for pid in "${PIDS[@]}"; do
    while kill -0 "$pid" 2>/dev/null; do wait "$pid" || true; done
  done
fi
trap - INT TERM

agora_ms
FIM_GERAL_MS="$AGORA"

hora "$INICIO_MS"; ini_txt="$HORA"
hora "$FIM_GERAL_MS"; duracao "$((FIM_GERAL_MS - INICIO_MS))"
printf 'Medição de queda — resumo\n'
printf 'De %s a %s (%s)' "$ini_txt" "$HORA" "$DUR"
if [ "$INTERROMPIDO" = 1 ]; then printf ', encerrada pelo Ctrl+C\n'; else printf ', encerrada pela duração\n'; fi
duracao "$TIMEOUT_MS"
printf 'Uma requisição a cada %s por URL; timeout de %s.\n' "$intervalo_legivel" "$DUR"

# Queda numa URL (resumir põe em QUEDA): alguma falha, nenhuma requisição concluída ou uma requisição sem
# resposta há pelo menos o limite de travado no fim da medição.
HOUVE_FALHA=0
QUEDA=0
for i in "${!URLS[@]}"; do
  resumir "$((i + 1))" "${URLS[$i]}" "$PASTA/registros.$((i + 1))"
  if [ "$QUEDA" = 1 ]; then HOUVE_FALHA=1; fi
done

[ "$HOUVE_FALHA" = 0 ] || exit 1
exit 0
