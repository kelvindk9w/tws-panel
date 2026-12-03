/**
 * DeployEngine.deploy de projeto Dockerfile com a troca sem queda DESLIGADA (o padrão do tipo), ponta a ponta com o
 * Docker simulado: a versão no ar é parada com calma (`docker stop`, SIGTERM e o prazo padrão) e guardada como
 * `-app-previous`, como no Next.js; se a nova falha (ao subir ou no health check pelo domínio) a anterior volta; no
 * sucesso o `-previous` sai. E o que NÃO muda: Dockerfile com a troca ligada, Next.js e site estático.
 */
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Project } from "@paas/core";
import { bad, FakeDocker } from "./fake-docker.js";

const fake = vi.hoisted(() => ({ current: null as null | { fn: (args: string[], opts?: unknown) => Promise<unknown> } }));
vi.mock("../src/exec.js", () => ({
  run: vi.fn(async (file: string, args: string[], opts?: unknown) => (file === "docker" && fake.current ? fake.current.fn(args, opts) : { code: 0, stdout: "", stderr: "" })),
  runStream: vi.fn(async () => 0),
}));
const healthMock = vi.hoisted(() => vi.fn());
vi.mock("../src/health-check.js", () => ({ waitHealthy: healthMock }));

const { DeployEngine } = await import("../src/engine.js");
const exec = await import("../src/exec.js");

let root: string;
let src: string;
let docker: FakeDocker;
let engine: InstanceType<typeof DeployEngine>;
let upstreams: string[];

const ANTIGA = "VERSAO=antiga";
const app = "paas-loja-app";
const previous = "paas-loja-app-previous";

beforeEach(async () => {
  docker = new FakeDocker();
  fake.current = docker as never;
  healthMock.mockReset();
  healthMock.mockResolvedValue(undefined);
  vi.mocked(exec.runStream).mockReset();
  vi.mocked(exec.runStream).mockResolvedValue(0);
  upstreams = [];
  root = await mkdtemp(path.join(tmpdir(), "paas-df-anterior-"));
  src = path.join(root, "codigo");
  await mkdir(path.join(root, "projects", "loja"), { recursive: true });
  await mkdir(src, { recursive: true });
  await writeFile(path.join(src, "package.json"), JSON.stringify({ scripts: { build: "next build" }, dependencies: { next: "15" } }));
  await writeFile(path.join(src, "package-lock.json"), "{}");
  await writeFile(path.join(src, "index.html"), "<h1>oi</h1>");
  await writeFile(path.join(src, "Dockerfile"), "FROM scratch\n");
  engine = new DeployEngine({
    projectsDir: path.join(root, "projects"),
    caddyDir: path.join(root, "projects", "caddy"),
    nodeImage: "node:22",
    staticImage: "nginx:alpine",
    caddyHttpPort: 80,
    caddyHttpsPort: 443,
    totalMemBytes: () => 2 * 1024 ** 3,
    swapDrainMs: 0,
    swapHealthTimeoutMs: 0,
  });
  engine.caddy.apply = vi.fn(async (targets: Array<{ upstream: string }>) => {
    upstreams.push(...targets.map((t) => t.upstream));
  }) as never;
  engine.caddy.ensureNetwork = vi.fn().mockResolvedValue(undefined) as never;
});
afterEach(async () => {
  fake.current = null;
  await rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
});

function project(type: "node-server" | "dockerfile" | "static", over: Partial<Project> = {}): Project {
  return {
    id: "p1",
    name: "Loja",
    slug: "loja",
    ingestMode: "existing",
    source: src,
    branch: null,
    domain: "loja.localhost",
    websocket: false,
    detection: { type, composeFile: null, outputDir: null, packageManager: "npm", buildCommand: null, proxyService: null, proxyPort: 3000, warnings: [], details: [] },
    proxyService: null,
    proxyPort: null,
    createdAt: "",
    updatedAt: "",
    lastDeployAt: null,
    lastDeployStatus: null,
    deployedBranch: null,
    deployedSource: null,
    ...over,
  } as unknown as Project;
}

const runDeploy = async (p: Project) => {
  const logs: string[] = [];
  const error = await engine.deploy(p, [p], (c) => logs.push(c)).then(
    () => null,
    (e: Error) => e,
  );
  return { logs: logs.join(""), error };
};
const indexOf = (...prefix: string[]) => docker.calls.findIndex((c) => prefix.every((x, i) => c[i] === x));
const ran = (...prefix: string[]) => indexOf(...prefix) >= 0;
/** Versão no ar antes do deploy: identificável pelo ambiente, para saber depois QUAL container ficou como `-app`. */
const liveOld = () => docker.add(app, { aliases: ["loja", app], env: ANTIGA });

