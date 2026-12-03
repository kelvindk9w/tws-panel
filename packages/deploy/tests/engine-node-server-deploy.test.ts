/**
 * DeployEngine.deploy com tipo node-server, ponta a ponta com dublês (exec, health check, Caddy):
 * rollback do container antigo, poda só depois de saudável, .env do painel fora do contexto
 * do build e limpeza do segredo mesmo quando o build estoura o tempo.
 */
import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Project } from "@paas/core";

interface Call {
  file: string;
  args: string[];
}
const calls: Call[] = [];
const events: string[] = [];
let startFails = false;

vi.mock("../src/exec.js", () => ({
  run: vi.fn(async (file: string, args: string[]) => {
    calls.push({ file, args });
    events.push(`run:${args.slice(0, 2).join(" ")}`);
    if (args[0] === "start" && startFails) return { code: 1, stdout: "", stderr: "cannot start" };
    return { code: 0, stdout: "", stderr: "" };
  }),
  runStream: vi.fn(async (file: string, args: string[]) => {
    calls.push({ file, args });
    events.push("build");
    return 0;
  }),
}));
const healthMock = vi.hoisted(() => vi.fn());
vi.mock("../src/health-check.js", () => ({ waitHealthy: healthMock }));

const { DeployEngine } = await import("../src/engine.js");
const exec = await import("../src/exec.js");

let root: string;
let projectsDir: string;
let src: string;
let workDir: string;
let engine: InstanceType<typeof DeployEngine>;
let applyMock: ReturnType<typeof vi.fn>;

beforeEach(async () => {
  vi.mocked(exec.run).mockImplementation(async (file: string, args: string[]) => {
    calls.push({ file, args });
    events.push(`run:${args.slice(0, 2).join(" ")}`);
    return { code: 0, stdout: "", stderr: "" };
  });
  calls.length = 0;
  events.length = 0;
  startFails = false;
  healthMock.mockReset();
  healthMock.mockResolvedValue(undefined);
  root = await mkdtemp(path.join(tmpdir(), "paas-ns-deploy-"));
  projectsDir = path.join(root, "projects");
  workDir = path.join(projectsDir, "loja");
  src = path.join(root, "codigo");
  await mkdir(workDir, { recursive: true });
  await mkdir(src, { recursive: true });
  await writeFile(path.join(src, "package.json"), JSON.stringify({ scripts: { build: "next build" }, dependencies: { next: "15" } }));
  await writeFile(path.join(src, "package-lock.json"), "{}");
  engine = new DeployEngine({
    projectsDir,
    caddyDir: path.join(projectsDir, "caddy"),
    nodeImage: "node:22",
    staticImage: "nginx:alpine",
    caddyHttpPort: 80,
    caddyHttpsPort: 443,
    totalMemBytes: () => 2 * 1024 ** 3,
  });
  applyMock = vi.fn().mockResolvedValue(undefined);
  engine.caddy.apply = applyMock as never;
  engine.caddy.ensureNetwork = vi.fn().mockResolvedValue(undefined) as never;
});
afterEach(async () => {
  await rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
});

function project(): Project {
  return {
    id: "p1",
    name: "Loja",
    slug: "loja",
    ingestMode: "existing",
    source: src,
    branch: null,
    domain: "loja.localhost",
    websocket: false,
    detection: {
      type: "node-server",
      composeFile: null,
      outputDir: null,
      packageManager: "npm",
      buildCommand: "npm run build",
      proxyService: null,
      proxyPort: 3000,
      warnings: [],
      details: [],
    },
    proxyService: null,
    proxyPort: null,
    createdAt: "",
    updatedAt: "",
    lastDeployAt: null,
    lastDeployStatus: null,
    deployedBranch: null,
    deployedSource: null,
  };
}

const deploy = () => {
  const logs: string[] = [];
  const p = project();
  return { logs, result: engine.deploy(p, [p], (c) => logs.push(c)) };
};
const has = (pred: (a: string[]) => boolean) => calls.some((c) => pred(c.args));

