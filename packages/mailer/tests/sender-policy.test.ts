/**
 * O servidor de e-mail exige que o remetente da mensagem seja a própria caixa: as chaves e o script que o painel
 * escreve no config.toml. O comportamento do script dentro do Stalwart real está em sender-policy.docker-real.test.ts
 * (o Sieve não roda fora do Stalwart).
 */
import { createHash } from "node:crypto";
import { describe, expect, it } from "vitest";
import { renderConfigToml, stalwartConfigFingerprint } from "../src/server.js";
import {
  SENDER_POLICY_REPLIES,
  SENDER_POLICY_SCRIPT_ID,
  senderPolicyKeys,
  senderPolicySection,
  senderPolicySieve,
} from "../src/sender-policy.js";

const hook = { url: "http://tws-panel:9100/mail-hook/send", secret: "ab".repeat(32) };

/** Linhas antes da primeira seção `[..]` (chaves soltas, na raiz do TOML). */
function rootLines(toml: string): string[] {
  const lines = toml.split("\n");
  const first = lines.findIndex((l) => l.startsWith("["));
  return lines.slice(0, first);
}

describe("config.toml — remetente da mensagem", () => {
  it("fixa a conferência do envelope e liga o script ao estágio DATA só com login", () => {
    const root = rootLines(renderConfigToml("mail.exemplo.com", "s"));
    expect(root).toContain("session.auth.must-match-sender = true");
    expect(root).toContain(
      `session.data.script = [{if = "!is_empty(authenticated_as)", then = "'${SENDER_POLICY_SCRIPT_ID}'"}, {else = false}]`,
    );
  });

  it("não abre uma seção [session.data] nem [session.auth] (session.data já é definida por chaves com ponto)", () => {
    const toml = renderConfigToml("mail.exemplo.com", "s", ["mail.exemplo.com"], { reportDomain: "exemplo.com", sendHook: hook });
    expect(toml).not.toMatch(/^\[session\.data\]$/m);
    expect(toml).not.toMatch(/^\[session\.auth\]$/m);
    expect(toml).toContain("session.data.add-headers.message-id = true");
  });

  it("o script vem inteiro numa string literal de várias linhas, uma vez só", () => {
    const toml = renderConfigToml("mail.exemplo.com", "s", [], { sendHook: hook });
    const header = `[sieve.trusted.scripts.${SENDER_POLICY_SCRIPT_ID}]`;
    expect(toml.split(header)).toHaveLength(2);
    const after = toml.slice(toml.indexOf(header) + header.length);
    expect(after.startsWith(`\ncontents = '''\n${senderPolicySieve()}\n'''\n`)).toBe(true);
    // O fechamento ''' só aparece no fim: o script não tem a sequência que encerraria a string.
    expect(senderPolicySieve()).not.toContain("'''");
  });

  it("vale sem aviso de envio, sem certificado e sem domínio de relatório (sempre presente)", () => {
    const toml = renderConfigToml("mail.localhost", "s");
    expect(toml).toContain(senderPolicySection().join("\n"));
    for (const key of senderPolicyKeys()) expect(toml).toContain(key);
  });

  it("a impressão digital cobre a regra: é o hash do arquivo que contém o script", () => {
    const input = { hostname: "mail.exemplo.com", certificateHosts: ["mail.exemplo.com"], reportDomain: "exemplo.com" };
    const toml = renderConfigToml(input.hostname, "", input.certificateHosts, { reportDomain: input.reportDomain });
    expect(toml).toContain(SENDER_POLICY_SCRIPT_ID);
    expect(stalwartConfigFingerprint(input)).toBe(createHash("sha256").update(toml).digest("hex"));
  });
});

describe("script Sieve do remetente", () => {
  const script = senderPolicySieve();

  it("declara as extensões que usa", () => {
    expect(script.split("\n")[0]).toBe(
      'require ["variables", "envelope", "reject", "relational", "comparator-i;ascii-numeric"];',
    );
  });

  it("recusa sem From, From sem endereço e From diferente do envelope, nessa ordem", () => {
    const missing = script.indexOf('if not exists "from"');
    const empty = script.indexOf('if address :count "lt" :comparator "i;ascii-numeric" "from" "1"');
    const differs = script.indexOf('if address :all :value "ne" :comparator "i;ascii-casemap" "from" "${envelope.from}"');
    expect(missing).toBeGreaterThanOrEqual(0);
    expect(empty).toBeGreaterThan(missing);
    expect(differs).toBeGreaterThan(empty);
  });

  it("confere o Sender só quando ele existe, com as mesmas duas regras", () => {
    expect(script).toContain('if exists "sender" {');
    expect(script).toContain('address :count "lt" :comparator "i;ascii-numeric" "sender" "1"');
    expect(script).toContain('address :all :value "ne" :comparator "i;ascii-casemap" "sender" "${envelope.from}"');
  });

  it("cada recusa para o script (nada depois dela roda)", () => {
    const rejects = script.split("\n").filter((l) => l.trim().startsWith("reject "));
    const stops = script.split("\n").filter((l) => l.trim() === "stop;");
    expect(rejects).toHaveLength(4);
    expect(stops).toHaveLength(4);
  });

  it("as respostas são 550 5.7.1, ASCII, sem aspas nem quebra de linha (viram a resposta SMTP exata)", () => {
    for (const reply of Object.values(SENDER_POLICY_REPLIES)) {
      expect(reply).toMatch(/^550 5\.7\.1 \S/);
      expect(reply).toMatch(/^[\x20-\x7e]+$/);
      expect(reply).not.toMatch(/["\\]/);
      expect(script).toContain(`reject "${reply}";`);
    }
  });

  it("o script inteiro é ASCII (o config.toml não depende de codificação)", () => {
    expect(script).toMatch(/^[\x0a\x20-\x7e]+$/);
  });
});
