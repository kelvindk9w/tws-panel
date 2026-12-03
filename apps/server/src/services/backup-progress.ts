/**
 * backup-progress.ts — o medidor de bytes de UM backup em andamento.
 *
 * O serviço de backups chama `begin` ao entrar numa fase (dump, compactação,
 * envio, conferência) e `add`/`set` a cada pedaço medido. O medidor passa a
 * leitura pelo `nextBackupProgress` do core (taxa por média móvel e previsão
 * de término) e grava o resultado em `record.progress`, que a tela lê pela
 * rota do registro (GET /api/backups/records/:id) e pelo histórico.
 *
 * Regras:
 *  - no máximo uma atualização do `progress` a cada `intervalMs` (padrão
 *    500 ms) por backup; a leitura que chega antes disso só soma os bytes, e
 *    um temporizador publica o último valor quando o intervalo vence (assim o
 *    número na tela não fica parado num valor velho se o fluxo parar);
 *  - fase nova zera o medidor (taxa e previsão começam de novo) e é publicada
 *    na hora: a tela nunca mostra a fase errada;
 *  - `clear` tira o `progress` do registro (fim do backup, com sucesso ou
 *    falha) e desliga o temporizador;
 *  - nada aqui lança: um erro na medição registra UMA mensagem no log,
 *    desliga o medidor e tira o `progress`, e o backup segue normalmente.
 *
 * O `progress` vive só na memória: o histórico gravado em disco sai sem ele
 * (ver BackupService.persist).
 */
import { nextBackupProgress, type BackupProgressPhase, type BackupRecord } from "@paas/core";

/** Intervalo mínimo entre duas atualizações do `progress` de um backup. */
export const BACKUP_PROGRESS_INTERVAL_MS = 500;

export interface BackupProgressTrackerOptions {
  /** Relógio em milissegundos (o do serviço). */
  now: () => number;
  log?: (message: string) => void;
  intervalMs?: number;
  /** Cálculo da leitura (padrão `nextBackupProgress`); os testes trocam para simular erro. */
  compute?: typeof nextBackupProgress;
}

type Meter = ReturnType<typeof nextBackupProgress>["meter"];

function finiteNonNegative(n: number): number {
  return typeof n === "number" && Number.isFinite(n) && n > 0 ? n : 0;
}

export class BackupProgressTracker {
  private readonly now: () => number;
  private readonly log: (message: string) => void;
  private readonly intervalMs: number;
  private readonly compute: typeof nextBackupProgress;
  private phase: BackupProgressPhase | null = null;
  private total: number | null = null;
  private estimated = false;
  private bytes = 0;
  private meter: Meter | null = null;
  private lastPublishAt = Number.NEGATIVE_INFINITY;
  private timer: ReturnType<typeof setTimeout> | null = null;
  private broken = false;
  private closed = false;

  constructor(
    private readonly record: BackupRecord,
    opts: BackupProgressTrackerOptions,
  ) {
    this.now = opts.now;
    this.log = opts.log ?? (() => undefined);
    this.intervalMs = opts.intervalMs ?? BACKUP_PROGRESS_INTERVAL_MS;
    this.compute = opts.compute ?? nextBackupProgress;
  }

  /** Fase nova: zera os bytes e o medidor e publica na hora. `total` null ou ≤ 0 = desconhecido. */
  begin(phase: BackupProgressPhase, total: number | null, estimated: boolean): void {
    this.guard(() => {
      this.stopTimer();
      this.phase = phase;
      this.total = total !== null && Number.isFinite(total) && total > 0 ? total : null;
      this.estimated = estimated;
      this.bytes = 0;
      this.meter = null;
      this.publish();
    });
  }

  /** Soma bytes feitos na fase (um pedaço de um fluxo). */
  add(bytes: number): void {
    this.guard(() => {
      if (this.phase === null) return;
      this.bytes += finiteNonNegative(bytes);
      this.sample();
    });
  }

  /** Bytes feitos na fase, em valor absoluto (o envio em partes, a porcentagem do 7-Zip). */
  set(bytesDone: number): void {
    this.guard(() => {
      if (this.phase === null) return;
      this.bytes = finiteNonNegative(bytesDone);
      this.sample();
    });
  }

  /** Fim do backup (sucesso ou falha): o `progress` some do registro. */
  clear(): void {
    this.closed = true;
    this.stopTimer();
    delete this.record.progress;
  }

  private sample(): void {
    const wait = this.lastPublishAt + this.intervalMs - this.now();
    if (wait <= 0) {
      this.stopTimer();
      this.publish();
      return;
    }
    // Dentro do intervalo: guarda os bytes e publica o último valor quando o intervalo vencer
    // (relógio que voltou não adia além de um intervalo).
    if (this.timer === null) {
      this.timer = setTimeout(() => {
        this.timer = null;
        this.guard(() => this.publish());
      }, Math.min(wait, this.intervalMs));
      this.timer.unref?.();
    }
  }

  private publish(): void {
    if (this.phase === null) return;
    const at = this.now();
    const { meter, progress } = this.compute(this.meter, {
      phase: this.phase,
      bytesDone: this.bytes,
      bytesTotal: this.total,
      totalEstimated: this.estimated,
      atMs: at,
    });
    this.meter = meter;
    this.lastPublishAt = at;
    this.record.progress = progress;
  }

  private stopTimer(): void {
    if (this.timer !== null) clearTimeout(this.timer);
    this.timer = null;
  }

  /** Um erro na medição nunca chega ao backup: registra uma vez, desliga o medidor e tira o `progress`. */
  private guard(fn: () => void): void {
    if (this.broken || this.closed) return;
    try {
      fn();
    } catch (err) {
      this.broken = true;
      this.stopTimer();
      delete this.record.progress;
      this.log(`Backups: a medição do progresso de ${this.record.targetName} parou (${err instanceof Error ? err.message : String(err)}); o backup continua sem a barra.`);
    }
  }
}

/** Medidor que não mede (restauração, conferência e qualquer operação que não é backup). */
export const NO_PROGRESS: Pick<BackupProgressTracker, "begin" | "add" | "set" | "clear"> = {
  begin: () => undefined,
  add: () => undefined,
  set: () => undefined,
  clear: () => undefined,
};
