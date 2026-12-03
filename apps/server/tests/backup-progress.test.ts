/**
 * backup-progress.test.ts — o medidor de bytes de um backup em andamento
 * (record.progress): fase, bytes, total, taxa e previsão; no máximo uma
 * atualização a cada 500 ms; fase nova zera; limpeza no fim; e um erro na
 * medição que nunca chega ao backup.
 *
 * Relógio e temporizadores falsos do Vitest (o medidor usa o relógio que o
 * serviço passa e o setTimeout global para publicar o último valor).
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { nextBackupProgress, type BackupRecord } from "@paas/core";
import { BACKUP_PROGRESS_INTERVAL_MS, BackupProgressTracker, NO_PROGRESS } from "../src/services/backup-progress.js";

const MB = 1024 * 1024;

function record(): BackupRecord {
  return {
    id: "r1",
    target: "project:p1",
    targetName: "Loja",
    operation: "backup",
    trigger: "manual",
    status: "running",
    queuedAt: "2026-12-02T10:00:00.000Z",
    startedAt: "2026-12-02T10:00:00.000Z",
    finishedAt: null,
    fileName: null,
    sizeBytes: null,
    local: false,
    remote: "none",
    remoteEncrypted: false,
    remoteDetail: null,
    steps: [],
    warnings: [],
    error: null,
  };
}

let r: BackupRecord;
let logs: string[];

function tracker(extra: Partial<ConstructorParameters<typeof BackupProgressTracker>[1]> = {}): BackupProgressTracker {
  return new BackupProgressTracker(r, { now: () => Date.now(), log: (m) => logs.push(m), ...extra });
}

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(new Date("2026-12-02T10:00:00.000Z"));
  r = record();
  logs = [];
});

afterEach(() => {
  vi.useRealTimers();
});

describe("medidor de progresso do backup", () => {
  it("fase nova publica na hora, com zero bytes, o total e se ele é estimado", () => {
    const t = tracker();
    expect(r.progress).toBeUndefined();
    t.begin("dump", 100 * MB, true);
    expect(r.progress).toEqual({ phase: "dump", bytesDone: 0, bytesTotal: 100 * MB, totalEstimated: true, bytesPerSecond: null, etaSeconds: null });
  });

  it("total desconhecido (null, zero, negativo, NaN): só bytes e taxa, sem previsão", () => {
    const t = tracker();
    for (const total of [null, 0, -5, Number.NaN, Number.POSITIVE_INFINITY]) {
      t.begin("upload", total, false);
      expect(r.progress).toMatchObject({ phase: "upload", bytesTotal: null, totalEstimated: false });
    }
    vi.advanceTimersByTime(6000);
    t.add(60 * MB);
    expect(r.progress).toMatchObject({ bytesDone: 60 * MB, bytesTotal: null, etaSeconds: null });
    expect(r.progress!.bytesPerSecond).toBeGreaterThan(0);
  });

  it("antes de uma fase, bytes são ignorados (nada publicado)", () => {
    const t = tracker();
    t.add(10);
    t.set(20);
    expect(r.progress).toBeUndefined();
  });

  it("taxa e previsão: depois de 5 s de amostra, com total conhecido", () => {
    const t = tracker();
    t.begin("compress", 100 * MB, false);
    for (let s = 1; s <= 6; s++) {
      vi.advanceTimersByTime(1000);
      t.set(s * 10 * MB);
      if (s < 5) expect(r.progress!.etaSeconds).toBeNull();
    }
    expect(r.progress).toMatchObject({ phase: "compress", bytesDone: 60 * MB });
    expect(r.progress!.bytesPerSecond).toBeCloseTo(10 * MB, -3);
    expect(r.progress!.etaSeconds).toBe(4);
  });

  it("no máximo uma atualização a cada 500 ms: os bytes somam e o último valor sai quando o intervalo vence", () => {
    expect(BACKUP_PROGRESS_INTERVAL_MS).toBe(500);
    const t = tracker();
    t.begin("dump", 10 * MB, true);
    const seen: number[] = [];
    for (let i = 1; i <= 10; i++) {
      vi.setSystemTime(Date.parse("2026-12-02T10:00:00.000Z") + i * 100);
      t.add(1000);
      seen.push(r.progress!.bytesDone);
    }
    // publicou só aos 500 ms e aos 1000 ms (com tudo o que tinha somado até ali)
    expect(seen).toEqual([0, 0, 0, 0, 5000, 5000, 5000, 5000, 5000, 10_000]);
    // dentro do intervalo de novo: o valor fica pendente…
    vi.setSystemTime(Date.parse("2026-12-02T10:00:01.100Z"));
    t.add(1000);
    expect(r.progress!.bytesDone).toBe(10_000);
    // …e o temporizador publica quando os 500 ms vencem, mesmo sem leitura nova
    vi.advanceTimersByTime(399);
    expect(r.progress!.bytesDone).toBe(10_000);
    vi.advanceTimersByTime(1);
    expect(r.progress!.bytesDone).toBe(11_000);
  });

  it("várias leituras dentro do mesmo intervalo agendam um só temporizador", () => {
    const t = tracker();
    t.begin("dump", null, true);
    t.add(1);
    t.add(2);
    t.add(3);
    expect(vi.getTimerCount()).toBe(1);
    vi.advanceTimersByTime(500);
    expect(r.progress!.bytesDone).toBe(6);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("fase nova zera o medidor (bytes, taxa, previsão) e sai na hora, mesmo dentro do intervalo", () => {
    const t = tracker();
    t.begin("compress", 100 * MB, false);
    for (let s = 1; s <= 6; s++) {
      vi.advanceTimersByTime(1000);
      t.set(s * 10 * MB);
    }
    expect(r.progress!.etaSeconds).not.toBeNull();
    t.add(MB); // pendente no temporizador
    t.begin("upload", 50 * MB, false);
    expect(r.progress).toEqual({ phase: "upload", bytesDone: 0, bytesTotal: 50 * MB, totalEstimated: false, bytesPerSecond: null, etaSeconds: null });
    // o temporizador da fase anterior foi cancelado: não publica o valor velho
    vi.advanceTimersByTime(1000);
    expect(r.progress).toMatchObject({ phase: "upload", bytesDone: 0 });
  });

  it("set: valor absoluto; negativo, NaN e infinito contam como zero", () => {
    const t = tracker({ intervalMs: 0 });
    t.begin("upload", 10, false);
    t.set(7);
    expect(r.progress!.bytesDone).toBe(7);
    for (const v of [-1, Number.NaN, Number.POSITIVE_INFINITY]) {
      t.set(v);
      expect(r.progress!.bytesDone).toBe(0);
    }
    t.add(Number.NaN);
    t.add(-3);
    expect(r.progress!.bytesDone).toBe(0);
  });

  it("clear: o progress some e nada o traz de volta (nem o temporizador pendente)", () => {
    const t = tracker();
    t.begin("verify", 10 * MB, false);
    t.add(MB);
    expect(vi.getTimerCount()).toBe(1);
    t.clear();
    expect("progress" in r).toBe(false);
    expect(vi.getTimerCount()).toBe(0);
    t.begin("dump", 1, true);
    t.add(5);
    vi.advanceTimersByTime(5000);
    expect("progress" in r).toBe(false);
  });

  it("erro na medição: não lança, registra uma vez, tira o progress e desliga o medidor", () => {
    let calls = 0;
    const t = tracker({
      compute: () => {
        calls++;
        throw new Error("conta impossível");
      },
    });
    expect(() => t.begin("dump", 10, true)).not.toThrow();
    expect(() => t.add(5)).not.toThrow();
    expect(() => t.set(5)).not.toThrow();
    expect(() => t.begin("compress", 10, false)).not.toThrow();
    expect(r.progress).toBeUndefined();
    expect(calls).toBe(1);
    expect(logs).toHaveLength(1);
    expect(logs[0]).toMatch(/Loja.*conta impossível.*continua sem a barra/);
    expect(() => t.clear()).not.toThrow();
  });

  it("erro no temporizador que publica o último valor também é engolido", () => {
    let fail = false;
    const t = tracker({
      compute: (meter, sample) => {
        if (fail) throw new Error("falhou depois");
        return nextBackupProgress(meter, sample);
      },
    });
    t.begin("dump", 10, true);
    t.add(3);
    fail = true;
    expect(() => vi.advanceTimersByTime(500)).not.toThrow();
    expect(r.progress).toBeUndefined();
    expect(logs).toEqual([expect.stringMatching(/falhou depois/)]);
  });

  it("erro que não é Error também vira texto no log", () => {
    const t = tracker({
      compute: () => {
        throw "texto solto";
      },
    });
    t.begin("dump", 1, true);
    expect(logs[0]).toMatch(/texto solto/);
  });

  it("sem log: o erro só desliga o medidor", () => {
    const t = new BackupProgressTracker(r, {
      now: () => Date.now(),
      compute: () => {
        throw new Error("x");
      },
    });
    expect(() => t.begin("dump", 1, true)).not.toThrow();
    expect(r.progress).toBeUndefined();
  });

  it("relógio que volta não adia a publicação além de um intervalo", () => {
    let clock = Date.now();
    const t = tracker({ now: () => clock });
    t.begin("dump", null, true);
    clock -= 60_000;
    t.add(9);
    expect(r.progress!.bytesDone).toBe(0);
    vi.advanceTimersByTime(500);
    expect(r.progress!.bytesDone).toBe(9);
  });

  it("NO_PROGRESS (restauração, conferência): não mede nem lança", () => {
    expect(() => {
      NO_PROGRESS.begin("dump", 1, true);
      NO_PROGRESS.add(1);
      NO_PROGRESS.set(1);
      NO_PROGRESS.clear();
    }).not.toThrow();
  });
});