describe("Dockerfile com a troca desligada (padrão do tipo)", () => {
  it("guarda a anterior com docker stop gracioso (sem rm -f nem prazo zero) ANTES de subir a nova, e a remove no sucesso", async () => {
    liveOld();
    const { error, logs } = await runDeploy(project("dockerfile"));
    expect(error).toBeNull();
    expect(logs).toContain("Troca sem queda desligada");
    // a atual nunca é derrubada com rm -f (SIGKILL): é renomeada e parada com o prazo padrão do docker stop
    expect(ran("rm", "-f", app)).toBe(false);
    const rename = indexOf("rename", app, previous);
    const stop = docker.calls.findIndex((c) => c[0] === "stop" && c[c.length - 1] === previous);
    const newRun = indexOf("run", "-d");
    expect(rename).toBeGreaterThanOrEqual(0);
    expect(docker.calls[stop]).toEqual(["stop", previous]); // sem -t/--time: SIGTERM e o prazo padrão
    expect(stop).toBeGreaterThan(rename);
    expect(newRun).toBeGreaterThan(stop); // nunca há duas cópias rodando ao mesmo tempo
    expect(logs).toContain("Container anterior parado e guardado");
    // sucesso: a nova está no ar e o -previous saiu
    expect(docker.boxes.get(app)).toMatchObject({ running: true });
    expect(docker.boxes.get(app)!.env).toBeUndefined();
    expect(docker.boxes.has(previous)).toBe(false);
    // o rm -f do -previous ANTES do rename é só a limpeza de uma sobra antiga; o que conta é o do fim
    expect(docker.calls.findLastIndex((c) => c[0] === "rm" && c[2] === previous)).toBeGreaterThan(newRun);
    expect(upstreams).toEqual(["loja:3000"]);
    expect(engine.takeRestored("p1")).toBe(false);
    expect(logs).not.toContain("religada");
  });

  it("o health check pelo domínio reprova: a nova sai, a anterior volta com o nome de sempre e o rollback fica registrado", async () => {
    liveOld();
    healthMock.mockRejectedValue(new Error("health check falhou após 60s (HTTP 502)."));
    const p = project("dockerfile");
    const { error, logs } = await runDeploy(p);
    expect(error?.message).toContain("health check falhou");
    const rmNew = docker.calls.findLastIndex((c) => c[0] === "rm" && c[2] === app);
    expect(rmNew).toBeGreaterThan(indexOf("run", "-d"));
    expect(indexOf("rename", previous, app)).toBeGreaterThan(rmNew);
    expect(indexOf("start", app)).toBeGreaterThan(indexOf("rename", previous, app));
    // quem está no ar é a versão ANTIGA, rodando, e não sobrou -previous
    expect(docker.boxes.get(app)).toMatchObject({ running: true, env: ANTIGA });
    expect(docker.boxes.has(previous)).toBe(false);
    expect(logs).toContain("a versão anterior foi religada e o site continua no ar");
    // a notificação de deploy falho diz a verdade; lido uma vez só
    expect(engine.takeRestored("p1")).toBe(true);
    expect(engine.takeRestored("p1")).toBe(false);
    expect(p.servingPort).toBeUndefined(); // servingPort é só do Next.js
  });

  it("falha do Caddy (etapa 4) também religa a anterior", async () => {
    liveOld();
    engine.caddy.apply = vi.fn().mockRejectedValue(new Error("caddy reload falhou")) as never;
    const { error } = await runDeploy(project("dockerfile"));
    expect(error?.message).toMatch(/caddy/);
    expect(docker.boxes.get(app)).toMatchObject({ running: true, env: ANTIGA });
    expect(engine.takeRestored("p1")).toBe(true);
  });

  it("a nova nem sobe (docker run falha): a anterior volta e o rollback fica registrado", async () => {
    liveOld();
    docker.failWhen = (a) => (a[0] === "run" ? bad("no space left on device") : undefined);
    const { error, logs } = await runDeploy(project("dockerfile"));
    expect(error?.message).toMatch(/falha ao subir o container: no space left/);
    expect(docker.boxes.get(app)).toMatchObject({ running: true, env: ANTIGA });
    expect(docker.boxes.has(previous)).toBe(false);
    expect(logs).toContain("religada");
    expect(engine.takeRestored("p1")).toBe(true);
    expect(healthMock).not.toHaveBeenCalled();
  });

  it("o docker stop da anterior falha e ela segue rodando: a nova NÃO sobe, a anterior volta ao nome -app e segue atendendo", async () => {
    liveOld();
    docker.failWhen = (a) => (a[0] === "stop" ? bad("permission denied") : undefined);
    const { error, logs } = await runDeploy(project("dockerfile"));
    expect(error?.message).toBe("não consegui parar a versão anterior (permission denied); ela segue no ar e a nova não foi iniciada.");
    expect(ran("run", "-d")).toBe(false); // as duas nunca ficam no ar com o mesmo apelido
    expect(healthMock).not.toHaveBeenCalled();
    expect(docker.boxes.get(app)).toMatchObject({ running: true, env: ANTIGA });
    expect(docker.boxes.has(previous)).toBe(false);
    expect(ran("start", app)).toBe(false); // ela nunca parou: só volta ao nome
    expect(logs).not.toContain("parado e guardado");
    expect(logs).toContain("Não consegui parar a versão anterior (permission denied)");
    expect(logs).toContain("não chegou a parar");
    expect(engine.takeRestored("p1")).toBe(true);
  });

  it("o docker stop devolve erro mas a anterior parou de fato (ex.: prazo do cliente): o deploy segue normal", async () => {
    liveOld();
    docker.failWhen = (a) => {
      if (a[0] !== "stop") return undefined;
      docker.boxes.get(a[1]!)!.running = false;
      return bad("context deadline exceeded");
    };
    const { error, logs } = await runDeploy(project("dockerfile"));
    expect(error).toBeNull();
    expect(logs).toContain("parado e guardado");
    expect(docker.boxes.get(app)!.env).toBeUndefined();
    expect(docker.boxes.has(previous)).toBe(false);
  });

  it("o docker stop falha e não dá para confirmar o estado da anterior: aborta antes de subir a nova", async () => {
    liveOld();
    docker.failWhen = (a) => (a[0] === "stop" || (a[0] === "inspect" && a[a.length - 1] === previous) ? bad("daemon ocupado") : undefined);
    const { error } = await runDeploy(project("dockerfile"));
    expect(error?.message).toMatch(/não consegui parar a versão anterior \(daemon ocupado\)/);
    expect(ran("run", "-d")).toBe(false);
    expect(docker.boxes.get(app)).toMatchObject({ running: true, env: ANTIGA });
    expect(docker.boxes.has(previous)).toBe(false);
  });

  it("religar a anterior falha: mensagem honesta, nada registrado como restaurado e o erro original segue", async () => {
    liveOld();
    healthMock.mockRejectedValue(new Error("health check falhou"));
    docker.failWhen = (a) => (a[0] === "start" ? bad("cannot start") : undefined);
    const { error, logs } = await runDeploy(project("dockerfile"));
    expect(error?.message).toContain("health check falhou");
    expect(logs).toContain("não consegui religar a versão anterior (cannot start)");
    expect(engine.takeRestored("p1")).toBe(false);
  });

  it("o build falha: a versão no ar nem é tocada (sem rename, stop ou rm)", async () => {
    liveOld();
    vi.mocked(exec.runStream).mockResolvedValue(1);
    const { error } = await runDeploy(project("dockerfile"));
    expect(error?.message).toMatch(/docker build falhou/);
    expect(docker.calls.some((c) => ["rename", "stop", "rm"].includes(c[0]!))).toBe(false);
    expect(docker.boxes.get(app)).toMatchObject({ running: true, env: ANTIGA });
  });

  it("primeiro deploy (nada no ar) que reprova: não há o que religar, nada é inventado e a nova fica para diagnóstico", async () => {
    healthMock.mockRejectedValue(new Error("health check falhou"));
    const { error, logs } = await runDeploy(project("dockerfile"));
    expect(error?.message).toContain("health check falhou");
    expect(ran("rename", previous, app)).toBe(false);
    expect(ran("start", app)).toBe(false);
    expect(logs).not.toContain("religada");
    expect(logs).not.toContain("não havia versão anterior");
    expect(docker.boxes.has(app)).toBe(true);
    expect(engine.takeRestored("p1")).toBe(false);
  });

  it("um -previous esquecido por um deploy antigo sai antes de guardar a versão atual no lugar dele", async () => {
    liveOld();
    docker.add(previous, { running: false, env: "VERSAO=velhissima" });
    healthMock.mockRejectedValue(new Error("health check falhou"));
    await runDeploy(project("dockerfile"));
    // o rollback devolve a versão que estava no ar, não a sobra velha
    expect(docker.boxes.get(app)).toMatchObject({ running: true, env: ANTIGA });
  });

  it("um deploy bom depois de um que reverteu não religa nada e limpa o registro", async () => {
    liveOld();
    healthMock.mockRejectedValueOnce(new Error("health check falhou"));
    const p = project("dockerfile");
    await runDeploy(p);
    expect(engine.takeRestored("p1")).toBe(true);
    const { error } = await runDeploy(p);
    expect(error).toBeNull();
    expect(docker.boxes.get(app)!.env).toBeUndefined();
    expect(docker.boxes.has(previous)).toBe(false);
    expect(engine.takeRestored("p1")).toBe(false);
  });
});

