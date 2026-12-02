/**
 * install.sh numa VPS fora do padrão, dois pontos vistos ao instalar numa VPS nova:
 *  1. Arquitetura: a imagem do painel só funciona em x86_64 (o Dockerfile baixa binários amd64). O instalador
 *     confere `uname -m` antes de tudo — antes do sudo, do pré-flight e de qualquer instalação — e para com uma
 *     mensagem clara em outra arquitetura, mesmo com --force. Aqui roda o install.sh DE VERDADE, com uname, id,
 *     sudo e os instaladores falsos no PATH: no caminho de recusa, nenhum deles pode ser chamado.
 *  2. Comando do túnel SSH: com o SSH fora da 22 (provedor que bloqueia a 22 no firewall de rede dele), o
 *     comando impresso no final leva `-p <porta>`. A porta vem da mesma detecção do hardening
 *     (detect_ssh_ports, no scripts/hardening/lib.sh de verdade), com sshd/ss/systemctl falsos no PATH, e a
 *     sessão SSH de quem instala ($SSH_CONNECTION) tem prioridade. O trecho de verdade do resumo final roda aqui.
 */
import { spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { removeDirSync } from "./helpers/tmp.js";

const raiz = path.resolve(__dirname, "../../..");
const instalador = path.join(raiz, "scripts/install.sh");
const sh = readFileSync(instalador, "utf8");
/** Trecho de cima a baixo do script (do início de `de` até antes de `ate`). */
const trecho = (de: string, ate: string) => {
  const i = sh.indexOf(de);
  const j = sh.indexOf(ate, i);
  expect(i, `início "${de}" não encontrado`).toBeGreaterThan(0);
  expect(j, `fim "${ate}" não encontrado`).toBeGreaterThan(i);
  return sh.slice(i, j);
};

const pastas: string[] = [];
afterEach(() => {
  for (const p of pastas.splice(0)) removeDirSync(p);
});
function ambiente(prefixo: string) {
  const dir = mkdtempSync(path.join(tmpdir(), prefixo));
  pastas.push(dir);
  return dir;
}
function falso(dir: string, nome: string, corpo: string) {
  const arquivo = path.join(dir, nome);
  writeFileSync(arquivo, `#!/bin/bash\n${corpo}\n`);
  chmodSync(arquivo, 0o755);
}

// ---------------------------------------------------------------------------------------------------------------
// 1. Arquitetura
// ---------------------------------------------------------------------------------------------------------------

/** Roda o install.sh inteiro com `uname -m` respondendo `arch` (null = o uname falha). */
function instalar(arch: string | null, args: string[] = [], extra: Record<string, string> = {}) {
  const dir = ambiente("install-arquitetura-");
  const chamadas = path.join(dir, "chamadas.log");
  falso(dir, "uname", arch === null ? "exit 1" : `[ "$1" = "-m" ] && { echo '${arch}'; exit 0; }; echo Linux`);
  // usuário comum: depois da conferência, o instalador se reexecuta pelo sudo (o falso só registra e sai)
  falso(dir, "id", `[ "$1" = "-u" ] && { echo 1000; exit 0; }; exit 0`);
  falso(dir, "sudo", `echo "sudo $*" >> "${chamadas}"; exit 0`);
  for (const nome of ["apt-get", "apt", "curl", "docker", "git", "systemctl", "ss", "sshd"]) {
    falso(dir, nome, `echo "${nome} $*" >> "${chamadas}"; exit 0`);
  }
  const r = spawnSync("/bin/bash", [instalador, ...args], {
    encoding: "utf8",
    cwd: dir,
    env: { PATH: `${dir}:/usr/bin:/bin`, HOME: dir, DOCKER_HOST: "unix:///nonexistent.sock", ...extra },
  });
  return { status: r.status, erro: r.stderr, saida: r.stdout, chamadas: existsSync(chamadas) ? readFileSync(chamadas, "utf8") : "" };
}

describe("install.sh — só instala em x86_64", () => {
  it.each(["aarch64", "arm64", "armv7l"])("%s: para na hora, com a mensagem clara, sem pedir sudo nem instalar nada", (arch) => {
    const r = instalar(arch);
    expect(r.status).toBe(1);
    expect(r.erro).toContain(`[tws-panel][erro]`);
    expect(r.erro).toContain(`Arquitetura não suportada: ${arch}.`);
    expect(r.erro).toContain("só roda em VPS x86_64 (também chamada de amd64, Intel ou AMD)");
    expect(r.erro).toContain("Contrate uma VPS x86_64");
    expect(r.erro).toContain("Nada foi instalado ou alterado.");
    // nem o sudo, nem apt, docker, git, curl: nada roda depois da recusa
    expect(r.chamadas).toBe("");
    expect(r.saida).not.toContain("Pré-flight");
  });

  it("nem --force nem PAAS_FORCE=1 pulam a conferência (não há o que forçar)", () => {
    const comFlag = instalar("aarch64", ["--force"]);
    expect(comFlag.status).toBe(1);
    expect(comFlag.erro).toContain("Arquitetura não suportada: aarch64.");
    expect(comFlag.chamadas).toBe("");
    const comVariavel = instalar("aarch64", [], { PAAS_FORCE: "1" });
    expect(comVariavel.status).toBe(1);
    expect(comVariavel.chamadas).toBe("");
  });

  it("uname que falha ou responde vazio: recusa como 'desconhecida', não segue no escuro", () => {
    for (const arch of [null, ""]) {
      const r = instalar(arch);
      expect(r.status).toBe(1);
      expect(r.erro).toContain("Arquitetura não suportada: desconhecida.");
      expect(r.chamadas).toBe("");
    }
  });

  it.each(["x86_64", "amd64"])("%s: passa e segue para o sudo, preservando a sessão SSH para o comando do túnel", (arch) => {
    const r = instalar(arch, [], { SSH_CONNECTION: "198.51.100.7 51515 203.0.113.10 2222" });
    expect(r.erro).not.toContain("Arquitetura não suportada");
    expect(r.status).toBe(0);
    expect(r.chamadas).toMatch(/^sudo --preserve-env=\S*SSH_CONNECTION\S* bash /m);
    expect(r.chamadas.split("\n").filter(Boolean)).toHaveLength(1);
  });

  it("--help continua funcionando em qualquer arquitetura (só lê, não instala)", () => {
    const r = instalar("aarch64", ["--help"]);
    expect(r.status).toBe(0);
    expect(r.saida).toContain("Uso:");
    expect(r.chamadas).toBe("");
  });

  it("a conferência vem antes do sudo e do pré-flight no script", () => {
    const chamada = sh.indexOf("\ncheck_architecture\n");
    expect(chamada).toBeGreaterThan(0);
    expect(chamada).toBeLessThan(sh.indexOf('exec sudo --preserve-env="$PRESERVED_ENV"'));
    expect(chamada).toBeLessThan(sh.indexOf("# --- 1. Pré-flight check"));
    expect(chamada).toBeLessThan(sh.indexOf("# --- 2. git"));
  });
});

// ---------------------------------------------------------------------------------------------------------------
// 2. Comando do túnel SSH
// ---------------------------------------------------------------------------------------------------------------

interface Tunel {
  /** portas que o `sshd -T` informa (a configuração efetiva) */
  portas: number[];
  /** $SSH_CONNECTION de quem instala */
  sessao?: string;
  chave?: string;
  /** sem o scripts/hardening/lib.sh (pasta do painel incompleta) */
  semLib?: boolean;
}

/** Roda o trecho de verdade do resumo final (montagem do comando + bloco impresso no acesso por túnel). */
function resumoTunel(t: Tunel) {
  const dir = ambiente("install-tunel-porta-");
  falso(dir, "sshd", `[ "$1" = "-T" ] || exit 1; for p in ${t.portas.join(" ")}; do echo "port $p"; done; echo "passwordauthentication no"`);
  // ss e systemctl da máquina de teste não podem entrar (o sshd dela mudaria o resultado)
  falso(dir, "ss", "exit 0");
  falso(dir, "systemctl", "exit 1");
  const script = [
    "set -euo pipefail",
    `APP_DIR='${t.semLib ? dir : raiz}'`,
    `SSH_KEY='${t.chave ?? ""}'`,
    "PORT=9000 TUNNEL_USER=maria PUBLIC_IP=203.0.113.10 TOKEN_QS='?token=abc' TUNNEL_NOTE=''",
    "CYAN='' BOLD='' RESET='' ACCESS_MODE=tunel HTTPS_OK=0",
    trecho('SSH_KEY_OPT=""', 'if [ "$TERMINAL_SOURCE" = "legado" ]'),
    trecho('if [ "$ACCESS_MODE" = "https" ] && [ "$HTTPS_OK" = "1" ]', 'if [ "$SETUP_DONE" = "1" ]'),
    'echo "CMD=$TUNNEL_CMD"',
  ].join("\n");
  const env: Record<string, string> = { PATH: `${dir}:/usr/bin:/bin` };
  if (t.sessao !== undefined) env.SSH_CONNECTION = t.sessao;
  const r = spawnSync("/bin/bash", ["-c", script], { encoding: "utf8", env });
  expect(r.status, r.stderr).toBe(0);
  const cmd = r.stdout.match(/^CMD=(.*)$/m)?.[1] ?? "";
  return { cmd, tela: r.stdout };
}

describe("install.sh — comando do túnel SSH com a porta do SSH desta VPS", () => {
  it("SSH só na 2222: o comando e a alternativa levam -p 2222, e o PuTTY também é avisado", () => {
    const r = resumoTunel({ portas: [2222] });
    expect(r.cmd).toBe("ssh -p 2222 -L 9000:localhost:9000 maria@203.0.113.10");
    expect(r.tela).toContain("      ssh -p 2222 -L 9000:localhost:9000 maria@203.0.113.10");
    expect(r.tela).toContain("       ssh -p 2222 -L 9100:localhost:9000 maria@203.0.113.10");
    expect(r.tela).toContain("Destination localhost:9000, Local. Em Session, Port 2222.)");
    // uma porta só: nada de nota sobre "várias portas"
    expect(r.tela).not.toContain("O SSH desta VPS atende nas portas");
  });

  it("SSH na 22: o comando fica como sempre foi, sem -p", () => {
    const r = resumoTunel({ portas: [22] });
    expect(r.cmd).toBe("ssh -L 9000:localhost:9000 maria@203.0.113.10");
    expect(r.tela).not.toContain("-p ");
    expect(r.tela).toContain("Destination localhost:9000, Local.)");
  });

  it("com a chave informada, o -p vem junto do -i", () => {
    const r = resumoTunel({ portas: [2222], chave: "minha_vps" });
    expect(r.cmd).toBe("ssh -p 2222 -i ~/.ssh/minha_vps -L 9000:localhost:9000 maria@203.0.113.10");
  });

  it("22 e 2222 juntas (a nova em teste), sem saber a sessão: usa a 22 e diz que há outra", () => {
    const r = resumoTunel({ portas: [22, 2222] });
    expect(r.cmd).toBe("ssh -L 9000:localhost:9000 maria@203.0.113.10");
    expect(r.tela).toContain("O SSH desta VPS atende nas portas 22, 2222; o comando acima usa a 22.");
    expect(r.tela).toContain("use o número dela no -p");
  });

  it("22 e 2222 juntas, com quem instala conectado pela 2222: usa a da sessão (comprovadamente aberta)", () => {
    const r = resumoTunel({ portas: [22, 2222], sessao: "198.51.100.7 51515 203.0.113.10 2222" });
    expect(r.cmd).toBe("ssh -p 2222 -L 9000:localhost:9000 maria@203.0.113.10");
    expect(r.tela).toContain("o comando acima usa a 2222.");
  });

  it("sessão pela 22 com o SSH também na 2222: fica sem -p", () => {
    const r = resumoTunel({ portas: [22, 2222], sessao: "198.51.100.7 51515 203.0.113.10 22" });
    expect(r.cmd).toBe("ssh -L 9000:localhost:9000 maria@203.0.113.10");
  });

  it("$SSH_CONNECTION inválido é ignorado (não vira -p estranho)", () => {
    for (const sessao of ["lixo", "1 2 3 abc", "1 2 3 2222;rm"]) {
      const r = resumoTunel({ portas: [2222], sessao });
      expect(r.cmd, sessao).toBe("ssh -p 2222 -L 9000:localhost:9000 maria@203.0.113.10");
    }
  });

  it("sem o lib.sh do hardening: não quebra o resumo; usa a sessão, se houver, senão a 22", () => {
    expect(resumoTunel({ portas: [2222], semLib: true }).cmd).toBe("ssh -L 9000:localhost:9000 maria@203.0.113.10");
    expect(resumoTunel({ portas: [2222], semLib: true, sessao: "198.51.100.7 51515 203.0.113.10 2222" }).cmd).toBe(
      "ssh -p 2222 -L 9000:localhost:9000 maria@203.0.113.10",
    );
  });
});
