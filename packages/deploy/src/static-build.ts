/**
 * static-build.ts — o container Node que constrói um site estático (type=static-node).
 *
 * O build roda com o uid/gid do host (`--user`), para os artefatos no bind mount não ficarem de root. Sem root, o
 * `corepack enable` sozinho falha: ele cria os links `pnpm`/`yarn` em /usr/local/bin, que é de root na imagem
 * (`EACCES: permission denied, symlink '../lib/node_modules/corepack/dist/pnpm.js' -> '/usr/local/bin/pnpm'`).
 * Por isso o pnpm e o yarn são preparados com `corepack enable --install-directory <pasta em /tmp> <gerenciador>` e
 * essa pasta vai para o começo do PATH: os links ficam numa pasta gravável e valem também para os scripts do projeto
 * que chamam o gerenciador de novo (ex.: `"build": "pnpm run gerar"`). O cache do corepack (COREPACK_HOME) também
 * fica em /tmp. Nada é gravado fora de /app e /tmp.
 *
 * A versão do gerenciador é a do campo `packageManager` do package.json; sem ele, é a padrão do corepack (no pnpm,
 * a mais recente publicada; no yarn, a 1.x clássica). O corepack baixa essa versão do registro do npm a cada build
 * (o container é descartável). O painel não deduz a versão do lockfile: diz no log de onde ela veio.
 *
 * Referência: README do corepack (https://github.com/nodejs/corepack#readme): `--install-directory`,
 * COREPACK_HOME, COREPACK_ENABLE_DOWNLOAD_PROMPT, COREPACK_ENABLE_AUTO_PIN e a versão sem `packageManager`.
 *
 * O npm continua como sempre (`npm install && npm run build`), sem corepack.
 */
import type { PackageManager } from "@paas/core";

/** Pasta gravável (dentro do container) onde ficam os links do corepack; vai para o começo do PATH. */
export const COREPACK_BIN_DIR = "/tmp/.paas-corepack/bin";
/** Cache do corepack (as versões baixadas do pnpm/yarn), dentro do container descartável. */
export const COREPACK_HOME_DIR = "/tmp/.paas-corepack/home";
/** Marcador no log quando o gerenciador não pôde ser preparado (ver explainStaticBuildFailure). */
export const PM_PREPARE_FAILED_MARK = "[TWS Panel] PAAS_PM_PREPARE_FAILED";

/** Variáveis de ambiente do container de build (nomes e valores fixos do painel; nada do projeto). */
export function staticBuildEnv(pm: PackageManager): string[] {
  const env = ["HOME=/tmp"];
  if (pm === "npm") return env;
  return [
    ...env,
    `COREPACK_HOME=${COREPACK_HOME_DIR}`,
    // sem a pergunta "Do you want to continue? [Y/n]" antes de baixar o gerenciador (não há quem responda)
    "COREPACK_ENABLE_DOWNLOAD_PROMPT=0",
    // o corepack não escreve `packageManager` no package.json do projeto (já é o padrão no corepack atual)
    "COREPACK_ENABLE_AUTO_PIN=0",
  ];
}

/**
 * O script do `sh -c`: prepara o gerenciador (pnpm/yarn) pelo corepack, sem root, e roda a instalação e o build.
 * A instalação é a mesma de antes (`pnpm install`/`yarn install`, sem forçar o lockfile congelado).
 */
export function staticBuildScript(pm: PackageManager): string {
  if (pm === "npm") return "npm install && npm run build";
  const fail = (step: string): string => `{ echo "${PM_PREPARE_FAILED_MARK} ${step}" >&2; exit 1; }`;
  return [
    `mkdir -p ${COREPACK_BIN_DIR} && corepack enable --install-directory ${COREPACK_BIN_DIR} ${pm} || ${fail("enable")}`,
    `export PATH="${COREPACK_BIN_DIR}:$PATH"`,
    `echo "[TWS Panel] corepack: preparando o ${pm}"`,
    `${pm} --version || ${fail("download")}`,
    `${pm} install && ${pm} build`,
  ].join("\n");
}

export interface StaticBuildRunOptions {
  pm: PackageManager;
  /** Nome do container (`paas-build-<slug>`). */
  name: string;
  uid: number;
  gid: number;
  /** Arquivo 0600 com as variáveis "de build" (null quando não há nenhuma). */
  envFile: string | null;
  /** Limite do log do container (dockerLogArgs do core). */
  logArgs: readonly string[];
  /** Pasta do código no host (montada em /app). */
  src: string;
  image: string;
}

