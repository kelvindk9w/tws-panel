/**
 * engine-build-estatico.test.ts — o deploy de um site estático (type=static-node) monta o container de build sem
 * root e prepara o pnpm/yarn pelo corepack numa pasta de /tmp; quando o gerenciador não pode ser preparado, o log e
 * o erro do deploy explicam em português.
 *
 * Sem Docker: `run` e `runStream` são dublês; o dublê do build devolve a saída e o código que cada caso pede.
 */
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { PackageManager, Project } from "@paas/core";
import { PM_PREPARE_FAILED_MARK, staticBuildEnv, staticBuildScript } from "../src/static-build.js";

type Result = { code: number; stdout: string; stderr: string };
const calls: string[][] = [];
/** O que o dublê do build escreve na saída e com que código sai. */
let buildOutput: string[] = [];
let buildCode = 0;
let srcAtual = "";

vi.mock("../src/exec.js", () => ({
  run: vi.fn(async (_file: string, args: string[]): Promise<Result> => {
    calls.push(args);
    return { code: 0, stdout: "", stderr: "" };
  }),
  runStream: vi.fn(async (_file: string, args: string[], onData: (chunk: string) => void) => {
    calls.push(args);
    if (args.includes("run")) {
      for (const chunk of buildOutput) onData(chunk);
      if (buildCode === 0) {
        await mkdir(path.join(srcAtual, "out"), { recursive: true });
        await writeFile(path.join(srcAtual, "out", "index.html"), "<h1>ok</h1>");
      }
    }
    return buildCode;
  }),
}));
const healthMock = vi.hoisted(() => vi.fn());
vi.mock("../src/health-check.js", () => ({ waitHealthy: healthMock }));

const { DeployEngine } = await import("../src/engine.js");

let root: string;
let projectsDir: string;
let src: string;

beforeEach(async () => {
  calls.length = 0;
  buildOutput = [];
  buildCode = 0;
  healthMock.mockReset();
  healthMock.mockResolvedValue(undefined);
  root = await mkdtemp(path.join(tmpdir(), "paas-build-estatico-"));
  projectsDir = path.join(root, "projects");
  src = path.join(root, "codigo");
  srcAtual = src;
  await mkdir(path.join(projectsDir, "site"), { recursive: true });
  await mkdir(src, { recursive: true });
});
afterEach(async () => {
  await rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
});

function project(pm: PackageManager): Project {
  return {
    id: "p1",
    name: "Site",
    slug: "site",
    ingestMode: "existing",
    source: src,
    branch: null,
    domain: "site.localhost",
    websocket: false,
    detection: {
      type: "static-node",
      composeFile: null,
      outputDir: "out",
      packageManager: pm,
      buildCommand: null,
      proxyService: null,
      proxyPort: null,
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

function engine() {
  const e = new DeployEngine({
    projectsDir,
    caddyDir: path.join(projectsDir, "caddy"),
    nodeImage: "node:22@sha256:abc",
    staticImage: "nginx:alpine",
    caddyHttpPort: 80,
    caddyHttpsPort: 443,
    envForProject: async () => ({}),
    buildEnvForProject: async () => ({}),
  });
  e.caddy.apply = vi.fn().mockResolvedValue(undefined) as never;
  e.caddy.ensureNetwork = vi.fn().mockResolvedValue(undefined) as never;
  return e;
}
async function deploy(pm: PackageManager): Promise<{ log: string; error: Error | null }> {
  const logs: string[] = [];
  const p = project(pm);
  let error: Error | null = null;
  await engine()
    .deploy(p, [p], (c) => logs.push(c))
    .catch((e: unknown) => {
      error = e as Error;
    });
  return { log: logs.join(""), error };
}
/** O `docker run` do build (o único com `paas-build-`). */
const buildCall = (): string[] => calls.find((a) => a[0] === "run" && a.includes("paas-build-site"))!;

describe("build estático: o gerenciador vem do corepack sem root", () => {
  it.each(["pnpm", "yarn"] as const)("%s: argv sem root, com o script do corepack e as variáveis fixas do painel", async (pm) => {
    await writeFile(path.join(src, "package.json"), JSON.stringify({ packageManager: pm === "pnpm" ? "pnpm@10.34.7" : "yarn@4.12.0" }));
    const { log, error } = await deploy(pm);
    expect(error).toBeNull();
    const args = buildCall();
    expect(args[args.indexOf("--user") + 1]).toMatch(/^\d+:\d+$/);
    expect(args.at(-1)).toBe(staticBuildScript(pm));
    for (const e of staticBuildEnv(pm)) expect(args).toContain(e);
    expect(args.join("\n")).not.toMatch(/corepack enable &&/);
    expect(log).toContain(`Versão do ${pm}: ${pm === "pnpm" ? "10.34.7" : "4.12.0"}, do campo "packageManager"`);
  });

  it("npm: o comando de sempre, sem corepack nem linha de versão", async () => {
    await writeFile(path.join(src, "package.json"), JSON.stringify({ scripts: { build: "vite build" } }));
    const { log, error } = await deploy("npm");
    expect(error).toBeNull();
    expect(buildCall().at(-1)).toBe("npm install && npm run build");
    expect(buildCall().join("\n")).not.toContain("COREPACK");
    expect(log).not.toContain("Versão do");
  });

  it("sem package.json legível: o build segue e o log diz que vale a versão padrão do corepack", async () => {
    const { log, error } = await deploy("pnpm");
    expect(error).toBeNull();
    expect(log).toContain('o package.json não tem o campo "packageManager"');
  });

  it("gerenciador que não pôde ser baixado (sem rede): log e erro do deploy explicam em português", async () => {
    await writeFile(path.join(src, "package.json"), JSON.stringify({ packageManager: "pnpm@10.34.7" }));
    buildOutput = [
      "[TWS Panel] corepack: preparando o pnpm\n",
      "Error: Error when performing the request to https://registry.npmjs.org/pnpm/-/pnpm-10.34.7.tgz\n",
      `${PM_PREPARE_FAILED_MARK} download\n`,
    ];
    buildCode = 1;
    const { log, error } = await deploy("pnpm");
    expect(error?.message).toMatch(/^build estático falhou: Não foi possível preparar o pnpm pelo corepack/);
    expect(error?.message).toContain("registry.npmjs.org");
    expect(log).toContain("✖ Não foi possível preparar o pnpm pelo corepack");
    // nada foi servido: o nginx do site não chegou a subir
    expect(calls.some((a) => a[0] === "run" && a.includes("nginx:alpine"))).toBe(false);
  });

  it("falha depois da preparação (no build do projeto): o erro de sempre, com o código de saída", async () => {
    await writeFile(path.join(src, "package.json"), JSON.stringify({ packageManager: "yarn@1.22.22" }));
    buildOutput = ["[TWS Panel] corepack: preparando o yarn\n1.22.22\n", "error Command failed with exit code 2.\n"];
    buildCode = 2;
    const { log, error } = await deploy("yarn");
    expect(error?.message).toBe("build estático falhou (exit 2).");
    expect(log).not.toContain("✖");
  });
});
