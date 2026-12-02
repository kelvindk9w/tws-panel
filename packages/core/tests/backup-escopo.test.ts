import { describe, expect, it } from "vitest";
import {
  BACKUP_DATABASE_FILE_SUFFIX,
  BACKUP_SCOPES,
  DEFAULT_BACKUP_SCOPE,
  MAX_BACKUP_FILE_SEQ,
  backupFileName,
  backupFileStamp,
  backupRetentionVictims,
  backupScopeFromFileName,
  backupScopeOf,
  isBackupScope,
  isValidBackupFileName,
  orderBackupFiles,
  parseBackupFileName,
  parseBackupFileStamp,
  planBackupRetention,
  scopedRetentionVictims,
  type BackupRecord,
} from "../src/index";

describe("escopo do backup", () => {
  it("dois escopos, completo é o padrão", () => {
    expect(BACKUP_SCOPES).toEqual(["full", "database"]);
    expect(DEFAULT_BACKUP_SCOPE).toBe("full");
    expect(BACKUP_DATABASE_FILE_SUFFIX).toBe("-banco");
  });

  it("isBackupScope só aceita os dois valores exatos", () => {
    expect(isBackupScope("full")).toBe(true);
    expect(isBackupScope("database")).toBe(true);
    for (const v of ["FULL", "Database", "banco", "db", "", " full", null, undefined, 1, {}, ["full"]]) expect(isBackupScope(v)).toBe(false);
  });

  it("registro ou manifesto antigo, sem o campo, é lido como completo", () => {
    const antigo = { id: "r1", target: "panel", operation: "backup" } as Partial<BackupRecord>;
    expect(backupScopeOf(antigo)).toBe("full");
    const manifestoAntigo = JSON.parse('{"version":1,"kind":"project","name":"meu-projeto","createdAt":"2026-10-04T06:07:00.000Z","items":[]}') as { scope?: unknown };
    expect(backupScopeOf(manifestoAntigo)).toBe("full");
    expect(backupScopeOf(null)).toBe("full");
    expect(backupScopeOf(undefined)).toBe("full");
  });

  it("registro e manifesto novos carregam o escopo", () => {
    const registro: Pick<BackupRecord, "scope"> = { scope: "database" };
    expect(backupScopeOf(registro)).toBe("database");
    expect(backupScopeOf(JSON.parse('{"version":1,"scope":"database","items":[]}') as { scope?: unknown })).toBe("database");
    expect(backupScopeOf({ scope: "full" })).toBe("full");
  });

  it("valor desconhecido (ou de outro tipo) no campo vale como completo", () => {
    for (const scope of ["banco", "DATABASE", "", 0, true, null, { x: 1 }]) expect(backupScopeOf({ scope })).toBe("full");
  });
});

