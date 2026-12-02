import { describe, expect, it } from "vitest";
import {
  BACKUP_PROGRESS_HALF_LIFE_MS,
  BACKUP_PROGRESS_MIN_SAMPLE_MS,
  BACKUP_PROGRESS_PHASES,
  backupProgressFraction,
  nextBackupProgress,
  type BackupProgress,
  type BackupProgressMeter,
  type BackupProgressPhase,
  type BackupProgressSample,
} from "../src/index";

const MB = 1024 * 1024;

/** Relógio controlado: cada leitura diz o instante; nada depende do relógio real. */
function medidor(fase: BackupProgressPhase = "upload", total: number | null = 100 * MB, estimado = false) {
  let meter: BackupProgressMeter | null = null;
  let agora = 1_000_000;
  return {
    ler(bytes: number, avancaMs = 0, extra: Partial<BackupProgressSample> = {}): BackupProgress {
      agora += avancaMs;
      const r = nextBackupProgress(meter, { phase: fase, bytesDone: bytes, bytesTotal: total, totalEstimated: estimado, atMs: agora, ...extra });
      meter = r.meter;
      return r.progress;
    },
    get meter() {
      return meter;
    },
  };
}

describe("progresso: tipo e padrões", () => {
  it("quatro fases e os limites da previsão", () => {
    expect(BACKUP_PROGRESS_PHASES).toEqual(["dump", "compress", "upload", "verify"]);
    expect(BACKUP_PROGRESS_MIN_SAMPLE_MS).toBe(5_000);
    expect(BACKUP_PROGRESS_HALF_LIFE_MS).toBe(10_000);
  });
});

describe("progresso: taxa por média móvel exponencial", () => {
  it("primeira leitura não tem taxa nem previsão", () => {
    const m = medidor();
    expect(m.ler(0)).toEqual({ phase: "upload", bytesDone: 0, bytesTotal: 100 * MB, totalEstimated: false, bytesPerSecond: null, etaSeconds: null });
  });

  it("ritmo constante: a taxa é o próprio ritmo", () => {
    const m = medidor();
    m.ler(0);
    for (let s = 1; s <= 10; s++) expect(m.ler(s * MB, 1000).bytesPerSecond).toBeCloseTo(MB, 3);
  });

  it("mudança de ritmo entra aos poucos, com o peso pelo tempo (meia-vida)", () => {
    const m = medidor();
    m.ler(0);
    m.ler(MB, 1000); // taxa inicial = 1 MB/s
    const depois = m.ler(MB + 3 * MB * 10, 10_000); // 3 MB/s durante uma meia-vida inteira
    expect(depois.bytesPerSecond).toBeCloseTo(2 * MB, 3); // metade do caminho entre 1 e 3
    const outra = m.ler(MB + 30 * MB + 3 * MB * 10, 10_000);
    expect(outra.bytesPerSecond).toBeCloseTo(2.5 * MB, 3);
  });

  it("intervalos irregulares dão o mesmo resultado que regulares para o mesmo ritmo", () => {
    const a = medidor();
    const b = medidor();
    a.ler(0);
    b.ler(0);
    a.ler(2 * MB, 1000);
    b.ler(2 * MB, 1000);
    // 4 MB/s por 4 s: em 4 leituras de 1 s ou numa de 4 s
    for (let i = 1; i <= 4; i++) a.ler(2 * MB + 4 * MB * i, 1000);
    const r = b.ler(2 * MB + 16 * MB, 4000);
    expect(a.meter!.bytesPerSecond).toBeCloseTo(r.bytesPerSecond!, 3);
  });

  it("parado (sem bytes novos) faz a taxa cair, sem ficar negativa", () => {
    const m = medidor();
    m.ler(0);
    m.ler(10 * MB, 1000);
    const parado = m.ler(10 * MB, 20_000);
    expect(parado.bytesPerSecond).toBeGreaterThan(0);
    expect(parado.bytesPerSecond).toBeLessThan(10 * MB);
    expect(parado.bytesPerSecond).toBeCloseTo(2.5 * MB, 3);
  });

  it("relógio parado ou voltando não mexe no medidor; os bytes entram na leitura seguinte", () => {
    const m = medidor();
    m.ler(0);
    m.ler(MB, 1000);
    const antes = m.meter;
    const mesmoInstante = m.ler(5 * MB, 0);
    expect(m.meter).toBe(antes);
    expect(mesmoInstante.bytesDone).toBe(5 * MB);
    expect(mesmoInstante.bytesPerSecond).toBeCloseTo(MB, 3);
    m.ler(6 * MB, -500);
    expect(m.meter).toBe(antes);
    // 1 s depois da última leitura válida: os 2 MB a mais entram agora, de uma vez
    const r = m.ler(3 * MB, 1500);
    expect(m.meter!.lastBytes).toBe(3 * MB);
    expect(r.bytesPerSecond).toBeGreaterThan(MB);
  });

  it("bytes voltando (a fase recomeçou) não mexem na taxa e a contagem segue do valor novo", () => {
    const m = medidor();
    m.ler(0);
    m.ler(4 * MB, 1000);
    const voltou = m.ler(MB, 1000);
    expect(voltou.bytesPerSecond).toBeCloseTo(4 * MB, 3);
    expect(voltou.bytesDone).toBe(MB);
    expect(m.ler(3 * MB, 1000).bytesPerSecond).toBeLessThan(4 * MB);
  });

  it("fase nova zera a taxa e o tempo de amostra", () => {
    let meter: BackupProgressMeter | null = null;
    const ler = (phase: BackupProgressPhase, bytes: number, atMs: number) => {
      const r = nextBackupProgress(meter, { phase, bytesDone: bytes, bytesTotal: 100 * MB, totalEstimated: false, atMs });
      meter = r.meter;
      return r.progress;
    };
    ler("compress", 0, 0);
    expect(ler("compress", 50 * MB, 10_000).etaSeconds).toBe(10);
    const envio = ler("upload", 0, 10_000);
    expect(envio).toMatchObject({ phase: "upload", bytesDone: 0, bytesPerSecond: null, etaSeconds: null });
    expect(meter!.phaseStartedAtMs).toBe(10_000);
  });
});