describe("deploy node-server — rollback", () => {
  it("saudável: o container antigo (parado) é removido e a imagem anterior podada, nessa ordem, DEPOIS do health check", async () => {
    healthMock.mockImplementation(async () => {
      events.push("health");
    });
    const { result, logs } = deploy();
    await result;
    const idx = (e: string) => events.indexOf(e);
    expect(idx("health")).toBeGreaterThan(idx("run:run -d"));
    expect(idx("run:rm -f")).toBeGreaterThan(-1);
    const lastRm = events.lastIndexOf("run:rm -f");
    expect(lastRm).toBeGreaterThan(idx("health"));
    expect(idx("run:image prune")).toBeGreaterThan(idx("health"));
    expect(idx("run:builder prune")).toBeGreaterThan(idx("run:image prune"));
    expect(has((a) => a[0] === "rm" && a.includes("paas-loja-app-previous"))).toBe(true);
    expect(logs.join("")).toContain("imagem anterior do projeto (sem uso)");
    expect(logs.join("")).not.toContain("religada");
  });

  it("health check reprova: o novo é removido, o antigo volta (rename + start), nada é podado e o erro segue", async () => {
    healthMock.mockRejectedValue(new Error("health check falhou após 60s (HTTP 502)."));
    const { result, logs } = deploy();
    await expect(result).rejects.toThrow(/health check falhou/);
    const seq = calls.map((c) => c.args.slice(0, 3).join(" "));
    const rmNew = seq.lastIndexOf("rm -f paas-loja-app");
    const rename = seq.indexOf("rename paas-loja-app-previous paas-loja-app");
    const start = seq.indexOf("start paas-loja-app");
    expect(rmNew).toBeGreaterThan(seq.indexOf("run -d --name"));
    expect(rename).toBeGreaterThan(rmNew);
    expect(start).toBeGreaterThan(rename);
    expect(has((a) => a[1] === "prune")).toBe(false);
    expect(logs.join("")).toContain("a versão anterior foi religada e o site continua no ar");
  });

  it("falha do Caddy (etapa 4) também religa o antigo", async () => {
    applyMock.mockRejectedValue(new Error("caddy reload falhou"));
    await expect(deploy().result).rejects.toThrow(/caddy/);
    expect(has((a) => a[0] === "start" && a[1] === "paas-loja-app")).toBe(true);
    expect(healthMock).not.toHaveBeenCalled();
  });

  it("não havia versão anterior (rename falha): avisa e não tenta religar nada", async () => {
    healthMock.mockRejectedValue(new Error("sem resposta"));
    vi.mocked(exec.run).mockImplementation(async (_f: string, args: string[]) => {
      calls.push({ file: "docker", args });
      return args[0] === "rename" ? { code: 1, stdout: "", stderr: "x" } : { code: 0, stdout: "", stderr: "" };
    });
    const { result, logs } = deploy();
    await expect(result).rejects.toThrow(/sem resposta/);
    expect(has((a) => a[0] === "start")).toBe(false);
    expect(logs.join("")).toContain("não havia versão anterior para religar");
  });

  it("religar o antigo falha: mensagem honesta com o erro", async () => {
    startFails = true;
    vi.mocked(exec.run).mockImplementation(async (_f: string, args: string[]) => {
      calls.push({ file: "docker", args });
      return args[0] === "start" ? { code: 1, stdout: "", stderr: "cannot start" } : { code: 0, stdout: "", stderr: "" };
    });
    healthMock.mockRejectedValue(new Error("sem resposta"));
    const { result, logs } = deploy();
    await expect(result).rejects.toThrow();
    expect(logs.join("")).toContain("não consegui religar a versão anterior (cannot start)");
  });

  it("a porta mudou neste deploy e o novo não ficou saudável: o proxy volta para a porta da versão antiga", async () => {
    healthMock.mockRejectedValue(new Error("sem resposta"));
    vi.mocked(exec.run).mockImplementation(async (_f: string, args: string[]) => {
      calls.push({ file: "docker", args });
      if (args[0] === "inspect") return { code: 0, stdout: "NODE_ENV=production\nPORT=3000\nHOSTNAME=0.0.0.0\n", stderr: "" };
      return { code: 0, stdout: "", stderr: "" };
    });
    const p = project();
    p.proxyPort = 4000;
    const logs: string[] = [];
    await expect(engine.deploy(p, [p], (c) => logs.push(c))).rejects.toThrow(/sem resposta/);
    expect(applyMock).toHaveBeenCalledTimes(2);
    const upstreams = (n: number) => (applyMock.mock.calls[n]![0] as Array<{ upstream: string }>).map((t) => t.upstream);
    expect(upstreams(0)).toContain("loja:4000");
    expect(upstreams(1)).toContain("loja:3000");
    expect(logs.join("")).toContain("Proxy reaplicado com a porta da versão anterior (3000)");
  });

  it("depois do rollback com porta mudada o estado reflete o que ficou no ar: refreshProxy mantém a porta antiga; deploy bom limpa", async () => {
    healthMock.mockRejectedValueOnce(new Error("sem resposta"));
    vi.mocked(exec.run).mockImplementation(async (_f: string, args: string[]) => {
      calls.push({ file: "docker", args });
      return { code: 0, stdout: args[0] === "inspect" ? "PORT=3000\n" : "", stderr: "" };
    });
    const p = project();
    p.proxyPort = 4000;
    const logs: string[] = [];
    await expect(engine.deploy(p, [p], (c) => logs.push(c))).rejects.toThrow(/sem resposta/);
    expect(p.servingPort).toBe(3000);
    expect(logs.join("")).toContain("a Porta configurada (4000) não está em uso");
    applyMock.mockClear();
    await engine.syncCaddy([p]);
    expect((applyMock.mock.calls[0]![0] as Array<{ upstream: string }>).map((t) => t.upstream)).toContain("loja:3000");
    await engine.deploy(p, [p], () => undefined);
    expect(p.servingPort).toBeUndefined();
    expect(engine.upstreamFor(p)).toBe("loja:4000");
  });

  it("a PORT lida do container antigo usa âncora: NEXT_PORT=9 antes de PORT=3000 não confunde", async () => {
    healthMock.mockRejectedValue(new Error("sem resposta"));
    vi.mocked(exec.run).mockImplementation(async (_f: string, args: string[]) => {
      calls.push({ file: "docker", args });
      return { code: 0, stdout: args[0] === "inspect" ? "NEXT_PORT=9\nPORT=3000\nXPORT=7\n" : "", stderr: "" };
    });
    const p = project();
    p.proxyPort = 4000;
    await expect(engine.deploy(p, [p], () => undefined)).rejects.toThrow();
    expect(p.servingPort).toBe(3000);
  });

  it("religar o antigo falha: nada é gravado como porta em uso e o proxy não é reaplicado", async () => {
    healthMock.mockRejectedValue(new Error("sem resposta"));
    vi.mocked(exec.run).mockImplementation(async (_f: string, args: string[]) => {
      calls.push({ file: "docker", args });
      if (args[0] === "start") return { code: 1, stdout: "", stderr: "cannot start" };
      return { code: 0, stdout: args[0] === "inspect" ? "PORT=3000\n" : "", stderr: "" };
    });
    const p = project();
    p.proxyPort = 4000;
    await expect(engine.deploy(p, [p], () => undefined)).rejects.toThrow();
    expect(p.servingPort).toBeUndefined();
    expect(applyMock).toHaveBeenCalledTimes(1);
  });

  it("remover o projeto apaga também o container -previous", async () => {
    await engine.remove(project(), () => undefined);
    expect(has((a) => a[0] === "rm" && a.includes("paas-loja-app-previous"))).toBe(true);
  });

  it("a porta é a mesma: o rollback não reaplica o proxy", async () => {
    healthMock.mockRejectedValue(new Error("sem resposta"));
    vi.mocked(exec.run).mockImplementation(async (_f: string, args: string[]) => {
      calls.push({ file: "docker", args });
      return { code: 0, stdout: args[0] === "inspect" ? "PORT=3000\n" : "", stderr: "" };
    });
    await expect(deploy().result).rejects.toThrow();
    expect(applyMock).toHaveBeenCalledTimes(1);
  });

  it("reaplicar o proxy falha: avisa no log e o erro original segue", async () => {
    healthMock.mockRejectedValue(new Error("sem resposta"));
    applyMock.mockResolvedValueOnce(undefined).mockRejectedValueOnce(new Error("caddy fora"));
    vi.mocked(exec.run).mockImplementation(async (_f: string, args: string[]) => {
      calls.push({ file: "docker", args });
      return { code: 0, stdout: args[0] === "inspect" ? "PORT=3000\n" : "", stderr: "" };
    });
    const p = project();
    p.proxyPort = 4000;
    const logs: string[] = [];
    await expect(engine.deploy(p, [p], (c) => logs.push(c))).rejects.toThrow(/sem resposta/);
    expect(logs.join("")).toContain("Não consegui reaplicar o proxy com a porta da versão anterior (3000): caddy fora");
  });

  it("Dockerfile sem a troca também guarda a anterior e a remove no fim, mas sem a poda de imagem do Next.js", async () => {
    const p = project();
    p.detection!.type = "dockerfile";
    await writeFile(path.join(src, "Dockerfile"), "FROM scratch\nEXPOSE 3000\n");
    await engine.deploy(p, [p], () => undefined);
    expect(has((a) => a[0] === "rename" && a[1] === "paas-loja-app" && a[2] === "paas-loja-app-previous")).toBe(true);
    expect(has((a) => a[0] === "stop" && a[1] === "paas-loja-app-previous")).toBe(true);
    expect(has((a) => a[1] === "prune")).toBe(false);
  });
});