describe("nome do arquivo: os dois formatos", () => {
  const d = new Date(2026, 9, 4, 3, 7);

  it("os nomes atuais continuam válidos e são lidos como completos", () => {
    for (const [nome, seq] of [
      ["2026-10-04_03-07.7z", 1],
      ["2026-10-04_03-07-2.7z", 2],
      ["2026-10-04_03-07-999.7z", 999],
    ] as const) {
      expect(isValidBackupFileName(nome)).toBe(true);
      expect(parseBackupFileName(nome)).toEqual({ stamp: d, seq, scope: "full" });
      expect(parseBackupFileStamp(nome)?.getTime()).toBe(d.getTime());
      expect(backupScopeFromFileName(nome)).toBe("full");
    }
  });

  it("o backup só do banco leva -banco antes da extensão, depois do número de colisão", () => {
    expect(parseBackupFileName("2026-10-04_03-07-banco.7z")).toEqual({ stamp: d, seq: 1, scope: "database" });
    expect(parseBackupFileName("2026-10-04_03-07-2-banco.7z")).toEqual({ stamp: d, seq: 2, scope: "database" });
    expect(isValidBackupFileName("2026-10-04_03-07-banco.7z")).toBe(true);
    expect(parseBackupFileStamp("2026-10-04_03-07-banco.7z")?.getTime()).toBe(d.getTime());
    expect(backupScopeFromFileName("2026-10-04_03-07-2-banco.7z")).toBe("database");
  });

  it("backupFileName gera os dois formatos e o que gera é lido de volta igual", () => {
    const stamp = backupFileStamp(d);
    expect(backupFileName(stamp)).toBe("2026-10-04_03-07.7z");
    expect(backupFileName(stamp, "full", 2)).toBe("2026-10-04_03-07-2.7z");
    expect(backupFileName(stamp, "database")).toBe("2026-10-04_03-07-banco.7z");
    expect(backupFileName(stamp, "database", 3)).toBe("2026-10-04_03-07-3-banco.7z");
    expect(backupFileName(stamp, "database", MAX_BACKUP_FILE_SEQ)).toBe("2026-10-04_03-07-999-banco.7z");
    for (const scope of BACKUP_SCOPES) {
      for (const seq of [1, 2, 57, MAX_BACKUP_FILE_SEQ]) {
        expect(parseBackupFileName(backupFileName(stamp, scope, seq))).toEqual({ stamp: d, seq, scope });
      }
    }
  });

  it("backupFileName recusa número de colisão ou carimbo que não formariam um nome válido", () => {
    const stamp = backupFileStamp(d);
    for (const seq of [0, -1, 1.5, 1000, Number.NaN, Number.POSITIVE_INFINITY]) expect(() => backupFileName(stamp, "full", seq)).toThrow(RangeError);
    expect(() => backupFileName(stamp, "banco" as never)).toThrow(RangeError);
  });

  it("backupFileName só aceita o carimbo exato AAAA-MM-DD_HH-MM, em qualquer escopo e número", () => {
    const ruins = [
      "",
      "2026-10-04",
      "2026-13-04_03-07",
      "2026-02-30_03-07",
      "../2026-10-04_03-07",
      "2026-10-04_03-07/x",
      " 2026-10-04_03-07",
      "2026-10-04_03-07 ",
      "2026-10-04_03-07\n",
      // sufixos embutidos no carimbo mudariam o escopo ou o número lidos do nome
      "2026-10-04_03-07-banco",
      "2026-10-04_03-07-2",
      "2026-10-04_03-07-2-banco",
      "2026-10-04_03-07-999",
      "2026-10-04_03-07-1",
    ];
    for (const ruim of ruins) {
      for (const scope of BACKUP_SCOPES) {
        for (const seq of [1, 2, 3]) {
          expect(() => backupFileName(ruim, scope, seq), `${JSON.stringify(ruim)} ${scope} ${seq}`).toThrow(RangeError);
        }
      }
    }
  });

  it("todo nome gerado é lido de volta com o mesmo carimbo, escopo e número", () => {
    const r = sorteio(4102026);
    for (let caso = 0; caso < 300; caso++) {
      const quando = new Date(2020 + Math.floor(r() * 10), Math.floor(r() * 12), 1 + Math.floor(r() * 28), Math.floor(r() * 24), Math.floor(r() * 60));
      const scope = BACKUP_SCOPES[Math.floor(r() * 2)]!;
      const seq = r() < 0.5 ? 1 : 2 + Math.floor(r() * (MAX_BACKUP_FILE_SEQ - 1));
      const nome = backupFileName(backupFileStamp(quando), scope, seq);
      expect(parseBackupFileName(nome)).toEqual({ stamp: quando, seq, scope });
      expect(backupScopeFromFileName(nome)).toBe(scope);
    }
  });

  it("sufixo desconhecido, fora de ordem ou em outra caixa não é backup", () => {
    for (const nome of [
      "2026-10-04_03-07-db.7z",
      "2026-10-04_03-07-BANCO.7z",
      "2026-10-04_03-07-Banco.7z",
      "2026-10-04_03-07-bancos.7z",
      "2026-10-04_03-07-banc.7z",
      "2026-10-04_03-07-banco-2.7z",
      "2026-10-04_03-07-banco-banco.7z",
      "2026-10-04_03-07_banco.7z",
      "2026-10-04_03-07banco.7z",
      "2026-10-04_03-07--banco.7z",
      "2026-10-04_03-07-1000.7z",
      "2026-10-04_03-07-1000-banco.7z",
      "2026-10-04_03-07-full.7z",
      "2026-10-04_03-07-completo.7z",
    ]) {
      expect(isValidBackupFileName(nome), nome).toBe(false);
      expect(parseBackupFileName(nome), nome).toBeNull();
      expect(backupScopeFromFileName(nome), nome).toBeNull();
    }
  });

  it("nomes que imitam o padrão para passar por backup são recusados", () => {
    for (const nome of [
      "../2026-10-04_03-07-banco.7z",
      "x/2026-10-04_03-07-banco.7z",
      "..\\2026-10-04_03-07-banco.7z",
      "2026-10-04_03-07-banco.7z/../../etc",
      "2026-10-04_03-07-banco.7z.sh",
      "2026-10-04_03-07-banco.7z.tmp",
      "2026-10-04_03-07-banco.7z.partial",
      "2026-10-04_03-07-banco.7z\n",
      "2026-10-04_03-07-banco.7z\u0000",
      "\n2026-10-04_03-07-banco.7z",
      " 2026-10-04_03-07-banco.7z",
      "2026-10-04_03-07-banco .7z",
      "2026-10-04_03-07-banco.7Z",
      "2026-10-04_03-07-banco.zip",
      "2026-10-04_03-07-banco",
      "-banco.7z",
      "banco.7z",
      ".7z",
      "",
      "２０２６-10-04_03-07-banco.7z",
      "2026-10-04_03-07-ｂanco.7z",
      "2026-10-04T03-07-banco.7z",
      "2026-10-4_03-07-banco.7z",
      "26-10-04_03-07-banco.7z",
      "20260-10-04_03-07-banco.7z",
      "2026-10-04_03-07-banco.7z.7z",
    ]) {
      expect(isValidBackupFileName(nome), JSON.stringify(nome)).toBe(false);
      expect(parseBackupFileStamp(nome), JSON.stringify(nome)).toBeNull();
    }
  });

  it("data ou hora impossível não é backup (nos dois formatos)", () => {
    for (const base of [
      "2026-13-04_03-07",
      "2026-00-04_03-07",
      "2026-10-00_03-07",
      "2026-10-32_03-07",
      "2026-04-31_03-07",
      "2026-02-29_03-07",
      "2026-10-04_24-00",
      "2026-10-04_03-60",
      "2026-10-04_99-99",
    ]) {
      expect(isValidBackupFileName(`${base}.7z`), base).toBe(false);
      expect(isValidBackupFileName(`${base}-banco.7z`), base).toBe(false);
      expect(parseBackupFileStamp(`${base}.7z`), base).toBeNull();
    }
  });

  it("limites válidos do calendário e do relógio continuam aceitos", () => {
    for (const nome of ["2028-02-29_00-00.7z", "2026-12-31_23-59-banco.7z", "2026-01-01_00-00-2.7z", "2026-04-30_12-30-banco.7z"]) {
      expect(isValidBackupFileName(nome), nome).toBe(true);
    }
    expect(parseBackupFileStamp("2028-02-29_00-00.7z")?.getTime()).toBe(new Date(2028, 1, 29, 0, 0).getTime());
  });
});