describe("o que não muda", () => {
  it("Dockerfile com a troca ligada: a nova sobe AO LADO da atual (nada é parado antes) e a anterior só sai no fim", async () => {
    liveOld();
    const { error } = await runDeploy(project("dockerfile", { zeroDowntime: true }));
    expect(error).toBeNull();
    const newRun = indexOf("run", "-d");
    expect(docker.calls[newRun]).toContain("paas-loja-app-next");
    // a atual só é renomeada/parada DEPOIS da nova subir (fase 4), nunca antes
    expect(indexOf("rename", app, previous)).toBeGreaterThan(newRun);
    expect(docker.calls.findIndex((c) => c[0] === "stop")).toBeGreaterThan(newRun);
    expect(upstreams).toEqual(["loja--a:3000", "loja:3000"]);
    expect(docker.boxes.has(previous)).toBe(false);
  });

  it("Dockerfile com a troca ligada e a nova sem saúde: a atual segue sem nunca parar (nada de rollback clássico)", async () => {
    liveOld();
    docker.probeStatus = null;
    const { error, logs } = await runDeploy(project("dockerfile", { zeroDowntime: true }));
    expect(error?.message).toMatch(/não ficou saudável/);
    expect(ran("stop", app)).toBe(false);
    expect(ran("rename", app, previous)).toBe(false);
    expect(ran("rm", "-f", app)).toBe(false);
    expect(logs).not.toContain("religada");
    expect(docker.boxes.get(app)).toMatchObject({ running: true, env: ANTIGA });
    expect(engine.takeRestored("p1")).toBe(true);
  });

  it("Next.js com a troca desligada: o mesmo caminho de antes (guarda, para e religa se falhar)", async () => {
    liveOld();
    healthMock.mockRejectedValue(new Error("health check falhou"));
    const p = project("node-server", { zeroDowntime: false });
    const { error } = await runDeploy(p);
    expect(error).not.toBeNull();
    expect(docker.calls.find((c) => c[0] === "stop")).toEqual(["stop", previous]);
    expect(docker.boxes.get(app)).toMatchObject({ running: true, env: ANTIGA });
    expect(engine.takeRestored("p1")).toBe(true);
    expect(p.servingPort).toBe(3000); // só o Next.js grava a porta da versão que ficou no ar
  });

  it("Next.js sem troca segue a MESMA regra: o stop da anterior falha → a nova não sobe e a anterior segue no ar, na porta dela", async () => {
    liveOld();
    docker.failWhen = (a) => (a[0] === "stop" ? bad("permission denied") : undefined);
    const p = project("node-server", { zeroDowntime: false });
    const { error, logs } = await runDeploy(p);
    expect(error?.message).toMatch(/não consegui parar a versão anterior \(permission denied\)/);
    expect(ran("run", "-d")).toBe(false);
    expect(docker.boxes.get(app)).toMatchObject({ running: true, env: ANTIGA });
    expect(docker.boxes.has(previous)).toBe(false);
    expect(logs).not.toContain("parado e guardado");
    // no Next.js o registro da volta é a porta da versão que ficou no ar (servingPort → previousRestored)
    expect(p.servingPort).toBe(3000);
  });

  it("site estático com a troca desligada: o container antigo é removido antes (sem -previous nem rollback)", async () => {
    const web = "paas-loja-web";
    docker.add(web, { aliases: ["loja", web], mountSource: path.join(root, "projects", "loja", "site") });
    healthMock.mockRejectedValue(new Error("health check falhou"));
    const { error } = await runDeploy(project("static", { zeroDowntime: false, detection: { type: "static" } as never }));
    expect(error).not.toBeNull();
    expect(ran("rm", "-f", web)).toBe(true);
    expect(docker.calls.some((c) => c.some((a) => a.endsWith("-previous")))).toBe(false);
    expect(engine.takeRestored("p1")).toBe(false);
  });
});
