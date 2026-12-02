/**
 * sender-policy.ts — o servidor de e-mail exige que o remetente da mensagem seja a própria caixa.
 *
 * Duas camadas, as duas dentro do Stalwart (não dependem de o painel estar no ar):
 *
 *  1. Envelope: `session.auth.must-match-sender = true`. Numa sessão autenticada, o `MAIL FROM` precisa ser o login
 *     ou um dos endereços (aliases) da mesma conta; senão o Stalwart responde `501 5.5.4`
 *     (crates/smtp/src/inbound/mail.rs da tag v0.11.8). Esse já é o padrão do Stalwart
 *     (crates/common/src/config/smtp/session.rs); o painel fixa o valor para não depender do padrão.
 *
 *  2. Cabeçalho: um script Sieve do interpretador confiável (`sieve.trusted.scripts.<id>`), ligado ao estágio DATA
 *     por `session.data.script` só quando há login (`authenticated_as`). O endereço do `From:` — e do `Sender:`, se
 *     houver — precisa ser o mesmo do `MAIL FROM` (que a camada 1 já prendeu à conta). Diferente, ausente ou sem
 *     endereço legível: `550 5.7.1` com o motivo.
 *
 * Por que comparar com o `MAIL FROM` e não com a lista de aliases da conta: o Sieve do Stalwart v0.11.8 não tem
 * função que leia os endereços da conta (só `authenticated_as` e o envelope; funções em
 * crates/common/src/scripts/functions/mod.rs e plugins/mod.rs). Pôr a lista no config.toml exigiria reiniciar o
 * servidor a cada alias novo. E as bibliotecas de envio usam o mesmo endereço nos dois lugares por padrão (o From vira
 * o envelope). Efeito: um alias da conta é aceito quando o app o usa no envelope e no From; envelope com o login e
 * From com um alias é recusado.
 *
 * Detalhes de comparação (sieve-rs 0.6.0, usado pela v0.11.8):
 *  - o teste `address :all` extrai o endereço do cabeçalho já interpretado (nome de exibição, `<...>`, grupos);
 *  - o comparador padrão `i;ascii-casemap` ignora maiúsculas e minúsculas;
 *  - `:value "ne"` é verdadeiro se QUALQUER endereço do cabeçalho for diferente: vários endereços só passam se todos
 *    forem o do envelope;
 *  - `:count` conta só endereços não vazios: cabeçalho presente sem endereço legível é recusado.
 *
 * Fora do alcance desta regra (de propósito): mensagens que o próprio Stalwart gera (avisos de entrega, relatórios
 * DMARC/TLS) entram direto na fila, sem sessão SMTP; e-mail recebido de fora (porta 25 sem login) não tem
 * `authenticated_as`. O e-mail de teste e os avisos do painel saem com From igual ao envelope.
 *
 * Se o script deixar de compilar numa versão futura, o Stalwart registra o erro e ACEITA a mensagem (o nome do
 * script não acha script): o teste com o Stalwart real (sender-policy.docker-real.test.ts, roda no CI pelo
 * `pnpm test:docker-real`) é a garantia.
 */

/** Nome do script no config.toml (`sieve.trusted.scripts.<id>`). */
export const SENDER_POLICY_SCRIPT_ID = "paas-sender-check";

/** Respostas de recusa (texto ASCII, código SMTP e código estendido da RFC 3463: 5.7.1 = envio não autorizado). */
export const SENDER_POLICY_REPLIES = {
  missingFrom: "550 5.7.1 The message has no From header with an address; it must be the sending mailbox (MAIL FROM).",
  fromMismatch: "550 5.7.1 The From header must be the sending mailbox (the same address as MAIL FROM).",
  senderMismatch: "550 5.7.1 The Sender header must be the sending mailbox (the same address as MAIL FROM).",
} as const;

/** Script Sieve (RFC 5228 + variables 5229, relational 5231, reject 5429). */
export function senderPolicySieve(): string {
  const r = SENDER_POLICY_REPLIES;
  return [
    'require ["variables", "envelope", "reject", "relational", "comparator-i;ascii-numeric"];',
    "",
    "# Sessao autenticada: o From (e o Sender, se houver) e o mesmo endereco do MAIL FROM.",
    'if not exists "from" {',
    `    reject "${r.missingFrom}";`,
    "    stop;",
    "}",
    'if address :count "lt" :comparator "i;ascii-numeric" "from" "1" {',
    `    reject "${r.missingFrom}";`,
    "    stop;",
    "}",
    'if address :all :value "ne" :comparator "i;ascii-casemap" "from" "${envelope.from}" {',
    `    reject "${r.fromMismatch}";`,
    "    stop;",
    "}",
    'if exists "sender" {',
    '    if anyof (address :count "lt" :comparator "i;ascii-numeric" "sender" "1",',
    '              address :all :value "ne" :comparator "i;ascii-casemap" "sender" "${envelope.from}") {',
    `        reject "${r.senderMismatch}";`,
    "        stop;",
    "    }",
    "}",
  ].join("\n");
}

/**
 * Chaves soltas (antes da primeira seção `[..]` do config.toml, como as de entregabilidade): `session.data` já é
 * definido por chaves com ponto (`session.data.add-headers.*`), e uma seção `[session.data]` depois disso é TOML
 * inválido.
 */
export function senderPolicyKeys(): string[] {
  return [
    "session.auth.must-match-sender = true",
    `session.data.script = [{if = "!is_empty(authenticated_as)", then = "'${SENDER_POLICY_SCRIPT_ID}'"}, {else = false}]`,
  ];
}

/**
 * Seção do script: string literal de várias linhas do TOML (sem escapes; o script é fixo e não tem `'''` — o teste
 * confere). Mesma forma dos testes do próprio Stalwart (tests/src/smtp/inbound/rewrite.rs).
 */
export function senderPolicySection(): string[] {
  return [`[sieve.trusted.scripts.${SENDER_POLICY_SCRIPT_ID}]`, "contents = '''", senderPolicySieve(), "'''", ""];
}
