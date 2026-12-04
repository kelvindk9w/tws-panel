/**
 * setup-fake-zstd.ts — nenhum teste do servidor depende do zstd da máquina (o CI e quem desenvolve podem não ter).
 *
 * O backup comprime os dumps com o zstd e a restauração os abre com ele (backup-compress.ts). Aqui PAAS_ZSTD_BIN
 * aponta para o zstd de mentira de helpers/fake-zstd.ts: "comprimir" põe um cabeçalho na frente dos bytes e "abrir"
 * o confere e tira. Um dump puro (backup antigo) mandado ao zstd por engano falha, como no zstd de verdade. Teste que
 * quer outro comportamento troca a variável e a devolve no fim.
 */
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll } from "vitest";
import { writeFakeZstd } from "./helpers/fake-zstd.js";
import { removeDirSync } from "./helpers/tmp.js";

const dir = mkdtempSync(path.join(tmpdir(), "tws-fake-zstd-"));
process.env.PAAS_ZSTD_BIN = await writeFakeZstd(dir);

afterAll(() => removeDirSync(dir));