describe("deploy node-server — segredos fora do contexto e limpeza", () => {
  const GENERATED = "# Gerado pelo painel (seção Variáveis do projeto) — não editar aqui: edite no painel.";

  it("projeto que era compose: o .env gerado pelo painel é apagado ANTES do build; nada dele entra no contexto", async () => {
    const gravado = `${GENERATED}\nDATABASE_URL='postgres://u:senha-do-compose@db/x'\n`;
    await writeFile(path.join(src, ".env"), gravado);
    await writeFile(path.join(workDir, "paas.dotenv.hash"), createHash("sha256").update(gravado).digest("hex") + "\n");
    let existiaNoBuild: boolean | null = null;
    vi.mocked(exec.runStream).mockImplementationOnce(async (file: string, args: string[]) => {
      calls.push({ file, args });
      existiaNoBuild = existsSync(path.join(src, ".env"));
      return 0;
    });
    const { result, logs } = deploy();
    await result;
    expect(existiaNoBuild).toBe(false);
    expect(existsSync(path.join(workDir, "paas.dotenv.hash"))).toBe(false);
    expect(logs.join("")).toContain("Removido do código o .env que o painel gravou");
    const ignore = await readFile(path.join(workDir, "paas.next.Dockerfile.dockerignore"), "utf8");
    expect(ignore.split("\n")).toEqual(expect.arrayContaining([".env", "**/.env", ".env.*", "**/.env.*"]));
    expect(logs.join("")).not.toContain("senha-do-compose");
  });

  it(".env gerado pelo painel mas editado pelo dono depois NÃO é apagado (só o que bate com o que o painel gravou)", async () => {
    const gravado = `${GENERATED}\nA='1'\n`;
    await writeFile(path.join(workDir, "paas.dotenv.hash"), createHash("sha256").update(gravado).digest("hex") + "\n");
    await writeFile(path.join(src, ".env"), `${gravado}MINHA_CHAVE='do-dono'\n`);
    const { result, logs } = deploy();
    await result;
    expect(await readFile(path.join(src, ".env"), "utf8")).toContain("MINHA_CHAVE");
    expect(logs.join("")).not.toContain("Removido do código o .env");
  });

  it(".env com o cabeçalho do painel mas sem registro do que foi gravado (versão antiga) também fica", async () => {
    await writeFile(path.join(src, ".env"), `${GENERATED}\nA='1'\n`);
    await deploy().result;
    expect(existsSync(path.join(src, ".env"))).toBe(true);
  });

  it(".env do próprio dono (sem o cabeçalho) não é apagado, mas o .dockerignore o deixa de fora do build", async () => {
    await writeFile(path.join(src, ".env"), "SEGREDO_DO_DONO=1\n");
    const { result, logs } = deploy();
    await result;
    expect(await readFile(path.join(src, ".env"), "utf8")).toBe("SEGREDO_DO_DONO=1\n");
    expect(logs.join("")).not.toContain("Removido do código o .env");
    expect(await readFile(path.join(workDir, "paas.next.Dockerfile.dockerignore"), "utf8")).toContain("\n.env\n");
  });

  it("build estoura o tempo (runStream rejeita): o arquivo do segredo é apagado mesmo assim e o erro segue", async () => {
    vi.mocked(exec.runStream).mockImplementationOnce(async (file: string, args: string[]) => {
      calls.push({ file, args });
      expect(existsSync(path.join(workDir, "paas.next.build.env"))).toBe(true);
      throw new Error('Comando "docker" excedeu o tempo limite de 1800s.');
    });
    await expect(deploy().result).rejects.toThrow(/tempo limite/);
    expect(existsSync(path.join(workDir, "paas.next.build.env"))).toBe(false);
    // nada subiu e o antigo não foi tocado
    expect(has((a) => a[0] === "run")).toBe(false);
    expect(has((a) => a[0] === "rename" || a[0] === "stop")).toBe(false);
  });
});