describe("progresso: previsão de término", () => {
  it("só aparece depois do mínimo de amostra na fase", () => {
    const m = medidor();
    m.ler(0);
    for (let s = 1; s < 5; s++) expect(m.ler(s * MB, 1000).etaSeconds).toBeNull();
    const cinco = m.ler(5 * MB, 1000);
    expect(cinco.etaSeconds).toBe(95);
  });

  it("o mínimo de amostra pode ser outro (opção)", () => {
    const r1 = nextBackupProgress(null, { phase: "dump", bytesDone: 0, bytesTotal: 10 * MB, totalEstimated: false, atMs: 0 }, { minSampleMs: 1000 });
    const r2 = nextBackupProgress(r1.meter, { phase: "dump", bytesDone: MB, bytesTotal: 10 * MB, totalEstimated: false, atMs: 1000 }, { minSampleMs: 1000 });
    expect(r2.progress.etaSeconds).toBe(9);
  });

  it("arredonda para cima: nunca promete antes do que vai ser", () => {
    const m = medidor("upload", 10 * MB + 1);
    m.ler(0);
    expect(m.ler(5 * MB, 5000).etaSeconds).toBe(6);
  });

  it("taxa zero (parou desde o começo): sem previsão, nunca infinita", () => {
    const m = medidor();
    m.ler(0);
    const r = m.ler(0, 10_000);
    expect(r.bytesPerSecond).toBe(0);
    expect(r.etaSeconds).toBeNull();
  });

  it("total desconhecido: mostra bytes e taxa, sem previsão e sem fração", () => {
    for (const total of [null, 0, -5, Number.NaN, Number.POSITIVE_INFINITY]) {
      const m = medidor("dump", total, true);
      m.ler(0);
      const r = m.ler(20 * MB, 10_000);
      expect(r.bytesTotal, String(total)).toBeNull();
      expect(r.totalEstimated, String(total)).toBe(false);
      expect(r.bytesPerSecond).toBeCloseTo(2 * MB, 3);
      expect(r.etaSeconds).toBeNull();
      expect(backupProgressFraction(r)).toBeNull();
    }
  });

  it("chegou ao total exato: previsão zero", () => {
    const m = medidor();
    m.ler(0);
    expect(m.ler(100 * MB, 10_000).etaSeconds).toBe(0);
    expect(m.ler(101 * MB, 1000).etaSeconds).toBe(0);
  });

  it("total estimado ultrapassado: sem previsão (a estimativa errou); igual ao total: zero", () => {
    const m = medidor("dump", 100 * MB, true);
    m.ler(0);
    const igual = m.ler(100 * MB, 10_000);
    expect(igual).toMatchObject({ totalEstimated: true, etaSeconds: 0 });
    const passou = m.ler(120 * MB, 1000);
    expect(passou.etaSeconds).toBeNull();
    expect(backupProgressFraction(passou)).toBe(1);
  });

  it("previsão nunca negativa nem infinita, mesmo com números extremos", () => {
    const m = medidor("upload", Number.MAX_SAFE_INTEGER);
    m.ler(0);
    const r = m.ler(1, 10_000);
    expect(r.etaSeconds).not.toBeNull();
    expect(Number.isFinite(r.etaSeconds!)).toBe(true);
    expect(r.etaSeconds!).toBeGreaterThan(0);
  });

  it("taxa minúscula com muito por fazer: sem previsão em vez de infinita", () => {
    const m = medidor("upload", Number.MAX_VALUE);
    m.ler(0);
    const r = m.ler(1e-300, 1000);
    expect(r.bytesPerSecond).toBeGreaterThan(0);
    m.ler(2e-300, 5000);
    expect(m.ler(3e-300, 1000).etaSeconds).toBeNull();
  });

  it("taxa que estoura não vira NaN: fica a anterior", () => {
    const m = medidor("upload", Number.MAX_VALUE);
    m.ler(0);
    m.ler(MB, 1000);
    const r = m.ler(Number.MAX_VALUE, 1000);
    expect(r.bytesPerSecond).toBeCloseTo(MB, 3);
    expect(Number.isFinite(r.etaSeconds ?? 0)).toBe(true);
  });
});