describe("ordem dos arquivos (orderBackupFiles)", () => {
  it("data UTC registrada manda; sem ela, a data do nome; empate pelo número de colisão, também com -banco", () => {
    const quando: Record<string, number> = { "2026-10-14_08-00.7z": Date.UTC(2026, 9, 14, 20) };
    expect(orderBackupFiles(["2026-10-14_08-00.7z", "2026-10-14_12-00.7z"], (n) => quando[n] ?? null)).toEqual(["2026-10-14_12-00.7z", "2026-10-14_08-00.7z"]);
    expect(orderBackupFiles(["2026-10-14_10-00-3-banco.7z", "2026-10-14_10-00-banco.7z", "2026-10-14_10-00-2-banco.7z"], () => null)).toEqual([
      "2026-10-14_10-00-banco.7z",
      "2026-10-14_10-00-2-banco.7z",
      "2026-10-14_10-00-3-banco.7z",
    ]);
    expect(orderBackupFiles(["2026-10-14_10-00-3.7z", "2026-10-14_10-00.7z", "2026-10-14_10-00-2.7z"], () => null)).toEqual([
      "2026-10-14_10-00.7z",
      "2026-10-14_10-00-2.7z",
      "2026-10-14_10-00-3.7z",
    ]);
  });

  it("mesmo minuto e mesmo número: completo e só do banco desempatam pelo nome, sem perder nenhum", () => {
    const nomes = ["2026-10-14_10-00.7z", "2026-10-14_10-00-banco.7z", "2026-10-14_09-00-banco.7z"];
    expect(orderBackupFiles(nomes, () => null)).toEqual(["2026-10-14_09-00-banco.7z", "2026-10-14_10-00-banco.7z", "2026-10-14_10-00.7z"]);
    expect(orderBackupFiles([...nomes].reverse(), () => null)).toEqual(["2026-10-14_09-00-banco.7z", "2026-10-14_10-00-banco.7z", "2026-10-14_10-00.7z"]);
  });

  it("nome fora do padrão (sem data registrada) vai para o começo, sem quebrar a ordem dos outros; repetido fica junto", () => {
    expect(orderBackupFiles(["2026-10-14_10-00.7z", "outro.7z", "2026-10-13_10-00-banco.7z", "2026-10-14_10-00.7z", "lixo"], () => null)).toEqual([
      "lixo",
      "outro.7z",
      "2026-10-13_10-00-banco.7z",
      "2026-10-14_10-00.7z",
      "2026-10-14_10-00.7z",
    ]);
  });

  it("não altera a lista recebida", () => {
    const nomes = ["2026-10-14_12-00.7z", "2026-10-14_08-00.7z"];
    orderBackupFiles(nomes, () => null);
    expect(nomes).toEqual(["2026-10-14_12-00.7z", "2026-10-14_08-00.7z"]);
  });
});