describe("deploy — arquivo grande demais", () => {
  it("package.json acima de 1 MB: o deploy falha com mensagem clara, antes de qualquer docker", async () => {
    await writeFile(path.join(src, "package.json"), JSON.stringify({ dependencies: { next: "15" }, x: "a".repeat(1024 * 1024 + 10) }));
    await expect(deploy().result).rejects.toThrow("package.json maior que 1 MB");
    expect(calls).toHaveLength(0);
  });

  it("next.config acima de 256 KB também", async () => {
    await writeFile(path.join(src, "next.config.js"), "module.exports = {};\n" + "// x\n".repeat(60_000));
    await expect(deploy().result).rejects.toThrow("next.config.js maior que 256 KB");
  });

  it("compose acima de 1 MB (projeto compose)", async () => {
    const p = project();
    p.detection!.type = "compose";
    p.detection!.composeFile = "compose.yml";
    await writeFile(path.join(src, "compose.yml"), "services: {}\n# " + "a".repeat(1024 * 1024 + 10));
    await expect(engine.deploy(p, [p], () => undefined)).rejects.toThrow("compose.yml maior que 1 MB");
  });
});

describe("deploy — tamanho, onde vale", () => {
  const grande = () => JSON.stringify({ dependencies: { next: "15" }, x: "a".repeat(1024 * 1024 + 10) });

  it("site estático com Node (static-node) também recusa package.json acima de 1 MB", async () => {
    await writeFile(path.join(src, "package.json"), grande());
    const p = project();
    p.detection!.type = "static-node";
    await expect(engine.deploy(p, [p], () => undefined)).rejects.toThrow("package.json maior que 1 MB");
  });

  it("compose com package.json grande NÃO é bloqueado pelo tamanho (o painel não o lê)", async () => {
    await writeFile(path.join(src, "package.json"), grande());
    await writeFile(path.join(src, "compose.yml"), "services: {}\n");
    const p = project();
    p.detection!.type = "compose";
    p.detection!.composeFile = "compose.yml";
    const erro = await engine.deploy(p, [p], () => undefined).then(() => "", (e: Error) => e.message);
    expect(erro).not.toContain("maior que");
  });
});