/** Os argumentos do `docker run` do build estático. Nenhum valor de variável do projeto vai ao argv. */
export function staticBuildRunArgs(o: StaticBuildRunOptions): string[] {
  return [
    "run",
    "--rm",
    "--name",
    o.name,
    "--user",
    `${o.uid}:${o.gid}`,
    ...staticBuildEnv(o.pm).flatMap((e) => ["-e", e]),
    ...(o.envFile ? ["--env-file", o.envFile] : []),
    ...o.logArgs,
    "-v",
    `${o.src}:/app`,
    "-w",
    "/app",
    o.image,
    "sh",
    "-c",
    staticBuildScript(o.pm),
  ];
}

const PACKAGE_MANAGER_FIELD = /^(npm|pnpm|yarn)@([0-9A-Za-z.\-]{1,64})(\+[0-9A-Za-z.\-]{1,200})?$/;

/**
 * Linha do log que diz de onde vem a versão do gerenciador. `manifest` é o texto do package.json (undefined se não
 * deu para ler). Só o pnpm e o yarn passam pelo corepack; para o npm devolve "".
 */
export function packageManagerVersionNote(manifest: string | undefined, pm: PackageManager): string {
  if (pm === "npm") return "";
  let declared: unknown;
  try {
    declared = manifest === undefined ? undefined : (JSON.parse(manifest) as { packageManager?: unknown } | null)?.packageManager;
  } catch {
    declared = undefined;
  }
  const fallback =
    pm === "pnpm" ? "a padrão do corepack, que no pnpm é a mais recente publicada" : "a padrão do corepack, que no yarn é a 1.x clássica";
  if (declared === undefined || declared === null) {
    return (
      `Versão do ${pm}: o package.json não tem o campo "packageManager", então vale ${fallback}. ` +
      `Para fixar a versão usada no seu computador, rode "${pm} --version" e ponha "packageManager": "${pm}@<versão>" no package.json.\n`
    );
  }
  const m = typeof declared === "string" ? PACKAGE_MANAGER_FIELD.exec(declared) : null;
  if (!m) return `Versão do ${pm}: o campo "packageManager" do package.json não está no formato "${pm}@<versão>"; o corepack deve recusá-lo.\n`;
  if (m[1] !== pm) {
    return `Atenção: o campo "packageManager" do package.json pede ${m[1]}@${m[2]}, mas o projeto foi detectado como ${pm}: o corepack vai recusar. Detecte o projeto de novo.\n`;
  }
  return `Versão do ${pm}: ${m[2]}, do campo "packageManager" do package.json (o corepack baixa essa versão${m[3] ? " e confere o hash" : ""}).\n`;
}

const NETWORK = ["Error when performing the request to", "getaddrinfo", "ENOTFOUND", "EAI_AGAIN", "ECONNREFUSED", "ETIMEDOUT", "ECONNRESET"];
const SIGNATURE = ["Cannot find matching keyid", "Signature does not match"];

/**
 * Explica, em português, um build estático que falhou ao preparar o gerenciador (o script marca essa etapa com
 * PM_PREPARE_FAILED_MARK). Falha depois disso (instalação, build) devolve null: o log do próprio gerenciador já diz.
 */
export function explainStaticBuildFailure(output: string, pm: PackageManager): string | null {
  if (pm === "npm" || !output.includes(PM_PREPARE_FAILED_MARK)) return null;
  const has = (list: readonly string[]): boolean => list.some((m) => output.includes(m));
  const intro = `Não foi possível preparar o ${pm} pelo corepack, antes de instalar as dependências.`;
  if (output.includes("This project is configured to use")) {
    return `${intro} O campo "packageManager" do package.json pede outro gerenciador. Detecte o projeto de novo (ou corrija o campo) e faça o deploy de novo.`;
  }
  if (has(SIGNATURE)) {
    return (
      `${intro} O corepack da imagem de build não reconheceu a assinatura do ${pm} baixado (chaves de assinatura do registro do npm ` +
      `mais novas que as que ele conhece). Atualize o painel; enquanto isso, fixe no "packageManager" uma versão do ${pm} anterior.`
    );
  }
  if (output.includes("Mismatch hashes")) {
    return `${intro} O hash no campo "packageManager" do package.json (a parte depois do "+") não bate com o ${pm} baixado. Corrija ou tire o hash e faça o deploy de novo.`;
  }
  if (has(NETWORK)) {
    return (
      `${intro} O servidor não conseguiu baixar o ${pm} do registro do npm (registry.npmjs.org): sem acesso à internet, DNS ou ` +
      "o registro fora do ar. Confira a rede da VPS e faça o deploy de novo."
    );
  }
  return `${intro} Confira se a versão no campo "packageManager" do package.json existe (o erro do corepack está logo acima).`;
}