/** A regra do serviço (apps/server/src/services/backup-service.ts → orderBackups), copiada como referência. */
function ordemDoServico(names: string[], when: (name: string) => number | null): string[] {
  const time = (n: string): number => when(n) ?? parseBackupFileStamp(n)?.getTime() ?? 0;
  const seq = (n: string): number => Number(/_\d{2}-\d{2}-(\d{1,3})\.7z$/.exec(n)?.[1] ?? 1);
  return [...names].sort((a, b) => time(a) - time(b) || seq(a) - seq(b) || (a < b ? -1 : a > b ? 1 : 0));
}

describe("ordem: equivalência com a regra do serviço", () => {
  it("só com backups completos, orderBackupFiles ordena igual ao orderBackups do serviço (sorteado)", () => {
    const r = sorteio(91234);
    for (let caso = 0; caso < 300; caso++) {
      const n = Math.floor(r() * 10);
      const nomes = Array.from({ length: n }, () =>
        backupFileName(`2026-10-${String(1 + Math.floor(r() * 3)).padStart(2, "0")}_${String(Math.floor(r() * 3)).padStart(2, "0")}-00`, "full", r() < 0.5 ? 1 : 2 + Math.floor(r() * 3)),
      );
      const registrados = new Map(nomes.filter(() => r() < 0.3).map((nome) => [nome, Date.UTC(2026, 9, 1 + Math.floor(r() * 3))]));
      const when = (nome: string): number | null => registrados.get(nome) ?? null;
      expect(orderBackupFiles(nomes, when)).toEqual(ordemDoServico(nomes, when));
    }
  });
});

/** A regra do serviço (apps/server/src/services/backup-service.ts → retentionVictims), copiada como referência. */
function referenciaDoServico(files: string[], keep: number, isComplete: (file: string) => boolean, protect?: string): string[] {
  const victims = files.slice(0, Math.max(0, files.length - keep));
  const candidates = (list: string[]): string[] => list.filter((f) => f !== protect);
  if (files.slice(victims.length).some(isComplete)) return candidates(victims);
  const lastComplete = [...victims].reverse().find(isComplete);
  return candidates(lastComplete ? victims.filter((f) => f !== lastComplete) : victims);
}

/** Gerador determinístico (LCG) para os testes de equivalência. */
function sorteio(semente: number): () => number {
  let s = semente >>> 0;
  return () => {
    s = (Math.imul(s, 1664525) + 1013904223) >>> 0;
    return s / 2 ** 32;
  };
}