describe("deploy node-server — porta em uso (servingPort)", () => {
  it("o docker run do novo falha: o antigo volta e a porta dele fica gravada (o proxy não cai depois)", async () => {
    vi.mocked(exec.run).mockImplementation(async (_f: string, args: string[]) => {
      calls.push({ file: "docker", args });
      if (args[0] === "run") return { code: 1, stdout: "", stderr: "sem memória" };
      return { code: 0, stdout: args[0] === "inspect" ? "PORT=3000\n" : "", stderr: "" };
    });
    const p = project();
    p.proxyPort = 4000;
    const logs: string[] = [];
    await expect(engine.deploy(p, [p], (c) => logs.push(c))).rejects.toThrow(/falha ao subir o container/);
    expect(p.servingPort).toBe(3000);
    expect(logs.join("")).toContain("a Porta configurada (4000) não está em uso");
    expect(engine.upstreamFor(p)).toBe("loja:3000");
  });

  it("Recriar com deploy revertido não sobe a versão que falhou: recusa com mensagem clara, sem mexer em container", async () => {
    const p = project();
    p.proxyPort = 4000;
    p.servingPort = 3000;
    await expect(engine.recreate(p, () => undefined)).rejects.toThrow(/segue na versão anterior, na porta 3000 \(a Porta configurada agora é 4000\).*revertido ou falhou.*deploy que fique saudável/);
    // voltar o campo Porta ao valor antigo NÃO libera o Recriar
    p.proxyPort = 3000;
    await expect(engine.recreate(p, () => undefined)).rejects.toThrow(/foi revertida/);
    expect(has((a) => a[0] === "run" || a[0] === "rm")).toBe(false);
  });

  it("rollback sem troca de porta também grava servingPort (e o Recriar fica recusado); sem reversão o Recriar segue normal", async () => {
    healthMock.mockRejectedValueOnce(new Error("sem resposta"));
    vi.mocked(exec.run).mockImplementation(async (_f: string, args: string[]) => {
      calls.push({ file: "docker", args });
      return { code: 0, stdout: args[0] === "inspect" ? "PORT=3000\n" : "", stderr: "" };
    });
    const p = project();
    await expect(engine.deploy(p, [p], () => undefined)).rejects.toThrow(/sem resposta/);
    expect(p.servingPort).toBe(3000);
    expect(applyMock).toHaveBeenCalledTimes(1);
    await expect(engine.recreate(p, () => undefined)).rejects.toThrow(/foi revertida/);
    // um deploy saudável limpa o campo e libera o Recriar
    await engine.deploy(p, [p], () => undefined);
    expect(p.servingPort).toBeUndefined();
    calls.length = 0;
    await engine.recreate(p, () => undefined);
    expect(has((a) => a[0] === "run")).toBe(true);
  });
});

