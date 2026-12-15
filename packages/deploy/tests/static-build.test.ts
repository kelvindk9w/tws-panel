/**
 * static-build.test.ts — o comando do container que constrói um site estático (type=static-node).
 *
 * O build roda sem root (`--user` com o uid do host). O pnpm e o yarn vêm do corepack por links numa pasta de /tmp
 * posta no começo do PATH (o `corepack enable` sem pasta tentava escrever em /usr/local/bin e falhava com EACCES).
 * O npm continua sem corepack. O teste com Docker de verdade está em static-build.docker-real.test.ts.
 */
import { describe, expect, it } from "vitest";
import {
  COREPACK_BIN_DIR,
  COREPACK_HOME_DIR,
  PM_PREPARE_FAILED_MARK,
  explainStaticBuildFailure,
  packageManagerVersionNote,
  staticBuildEnv,
  staticBuildRunArgs,
  staticBuildScript,
} from "../src/static-build.js";

const base = {
  name: "paas-build-site",
  uid: 1000,
  gid: 1001,
  envFile: null,
  logArgs: ["--log-driver", "json-file"],
  src: "/srv/projetos/site/src",
  image: "node:22@sha256:abc",
};
/** O valor de cada `-e` do argv. */
const envOf = (args: string[]): string[] => args.flatMap((a, i) => (args[i - 1] === "-e" ? [a] : []));

describe("script do build estático", () => {
  it.each(["pnpm", "yarn"] as const)("%s: links do corepack numa pasta de /tmp no começo do PATH, nunca em /usr/local/bin", (pm) => {
    const script = staticBuildScript(pm);
    expect(script).toContain(`corepack enable --install-directory ${COREPACK_BIN_DIR} ${pm}`);
    expect(script).toContain(`export PATH="${COREPACK_BIN_DIR}:$PATH"`);
    expect(COREPACK_BIN_DIR.startsWith("/tmp/")).toBe(true);
    // o defeito: `corepack enable` sem pasta grava em /usr/local/bin (de root na imagem)
    expect(script).not.toMatch(/corepack enable(?! --install-directory)/);
    expect(script).not.toContain("/usr/local");
  });

  it.each(["pnpm", "yarn"] as const)("%s: prepara (enable e versão), depois instala e constrói, nessa ordem", (pm) => {
    const lines = staticBuildScript(pm).split("\n");
    const at = (needle: string): number => lines.findIndex((l) => l.includes(needle));
    expect(at("corepack enable")).toBe(0);
    expect(at("export PATH")).toBe(1);
    expect(at(`${pm} --version`)).toBeGreaterThan(at("export PATH"));
    expect(lines.at(-1)).toBe(`${pm} install && ${pm} build`);
  });

  it.each(["pnpm", "yarn"] as const)("%s: falha ao preparar o gerenciador marca o log e encerra antes da instalação", (pm) => {
    const lines = staticBuildScript(pm).split("\n");
    expect(lines[0]).toContain(`|| { echo "${PM_PREPARE_FAILED_MARK} enable" >&2; exit 1; }`);
    expect(lines.find((l) => l.startsWith(`${pm} --version`))).toBe(`${pm} --version || { echo "${PM_PREPARE_FAILED_MARK} download" >&2; exit 1; }`);
  });

  it("instalação igual à de antes: sem forçar o lockfile congelado (pnpm e yarn clássico ou berry usam o mesmo comando)", () => {
    // o yarn berry e o clássico saem do mesmo script: a versão vem do packageManager pelo corepack
    expect(staticBuildScript("pnpm")).not.toMatch(/frozen|immutable/);
    expect(staticBuildScript("yarn")).not.toMatch(/frozen|immutable/);
  });

  it("npm: o mesmo de sempre, sem corepack", () => {
    expect(staticBuildScript("npm")).toBe("npm install && npm run build");
  });
});