function completos(n: number, dia = 1): string[] {
  return Array.from({ length: n }, (_, i) => backupFileName(`2026-10-${String(dia).padStart(2, "0")}_${String(i % 24).padStart(2, "0")}-${String(Math.floor(i / 24)).padStart(2, "0")}`));
}

describe("retenção por escopo", () => {
  const todosCompletos = (): boolean => true;

  it("o caso que motivou: com 2 cópias, dois backups só do banco não apagam o último completo", () => {
    const lista = ["2026-10-01_03-00.7z", "2026-10-01_15-00-banco.7z", "2026-10-01_16-00-banco.7z"];
    expect(scopedRetentionVictims(lista, 2, todosCompletos, "2026-10-01_16-00-banco.7z")).toEqual([]);
    // a regra antiga, sem olhar o escopo, levaria o completo embora
    expect(backupRetentionVictims(lista, 2, todosCompletos)).toEqual(["2026-10-01_03-00.7z"]);
  });

  it("um backup só do banco nunca faz apagar um completo, por mais que haja", () => {
    const banco = Array.from({ length: 30 }, (_, i) => backupFileName(`2026-10-02_${String(i % 24).padStart(2, "0")}-${String(10 + Math.floor(i / 24)).padStart(2, "0")}`, "database"));
    const lista = ["2026-10-01_03-00.7z", "2026-10-01_09-00.7z", ...banco];
    const apagar = scopedRetentionVictims(lista, 2, todosCompletos);
    expect(apagar).not.toContain("2026-10-01_03-00.7z");
    expect(apagar).not.toContain("2026-10-01_09-00.7z");
    expect(apagar).toEqual(banco.slice(0, 28));
  });

  it("cada escopo guarda as suas N mais novas", () => {
    const lista = [
      "2026-10-01_03-00.7z",
      "2026-10-01_04-00-banco.7z",
      "2026-10-02_03-00.7z",
      "2026-10-02_04-00-banco.7z",
      "2026-10-03_03-00.7z",
      "2026-10-03_04-00-banco.7z",
    ];
    expect(scopedRetentionVictims(lista, 2, todosCompletos)).toEqual(["2026-10-01_03-00.7z", "2026-10-01_04-00-banco.7z"]);
    expect(scopedRetentionVictims(lista, 3, todosCompletos)).toEqual([]);
    expect(scopedRetentionVictims(lista, 1, todosCompletos)).toEqual([
      "2026-10-01_03-00.7z",
      "2026-10-01_04-00-banco.7z",
      "2026-10-02_03-00.7z",
      "2026-10-02_04-00-banco.7z",
    ]);
  });

  it("a última cópia completa (não incompleta) é guardada dentro de cada escopo", () => {
    const lista = ["2026-10-01_03-00-banco.7z", "2026-10-02_03-00-banco.7z", "2026-10-03_03-00-banco.7z", "2026-10-04_03-00-banco.7z"];
    const incompletas = new Set(["2026-10-03_03-00-banco.7z", "2026-10-04_03-00-banco.7z"]);
    expect(scopedRetentionVictims(lista, 2, (f) => !incompletas.has(f))).toEqual(["2026-10-01_03-00-banco.7z"]);
    // uma completa só do banco não salva um completo incompleto, nem o contrário
    const mista = ["2026-10-01_03-00.7z", "2026-10-02_03-00.7z", "2026-10-03_03-00.7z", "2026-10-03_04-00-banco.7z"];
    const ruins = new Set(["2026-10-02_03-00.7z", "2026-10-03_03-00.7z"]);
    expect(scopedRetentionVictims(mista, 1, (f) => !ruins.has(f))).toEqual(["2026-10-02_03-00.7z"]);
  });

  it("o arquivo recém-criado nunca é apagado, em qualquer escopo", () => {
    expect(scopedRetentionVictims(["2026-10-09_03-00-banco.7z", "2026-10-01_03-00-banco.7z", "2026-10-02_03-00-banco.7z"], 1, todosCompletos, "2026-10-09_03-00-banco.7z")).toEqual([
      "2026-10-01_03-00-banco.7z",
    ]);
  });

  it("nome que não é de backup do painel não conta nem é apagado", () => {
    const lista = ["leia-me.txt", "2026-10-01_03-00.7z", "2026-10-01_03-00-db.7z", "2026-10-02_03-00.7z", "../2026-10-03_03-00.7z", "2026-10-03_03-00.7z"];
    expect(scopedRetentionVictims(lista, 1, todosCompletos)).toEqual(["2026-10-01_03-00.7z", "2026-10-02_03-00.7z"]);
  });

  it("guardar 0 ou mais do que existe", () => {
    const lista = ["2026-10-01_03-00.7z", "2026-10-01_04-00-banco.7z", "2026-10-02_03-00.7z", "2026-10-02_04-00-banco.7z"];
    expect(scopedRetentionVictims(lista, 5, todosCompletos)).toEqual([]);
    expect(scopedRetentionVictims([], 2, todosCompletos)).toEqual([]);
    // 0 (ou negativo) ainda guarda a última completa de cada escopo, como a regra antiga
    expect(scopedRetentionVictims(lista, 0, todosCompletos)).toEqual(["2026-10-01_03-00.7z", "2026-10-01_04-00-banco.7z"]);
    expect(scopedRetentionVictims(lista, -3, todosCompletos)).toEqual(["2026-10-01_03-00.7z", "2026-10-01_04-00-banco.7z"]);
    expect(scopedRetentionVictims(lista, 0, () => false)).toEqual(lista);
  });

  it("só com backups completos, o resultado é exatamente o da regra antiga (e o da regra do serviço)", () => {
    const ok = (f: string): boolean => f !== "2026-10-01_03-00.7z";
    // os casos do teste do serviço, com nomes de backup
    const [a, b, c, d, e] = completos(5);
    expect(scopedRetentionVictims([a!, b!, c!, d!], 2, ok)).toEqual(backupRetentionVictims([a!, b!, c!, d!], 2, ok));
    expect(scopedRetentionVictims([a!, b!], 5, ok)).toEqual([]);
    expect(scopedRetentionVictims([a!, b!, c!], 1, () => false)).toEqual([a!, b!]);
    expect(scopedRetentionVictims([e!, b!, c!], 1, () => true, e!)).toEqual([b!]);

    const r = sorteio(20261202);
    for (let caso = 0; caso < 500; caso++) {
      const n = Math.floor(r() * 12);
      const lista = completos(n, 1 + (caso % 28));
      const incompletas = new Set(lista.filter(() => r() < 0.4));
      const isComplete = (f: string): boolean => !incompletas.has(f);
      const keep = Math.floor(r() * 8) - 1;
      const protect = r() < 0.5 && n > 0 ? lista[Math.floor(r() * n)] : undefined;
      const esperado = referenciaDoServico(lista, keep, isComplete, protect);
      expect(backupRetentionVictims(lista, keep, isComplete, protect)).toEqual(esperado);
      expect(scopedRetentionVictims(lista, keep, isComplete, protect)).toEqual(esperado);
    }
  });

  it("planBackupRetention decide VPS e externo com os limites de cada um, escopos à parte", () => {
    const local = ["2026-10-01_03-00.7z", "2026-10-01_15-00-banco.7z", "2026-10-01_16-00-banco.7z", "2026-10-01_17-00-banco.7z"];
    const remote = ["2026-09-28_03-00.7z", "2026-09-29_03-00.7z", "2026-09-30_03-00.7z", "2026-10-01_03-00.7z", "2026-10-01_15-00-banco.7z", "2026-10-01_16-00-banco.7z"];
    const incompletaFora = "2026-09-30_03-00.7z";
    const vistos: string[] = [];
    const plano = planBackupRetention({
      local,
      remote,
      localKeep: 2,
      remoteKeep: 2,
      isComplete: (where, f) => {
        vistos.push(where);
        return !(where === "remote" && f === incompletaFora);
      },
      protect: "2026-10-01_17-00-banco.7z",
    });
    expect(plano).toEqual({ local: ["2026-10-01_15-00-banco.7z"], remote: ["2026-09-28_03-00.7z", "2026-09-29_03-00.7z"] });
    expect(new Set(vistos)).toEqual(new Set(["local", "remote"]));
  });

  it("planBackupRetention sem nada para apagar", () => {
    expect(planBackupRetention({ local: [], remote: [], localKeep: 2, remoteKeep: 5, isComplete: () => true })).toEqual({ local: [], remote: [] });
  });
});