describe("progresso: entradas inválidas", () => {
  it("bytes negativos ou não numéricos contam como zero", () => {
    for (const bytes of [-1, Number.NaN, Number.NEGATIVE_INFINITY, Number.POSITIVE_INFINITY]) {
      const r = nextBackupProgress(null, { phase: "verify", bytesDone: bytes, bytesTotal: 10, totalEstimated: false, atMs: 0 });
      expect(r.progress.bytesDone, String(bytes)).toBe(0);
    }
  });

  it("instante não numérico não mexe no medidor", () => {
    const m = medidor();
    m.ler(0);
    m.ler(MB, 1000);
    const antes = m.meter;
    m.ler(2 * MB, 0, { atMs: Number.NaN });
    expect(m.meter).toBe(antes);
    const primeira = nextBackupProgress(null, { phase: "dump", bytesDone: 0, bytesTotal: null, totalEstimated: false, atMs: Number.NaN });
    expect(primeira.meter.phaseStartedAtMs).toBe(0);
  });
});

describe("progresso: fração para a barra", () => {
  it("de 0 a 1", () => {
    expect(backupProgressFraction({ bytesDone: 0, bytesTotal: 200 })).toBe(0);
    expect(backupProgressFraction({ bytesDone: 50, bytesTotal: 200 })).toBe(0.25);
    expect(backupProgressFraction({ bytesDone: 200, bytesTotal: 200 })).toBe(1);
    expect(backupProgressFraction({ bytesDone: 500, bytesTotal: 200 })).toBe(1);
    expect(backupProgressFraction({ bytesDone: -5, bytesTotal: 200 })).toBe(0);
    expect(backupProgressFraction({ bytesDone: 5, bytesTotal: 0 })).toBeNull();
    expect(backupProgressFraction({ bytesDone: 5, bytesTotal: null })).toBeNull();
  });
});