describe("ambiente do container de build", () => {
  it("npm: só o HOME em /tmp", () => {
    expect(staticBuildEnv("npm")).toEqual(["HOME=/tmp"]);
  });

  it.each(["pnpm", "yarn"] as const)("%s: cache do corepack em /tmp, sem pergunta de download e sem gravar no package.json", (pm) => {
    expect(staticBuildEnv(pm)).toEqual([
      "HOME=/tmp",
      `COREPACK_HOME=${COREPACK_HOME_DIR}`,
      "COREPACK_ENABLE_DOWNLOAD_PROMPT=0",
      "COREPACK_ENABLE_AUTO_PIN=0",
    ]);
    expect(COREPACK_HOME_DIR.startsWith("/tmp/")).toBe(true);
  });
});

describe("argv do docker run do build estático", () => {
  it("pnpm: sem root, código em /app, imagem fixada, script do corepack e variáveis fixas do painel", () => {
    const args = staticBuildRunArgs({ ...base, pm: "pnpm" });
    expect(args.slice(0, 6)).toEqual(["run", "--rm", "--name", "paas-build-site", "--user", "1000:1001"]);
    expect(envOf(args)).toEqual(staticBuildEnv("pnpm"));
    expect(args).toContain("--log-driver");
    expect(args.slice(args.indexOf("-v"), args.indexOf("-v") + 4)).toEqual(["-v", `${base.src}:/app`, "-w", "/app"]);
    expect(args.slice(-4)).toEqual([base.image, "sh", "-c", staticBuildScript("pnpm")]);
    expect(args).not.toContain("--env-file");
    expect(args).not.toContain("--privileged");
    expect(args).not.toContain("root");
  });

  it("yarn (clássico ou berry): o mesmo formato, com o script do yarn", () => {
    const args = staticBuildRunArgs({ ...base, pm: "yarn" });
    expect(envOf(args)).toEqual(staticBuildEnv("yarn"));
    expect(args.at(-1)).toBe(staticBuildScript("yarn"));
  });

  it("npm: só HOME=/tmp e o comando de sempre", () => {
    const args = staticBuildRunArgs({ ...base, pm: "npm" });
    expect(envOf(args)).toEqual(["HOME=/tmp"]);
    expect(args.at(-1)).toBe("npm install && npm run build");
  });

  it("variáveis de build vão pelo arquivo (só o caminho no argv), depois das variáveis do painel", () => {
    const args = staticBuildRunArgs({ ...base, pm: "pnpm", envFile: "/srv/trabalho/site/paas.build.env" });
    const i = args.indexOf("--env-file");
    expect(args[i + 1]).toBe("/srv/trabalho/site/paas.build.env");
    expect(i).toBeGreaterThan(args.lastIndexOf("-e"));
  });
});