describe("deploy node-server — versão no ar ainda na paas-net (instalação de antes da rede do proxy por projeto)", () => {
  // a versão no ar está na paas-net, com PAAS_PROXY_IP de lá; só passa para a rede do projeto depois que a nova sobe
  const legado = () =>
    vi.mocked(exec.run).mockImplementation(async (file: string, args: string[]) => {
      calls.push({ file, args });
      events.push(`run:${args.slice(0, 2).join(" ")}`);
      if (args[0] === "ps" && args.includes("network=paas-net")) return { code: 0, stdout: "velho paas-loja-app\n", stderr: "" };
      if (args[0] === "inspect" && args[2]?.startsWith('{"labels"')) {
        const o = { labels: { "paas.managed": "true", "paas.project": "loja" }, networks: { "paas-net": { Aliases: ["loja"] } }, env: ["PAAS_PROXY_IP=172.18.0.2"] };
        return { code: 0, stdout: JSON.stringify(o), stderr: "" };
      }
      return { code: 0, stdout: "", stderr: "" };
    });
  const tocouPaasNet = () => has((a) => a[0] === "network" && (a[1] === "disconnect" || a[1] === "connect") && (a.includes("paas-net") || a.at(-1) === "velho"));

  it("a nova versão falha: a anterior segue na paas-net, sem ser tocada (nem listada para mover)", async () => {
    legado();
    healthMock.mockRejectedValue(new Error("sem resposta"));
    await expect(deploy().result).rejects.toThrow(/sem resposta/);
    expect(has((a) => a[0] === "ps" && a.includes("network=paas-net"))).toBe(false);
    expect(tocouPaasNet()).toBe(false);
    // a rede do projeto foi criada antes do build (a versão nova nasce nela)
    expect(has((a) => a[0] === "network" && a[1] === "create" && a.at(-1) === "paas-proxy-loja")).toBe(true);
  });

  it("a nova versão sobe: só DEPOIS do health check o que sobrou na paas-net passa para a rede do projeto", async () => {
    legado();
    healthMock.mockImplementation(async () => {
      events.push("health");
    });
    const { result, logs } = deploy();
    await result;
    expect(events.indexOf("run:ps -a")).toBeGreaterThan(events.indexOf("health"));
    expect(has((a) => a[0] === "network" && a[1] === "disconnect" && a[2] === "paas-net" && a[3] === "velho")).toBe(true);
    expect(logs.join("")).toMatch(/paas-loja-app passou da paas-net .* para paas-proxy-loja/);
  });

  it("falha ao passar o que sobrou não derruba o deploy (o site já está no ar): só avisa", async () => {
    legado();
    const base = vi.mocked(exec.run).getMockImplementation()!;
    vi.mocked(exec.run).mockImplementation(async (file: string, args: string[]) =>
      args[0] === "ps" && args.includes("network=paas-net") ? { code: 1, stdout: "", stderr: "daemon ocupado" } : base(file, args),
    );
    const { result, logs } = deploy();
    await result;
    expect(logs.join("")).toMatch(/Aviso: algo do projeto ainda ficou na paas-net \(falha ao ler a rede paas-net: daemon ocupado\); o site está no ar/);
  });
});
