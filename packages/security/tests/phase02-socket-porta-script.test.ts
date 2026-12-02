/**
 * Fase 02 e a porta do SSH no ssh.socket (Ubuntu 22.10+, ativação por socket).
 *
 * Achado ao preparar o guia para quem move o SSH para fora da 22 (provedor que bloqueia a 22 no firewall de
 * rede dele): o desfazer (--rollback) e a reversão automática de 5 minutos apagavam a pasta
 * /etc/systemd/system/ssh.socket.d INTEIRA, mesmo quando a fase rodou sem --port (é o que o assistente do painel
 * faz). Ali ficam também o override do operador (`systemctl edit ssh.socket`) e o addresses.conf que o Ubuntu
 * 22.10–23.10 migrou do sshd_config: no próximo reinício o SSH voltava para a 22 e o operador ficava trancado
 * para fora. E com --port, a reversão automática não reiniciava o ssh.socket: o `daemon-reload` só relê os
 * arquivos, o socket seguia escutando só na porta nova — a mesma que tinha trancado o operador.
 *
 * Agora a fase só mexe no arquivo que ELA gravou (marca em /etc/paas) e reinicia o socket quando ele está ativo.
 * Aqui rodam as funções de verdade do lib.sh (ssh_socket_port_write / ssh_socket_port_revert) e o script de
 * reversão automática que a fase 02 gera, com caminhos numa pasta temporária e systemctl/service falsos no PATH.
 * Quem move a porta pelo método do guia (arquivo em sshd_config.d) não depende de nada disso: a Port do sshd se
 * acumula entre os arquivos (nenhum drop-in do painel a apaga) e o gerador do Ubuntu 24.04 refaz o socket a
 * partir dela em cada daemon-reload.
 */
import { spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";

const HARDENING = path.resolve(__dirname, "../../../scripts/hardening");
const LIB = path.join(HARDENING, "lib.sh");
const FASE02 = path.join(HARDENING, "02-ssh.sh");
const fase02 = readFileSync(FASE02, "utf8");

const pastas: string[] = [];
afterEach(() => {
  for (const p of pastas.splice(0)) rmSync(p, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
});

interface Vps {
  raiz: string;
  bin: string;
  socketDir: string;
  conf: string;
  marca: string;
  estado: string;
  backups: string;
  chamadas: string;
}

function vps(): Vps {
  const raiz = mkdtempSync(path.join(tmpdir(), "fase02-socket-"));
  pastas.push(raiz);
  const v: Vps = {
    raiz,
    bin: path.join(raiz, "bin"),
    socketDir: path.join(raiz, "etc/systemd/system/ssh.socket.d"),
    conf: path.join(raiz, "etc/systemd/system/ssh.socket.d/listen.conf"),
    estado: path.join(raiz, "etc/paas"),
    marca: path.join(raiz, "etc/paas/ssh-socket-port-written"),
    backups: path.join(raiz, "var/backups/paas"),
    chamadas: path.join(raiz, "systemctl.log"),
  };
  mkdirSync(v.bin, { recursive: true });
  // systemctl falso: registra cada chamada; is-active responde conforme SOCKET_ATIVO
  const systemctl = path.join(v.bin, "systemctl");
  writeFileSync(
    systemctl,
    `#!/bin/bash\necho "$*" >> "${v.chamadas}"\nif [ "$1" = "is-active" ]; then [ "\${SOCKET_ATIVO:-1}" = "1" ]; exit $?; fi\nexit 0\n`,
  );
  chmodSync(systemctl, 0o755);
  const service = path.join(v.bin, "service");
  writeFileSync(service, `#!/bin/bash\necho "service $*" >> "${v.chamadas}"\nexit 0\n`);
  chmodSync(service, 0o755);
  return v;
}

function escrever(arquivo: string, conteudo: string) {
  mkdirSync(path.dirname(arquivo), { recursive: true });
  writeFileSync(arquivo, conteudo);
}

const chamadas = (v: Vps) => (existsSync(v.chamadas) ? readFileSync(v.chamadas, "utf8").trim().split("\n").filter(Boolean) : []);

/** Roda comandos com o lib.sh de verdade carregado; has_systemd = comSystemd. */
function lib(v: Vps, comandos: string, opts: { comSystemd?: boolean; socketAtivo?: boolean; dryRun?: boolean } = {}) {
  const script = [
    "set -uo pipefail",
    `source '${LIB}'`,
    // os backups antigos dentro de /etc são da máquina de teste, não deste cenário
    "PAAS_BACKUPS_MIGRATED=1",
    `has_systemd() { ${opts.comSystemd === false ? "return 1" : "return 0"}; }`,
    comandos,
  ].join("\n");
  const r = spawnSync("/bin/bash", ["-c", script], {
    encoding: "utf8",
    env: {
      PATH: `${v.bin}:/usr/bin:/bin`,
      PAAS_BACKUP_ROOT: v.backups,
      PAAS_DRY_RUN: opts.dryRun ? "1" : "0",
      SOCKET_ATIVO: opts.socketAtivo === false ? "0" : "1",
    },
  });
  return { status: r.status, saida: `${r.stdout}${r.stderr}` };
}

const reverter = (v: Vps) => `ssh_socket_port_revert '${v.conf}' '${v.marca}'; echo "RET=$?"`;
const gravar = (v: Vps, porta: number) => `ssh_socket_port_write '${v.conf}' '${v.marca}' ${porta}`;
const PAINEL = (porta: number) => `[Socket]\nListenStream=\nListenStream=${porta}\n`;

describe("fase 02 — desfazer só mexe na porta do ssh.socket que a própria fase gravou", () => {
  it("fase aplicada SEM --port (o assistente): o desfazer não toca em nada de ssh.socket.d nem no socket", () => {
    const v = vps();
    escrever(path.join(v.socketDir, "override.conf"), "[Socket]\nListenStream=\nListenStream=2222\n");
    escrever(path.join(v.socketDir, "addresses.conf"), "[Socket]\nListenStream=\nListenStream=0.0.0.0:2222\n");
    escrever(v.conf, "[Socket]\nListenStream=\nListenStream=2200\n"); // um listen.conf do próprio operador
    const r = lib(v, reverter(v));
    expect(r.saida).toContain("RET=1");
    expect(r.saida).toContain("não foi gravada pelo painel");
    expect(readFileSync(path.join(v.socketDir, "override.conf"), "utf8")).toContain("ListenStream=2222");
    expect(readFileSync(path.join(v.socketDir, "addresses.conf"), "utf8")).toContain("0.0.0.0:2222");
    expect(readFileSync(v.conf, "utf8")).toContain("ListenStream=2200");
    expect(chamadas(v)).toEqual([]);
  });

  it("com --port: grava só o listen.conf; o desfazer o remove, mantém o override do operador e reinicia o socket", () => {
    const v = vps();
    escrever(path.join(v.socketDir, "override.conf"), "[Socket]\nBacklog=64\n");
    let r = lib(v, gravar(v, 2222));
    expect(r.status).toBe(0);
    expect(readFileSync(v.conf, "utf8")).toBe(PAINEL(2222));
    expect(existsSync(v.marca)).toBe(true);

    r = lib(v, reverter(v));
    expect(r.saida).toContain("RET=0");
    expect(existsSync(v.conf)).toBe(false);
    expect(existsSync(v.marca)).toBe(false);
    expect(readFileSync(path.join(v.socketDir, "override.conf"), "utf8")).toContain("Backlog=64");
    // relê os arquivos E reinicia o socket: sem o restart ele seguiria escutando só na porta da fase
    expect(chamadas(v)).toEqual(["daemon-reload", "is-active --quiet ssh.socket", "restart ssh.socket"]);
  });

  it("listen.conf do operador com o mesmo nome: --port guarda uma cópia e o desfazer devolve o dele", () => {
    const v = vps();
    const doOperador = "[Socket]\nListenStream=\nListenStream=2222\n";
    escrever(v.conf, doOperador);
    lib(v, gravar(v, 3333));
    expect(readFileSync(v.conf, "utf8")).toBe(PAINEL(3333));
    const r = lib(v, reverter(v));
    expect(r.saida).toContain("RET=0");
    expect(readFileSync(v.conf, "utf8")).toBe(doOperador);
    expect(existsSync(v.marca)).toBe(false);
    // a cópia fica fora da pasta *.d (dentro dela o systemd a leria)
    expect(readdirSync(v.socketDir)).toEqual(["listen.conf"]);
    expect(readdirSync(path.join(v.backups, v.socketDir)).some((f) => f.startsWith("listen.conf.paas-backup."))).toBe(true);
  });

  it("pasta ssh.socket.d criada só para a porta da fase: some junto, como era antes", () => {
    const v = vps();
    lib(v, gravar(v, 2222));
    lib(v, reverter(v));
    expect(existsSync(v.socketDir)).toBe(false);
  });

  it("ssh.socket inativo (Ubuntu 22.04, quem atende é o ssh.service): relê, mas não liga o socket", () => {
    const v = vps();
    lib(v, gravar(v, 2222));
    lib(v, reverter(v), { socketAtivo: false });
    expect(chamadas(v)).toEqual(["daemon-reload", "is-active --quiet ssh.socket"]);
    expect(chamadas(v)).not.toContain("restart ssh.socket");
  });

  it("sem systemd: desfaz o arquivo e não chama o systemctl", () => {
    const v = vps();
    lib(v, gravar(v, 2222));
    const r = lib(v, reverter(v), { comSystemd: false });
    expect(r.saida).toContain("RET=0");
    expect(existsSync(v.conf)).toBe(false);
    expect(chamadas(v)).toEqual([]);
  });

  it("simulação (--dry-run): nem grava nem desfaz nada", () => {
    const v = vps();
    let r = lib(v, gravar(v, 2222), { dryRun: true });
    expect(r.saida).toContain(`[dry-run] gravaria ${v.conf} com ListenStream=2222`);
    expect(existsSync(v.conf)).toBe(false);
    expect(existsSync(v.marca)).toBe(false);

    lib(v, gravar(v, 2222));
    r = lib(v, reverter(v), { dryRun: true });
    expect(r.saida).toContain("[dry-run]");
    expect(readFileSync(v.conf, "utf8")).toBe(PAINEL(2222));
    expect(existsSync(v.marca)).toBe(true);
    expect(chamadas(v).filter((c) => c.startsWith("restart"))).toEqual([]);
  });
});

/**
 * O script de reversão automática que a fase 02 grava e agenda (corpo do heredoc de verdade), gerado com os
 * caminhos da pasta temporária e executado como o `at` executaria.
 */
function reversaoAutomatica(v: Vps) {
  const inicio = fase02.indexOf('cat > "$REVERT_SCRIPT" <<EOF\n');
  const fim = fase02.indexOf("\nEOF\n", inicio);
  expect(inicio, "heredoc da reversão não encontrado").toBeGreaterThan(0);
  const corpo = fase02.slice(inicio + 'cat > "$REVERT_SCRIPT" <<EOF\n'.length, fim);
  const dropin = path.join(v.raiz, "etc/ssh/sshd_config.d/40-paas-hardening.conf");
  const gerar = [
    `DROPIN='${dropin}'`,
    `OLD_DROPIN='${path.join(v.raiz, "etc/ssh/sshd_config.d/99-paas-hardening.conf")}'`,
    `OLD_DROPIN_MARK='${path.join(v.estado, "ssh-old-dropin-removed")}'`,
    `SOCKET_PORT_CONF='${v.conf}'`,
    `SOCKET_PORT_MARK='${v.marca}'`,
    `PAAS_STATE_DIR='${v.estado}'`,
    "PAAS_ROLLBACK_DELAY=300",
    `cat <<EOF\n${corpo}\nEOF`,
  ].join("\n");
  // $0 = o 02-ssh.sh de verdade: o script gerado carrega o lib.sh da mesma pasta
  const gerado = spawnSync("/bin/bash", ["-c", gerar, FASE02], { encoding: "utf8" });
  expect(gerado.status, gerado.stderr).toBe(0);
  const arquivo = path.join(v.raiz, "revert-ssh.sh");
  writeFileSync(arquivo, gerado.stdout);
  escrever(dropin, "# Gerenciado pelo painel PaaS (02-ssh.sh)\nPasswordAuthentication no\n");
  const r = spawnSync("/bin/bash", [arquivo], {
    encoding: "utf8",
    env: { PATH: `${v.bin}:/usr/bin:/bin`, PAAS_BACKUP_ROOT: v.backups, SOCKET_ATIVO: "1" },
  });
  return { status: r.status, saida: `${r.stdout}${r.stderr}`, script: gerado.stdout, dropin };
}

describe("fase 02 — reversão automática de 5 minutos", () => {
  it("fase sem --port: devolve o SSH e deixa o override de porta do operador onde está", () => {
    const v = vps();
    escrever(path.join(v.socketDir, "override.conf"), "[Socket]\nListenStream=\nListenStream=2222\n");
    const r = reversaoAutomatica(v);
    expect(r.saida).toContain("[paas-rollback] SSH revertido");
    expect(existsSync(r.dropin)).toBe(false);
    expect(readFileSync(path.join(v.socketDir, "override.conf"), "utf8")).toContain("ListenStream=2222");
    expect(chamadas(v)).not.toContain("restart ssh.socket");
  });

  it("fase com --port: remove só a porta da fase e reinicia o socket (quando há systemd)", () => {
    const v = vps();
    escrever(path.join(v.socketDir, "override.conf"), "[Socket]\nBacklog=64\n");
    lib(v, gravar(v, 3333));
    const r = reversaoAutomatica(v);
    expect(r.saida).toContain("[paas-rollback] SSH revertido");
    expect(existsSync(v.conf)).toBe(false);
    expect(existsSync(v.marca)).toBe(false);
    expect(existsSync(path.join(v.socketDir, "override.conf"))).toBe(true);
    // o script gerado decide pelo /run/systemd/system da máquina que o roda
    if (existsSync("/run/systemd/system")) expect(chamadas(v)).toContain("restart ssh.socket");
  });

  it("nenhum caminho da fase apaga a pasta ssh.socket.d inteira", () => {
    expect(fase02).not.toMatch(/rm -rf[^\n]*ssh\.socket\.d/);
    // desfazer manual, reversão automática e aplicação usam as funções do lib.sh
    expect(fase02.match(/ssh_socket_port_revert "\$SOCKET_PORT_CONF" "\$SOCKET_PORT_MARK"/g)).toHaveLength(2);
    expect(fase02).toContain('ssh_socket_port_write "$SOCKET_PORT_CONF" "$SOCKET_PORT_MARK" "$SSH_PORT"');
  });
});