describe("de onde vem a versão do gerenciador (linha do log)", () => {
  const pj = (o: unknown): string => JSON.stringify(o);

  it("npm: nada a dizer", () => {
    expect(packageManagerVersionNote(pj({ packageManager: "npm@10.0.0" }), "npm")).toBe("");
  });

  it("packageManager do mesmo gerenciador: mostra a versão (sem o hash) e que ele é conferido", () => {
    expect(packageManagerVersionNote(pj({ packageManager: "pnpm@10.34.7" }), "pnpm")).toBe(
      'Versão do pnpm: 10.34.7, do campo "packageManager" do package.json (o corepack baixa essa versão).\n',
    );
    const comHash = packageManagerVersionNote(pj({ packageManager: `yarn@4.12.0+sha512.${"a".repeat(128)}` }), "yarn");
    expect(comHash).toContain("Versão do yarn: 4.12.0,");
    expect(comHash).toContain("confere o hash");
    expect(comHash).not.toContain("sha512");
  });

  it("sem packageManager: vale a padrão do corepack, com a dica de como fixar", () => {
    const pnpm = packageManagerVersionNote(pj({ name: "x" }), "pnpm");
    expect(pnpm).toContain('não tem o campo "packageManager"');
    expect(pnpm).toContain("no pnpm é a mais recente publicada");
    expect(pnpm).toContain('"packageManager": "pnpm@<versão>"');
    expect(packageManagerVersionNote(pj({ name: "x" }), "yarn")).toContain("no yarn é a 1.x clássica");
    expect(packageManagerVersionNote(pj({ packageManager: null }), "yarn")).toContain('não tem o campo "packageManager"');
  });

  it("package.json ilegível, inválido ou que não é objeto: trata como sem packageManager", () => {
    for (const manifest of [undefined, "{ não é json", "null", "[]", '"texto"']) {
      expect(packageManagerVersionNote(manifest, "pnpm")).toContain('não tem o campo "packageManager"');
    }
  });

  it("packageManager de outro gerenciador: avisa que o corepack vai recusar", () => {
    const note = packageManagerVersionNote(pj({ packageManager: "yarn@1.22.22" }), "pnpm");
    expect(note).toContain("pede yarn@1.22.22, mas o projeto foi detectado como pnpm");
  });

  it("formato fora do esperado (tipo errado, sem versão, caracteres estranhos, longo demais): não ecoa o valor", () => {
    for (const declared of [42, "pnpm", "pnpm@", "bun@1.0.0", "pnpm@1.0.0\nlinha falsa no log", "pnpm@1 2", `pnpm@${"9".repeat(65)}`, "pnpm@1+"]) {
      const note = packageManagerVersionNote(pj({ packageManager: declared }), "pnpm");
      expect(note).toContain('não está no formato "pnpm@<versão>"');
      expect(note).not.toContain("linha falsa");
    }
  });
});

describe("explicação quando o gerenciador não pôde ser preparado", () => {
  const out = (detail: string): string => `[TWS Panel] corepack: preparando o pnpm\n${detail}\n${PM_PREPARE_FAILED_MARK} download\n`;

  it("sem o marcador (falha na instalação ou no build), ou com npm: nenhuma explicação extra", () => {
    expect(explainStaticBuildFailure("ERR_PNPM_FETCH_404 getaddrinfo", "pnpm")).toBeNull();
    expect(explainStaticBuildFailure(out("getaddrinfo"), "npm")).toBeNull();
    expect(explainStaticBuildFailure("", "yarn")).toBeNull();
  });

  it.each([
    "Error: Error when performing the request to https://registry.npmjs.org/pnpm/-/pnpm-10.34.7.tgz",
    "getaddrinfo EAI_AGAIN registry.npmjs.org",
    "connect ECONNREFUSED 127.0.0.1:443",
    "ETIMEDOUT",
    "ENOTFOUND",
    "read ECONNRESET",
  ])("sem rede (%s): diz que não conseguiu baixar do registro do npm", (detail) => {
    const why = explainStaticBuildFailure(out(detail), "pnpm")!;
    expect(why).toContain("Não foi possível preparar o pnpm pelo corepack");
    expect(why).toContain("registry.npmjs.org");
  });

  it("packageManager de outro gerenciador", () => {
    const why = explainStaticBuildFailure(out('This project is configured to use yarn because /app/package.json has a "packageManager" field'), "pnpm")!;
    expect(why).toContain("pede outro gerenciador");
  });

  it.each(["Cannot find matching keyid", "Signature does not match"])("assinatura que o corepack não conhece (%s)", (detail) => {
    const why = explainStaticBuildFailure(out(detail), "yarn")!;
    expect(why).toContain("não reconheceu a assinatura do yarn");
    expect(why).toContain("Atualize o painel");
  });

  it("hash do packageManager que não bate", () => {
    expect(explainStaticBuildFailure(out("Error: Mismatch hashes. Expected 0000, got abcd"), "pnpm")).toContain("hash no campo \"packageManager\"");
  });

  it("qualquer outro erro do corepack (versão inexistente, por exemplo): aponta a versão do packageManager", () => {
    expect(explainStaticBuildFailure(out("Error: Server answered with HTTP 404"), "pnpm")).toContain("Confira se a versão");
  });
});
