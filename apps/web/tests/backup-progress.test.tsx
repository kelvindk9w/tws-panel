/**
 * backup-progress.test.tsx — barra de progresso do backup em andamento
 * (record.progress): nome de cada fase (e a segunda compactação da cópia
 * cifrada, que é parte de "Cifrar e enviar"), total conhecido, desconhecido
 * e estimado, previsão nula e presente, formatação pelo idioma,
 * acessibilidade (progressbar com e sem aria-valuenow, movimento reduzido) e
 * a consulta a cada 1,5 s na aba do projeto e em Configurações → Backups:
 * para quando o backup termina, com a aba oculta e ao desmontar, e recarrega
 * a tela uma vez no fim.
 */
import { act, cleanup, render, screen, within } from "@testing-library/react";
import { MemoryRouter } from "react-router";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { BackupProgress, BackupRecord, BackupsStatus, BackupTargetStatus, ProjectBackupView } from "@paas/core";

const apiFetchMock = vi.hoisted(() => vi.fn());
vi.mock("@/lib/api", async (importOriginal) => {
  const real = await importOriginal<typeof import("../src/lib/api")>();
  return { ...real, apiFetch: apiFetchMock };
});

import { setLocale } from "@/i18n/core";
import { ApiRequestError } from "@/lib/api";
import {
  BACKUP_PROGRESS_MAX_BACKOFF_MS,
  BACKUP_PROGRESS_MAX_FAILURES,
  BACKUP_PROGRESS_POLL_MS,
  BackupProgressBar,
  backupProgressDelay,
  formatEta,
  formatProgressBytes,
  isRunningBackup,
  progressBytesText,
  progressFraction,
  progressPhase,
  withLiveRecord,
} from "@/components/backups/BackupProgress";
import { ProjectBackupsCard } from "@/components/project/ProjectBackupsCard";
import { BackupSettings } from "@/pages/settings/BackupSettings";

const GB = 1024 ** 3;
const MB = 1024 ** 2;

function progress(partial: Partial<BackupProgress> = {}): BackupProgress {
  return { phase: "dump", bytesDone: 0, bytesTotal: null, totalEstimated: false, bytesPerSecond: null, etaSeconds: null, ...partial };
}

function record(partial: Partial<BackupRecord> = {}): BackupRecord {
  return {
    id: "r1",
    target: "project:p1",
    targetName: "Loja",
    operation: "backup",
    trigger: "manual",
    status: "running",
    queuedAt: "2026-12-02T12:00:00Z",
    startedAt: "2026-12-02T12:00:00Z",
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
    ...partial,
  };
}

function setVisibility(state: "visible" | "hidden") {
  Object.defineProperty(document, "visibilityState", { configurable: true, value: state });
  document.dispatchEvent(new Event("visibilitychange"));
}

beforeEach(() => {
  setLocale("pt-BR", { persist: false });
  Object.defineProperty(document, "visibilityState", { configurable: true, value: "visible" });
});
afterEach(() => {
  cleanup();
  vi.useRealTimers();
});

// ---------------------------------------------------------------------------
// Formatação
// ---------------------------------------------------------------------------

describe("formatação pelo idioma", () => {
  it("bytes legíveis em pt-BR: vírgula decimal e unidade abreviada", () => {
    expect(formatProgressBytes(1.2 * GB)).toBe("1,2 GB");
    expect(formatProgressBytes(512 * MB)).toBe("512 MB");
    expect(formatProgressBytes(3.4 * MB)).toBe("3,4 MB");
    expect(formatProgressBytes(12 * 1024)).toBe("12 kB");
    expect(formatProgressBytes(512)).toBe("512 bytes");
    expect(formatProgressBytes(2.5 * 1024 ** 4)).toBe("2,5 TB");
  });

  it("valor inválido ou negativo vira zero, sem quebrar a tela", () => {
    expect(formatProgressBytes(-5)).toBe("0 bytes");
    expect(formatProgressBytes(Number.NaN)).toBe("0 bytes");
  });

  it("taxa por segundo", () => {
    expect(formatProgressBytes(18 * MB, true)).toBe("18 MB/s");
    expect(formatProgressBytes(1.5 * GB, true)).toBe("1,5 GB/s");
  });

  it("previsão arredondada: segundos, minutos, horas e horas com minutos", () => {
    expect(formatEta(0.2)).toBe("1 s");
    expect(formatEta(45)).toBe("45 s");
    expect(formatEta(130)).toBe("2 min");
    expect(formatEta(3600)).toBe("1 h");
    expect(formatEta(3600 + 5 * 60)).toBe("1 h 5 min");
  });

  it("em inglês, ponto decimal e as unidades do idioma", () => {
    setLocale("en", { persist: false });
    expect(formatProgressBytes(1.2 * GB)).toBe("1.2 GB");
    expect(formatEta(45)).toBe("45 sec");
    expect(formatEta(2 * 3600)).toBe("2 hr");
    expect(progressBytesText(progress({ bytesDone: 1.2 * GB, bytesTotal: 3.4 * GB, totalEstimated: true }))).toBe("1.2 GB of about 3.4 GB");
  });

  it("texto dos bytes: total conhecido, estimado, estimativa ultrapassada e desconhecido", () => {
    expect(progressBytesText(progress({ bytesDone: 1.2 * GB, bytesTotal: 3.4 * GB }))).toBe("1,2 GB de 3,4 GB");
    expect(progressBytesText(progress({ bytesDone: 1.2 * GB, bytesTotal: 3.4 * GB, totalEstimated: true }))).toBe("1,2 GB de cerca de 3,4 GB");
    expect(progressBytesText(progress({ bytesDone: 3.6 * GB, bytesTotal: 3.4 * GB, totalEstimated: true }))).toBe(
      "3,6 GB (passou da estimativa de cerca de 3,4 GB)",
    );
    expect(progressBytesText(progress({ bytesDone: 1.2 * GB, bytesTotal: null }))).toBe("1,2 GB");
    expect(progressBytesText(progress({ bytesDone: 1.2 * GB, bytesTotal: 0 }))).toBe("1,2 GB");
  });

  it("fração da barra: a do core, e indeterminada com total desconhecido ou estimativa ultrapassada", () => {
    expect(progressFraction(progress({ bytesDone: 50, bytesTotal: 200 }))).toBe(0.25);
    expect(progressFraction(progress({ bytesDone: 50, bytesTotal: null }))).toBeNull();
    expect(progressFraction(progress({ bytesDone: 300, bytesTotal: 200, totalEstimated: true }))).toBeNull();
    // total exato não passa de 1 (o envio de uma vez salta para o total no fim)
    expect(progressFraction(progress({ phase: "upload", bytesDone: 300, bytesTotal: 200 }))).toBe(1);
  });
});

describe("recuo da consulta", () => {
  it("1,5 s sem falha, dobra a cada falha seguida e para em 30 s", () => {
    expect(backupProgressDelay(0)).toBe(1_500);
    expect(backupProgressDelay(-1)).toBe(1_500);
    expect(backupProgressDelay(1)).toBe(3_000);
    expect(backupProgressDelay(2)).toBe(6_000);
    expect(backupProgressDelay(4)).toBe(24_000);
    expect(backupProgressDelay(5)).toBe(BACKUP_PROGRESS_MAX_BACKOFF_MS);
    expect(backupProgressDelay(50)).toBe(30_000);
  });
});

describe("fase e registro", () => {
  it("cada fase tem um nome; a compactação com a cópia externa CIFRADA sendo enviada é a cifra", () => {
    expect(progressPhase({ remote: "none", remoteEncrypted: false }, { phase: "dump" })).toBe("dump");
    expect(progressPhase({ remote: "none", remoteEncrypted: false }, { phase: "compress" })).toBe("compress");
    expect(progressPhase({ remote: "uploading", remoteEncrypted: true }, { phase: "compress" })).toBe("encrypt");
    // sem cifra não há segunda compactação: com o envio já marcado, continua sendo "Compactando"
    expect(progressPhase({ remote: "uploading", remoteEncrypted: false }, { phase: "compress" })).toBe("compress");
    expect(progressPhase({ remote: "uploading", remoteEncrypted: true }, { phase: "upload" })).toBe("upload");
    expect(progressPhase({ remote: "uploaded", remoteEncrypted: true }, { phase: "verify" })).toBe("verify");
  });

  it("só backup rodando conta (não na fila, terminado, restauração nem conferência)", () => {
    expect(isRunningBackup(record())).toBe(true);
    expect(isRunningBackup(record({ status: "queued" }))).toBe(false);
    expect(isRunningBackup(record({ status: "success" }))).toBe(false);
    expect(isRunningBackup(record({ operation: "restore" }))).toBe(false);
    expect(isRunningBackup(record({ operation: "verify" }))).toBe(false);
    expect(isRunningBackup(null)).toBe(false);
    expect(isRunningBackup(undefined)).toBe(false);
  });

  it("withLiveRecord troca só o registro de mesmo id e guarda o que a lista tinha a mais", () => {
    const old = { ...record({ progress: progress({ bytesDone: 1 }) }), localExists: true } as BackupRecord;
    const fresh = record({ progress: progress({ bytesDone: 9 }) });
    const merged = withLiveRecord(old, fresh);
    expect(merged.progress?.bytesDone).toBe(9);
    expect((merged as BackupRecord & { localExists?: boolean }).localExists).toBe(true);
    expect(withLiveRecord(record({ id: "outro" }), fresh).id).toBe("outro");
    expect(withLiveRecord(null, fresh)).toBeNull();
    // registro sem medição: o progresso antigo some
    expect(withLiveRecord(old, record()).progress).toBeNull();
  });
});

// ---------------------------------------------------------------------------
// Componente
// ---------------------------------------------------------------------------

describe("BackupProgressBar", () => {
  it.each([
    ["dump", "none", "Copiando bancos e arquivos"],
    ["compress", "none", "Compactando"],
    ["upload", "uploading", "Enviando para a cópia externa"],
    ["verify", "uploaded", "Conferindo a cópia"],
  ] as const)("fase %s: %s", (phase, remote, label) => {
    render(<BackupProgressBar record={record({ remote, progress: progress({ phase, bytesDone: 10 * MB, bytesTotal: 40 * MB }) })} />);
    expect(screen.getByTestId("backup-progress-phase")).toHaveTextContent(label);
    expect(screen.getByRole("progressbar", { name: label })).toBeInTheDocument();
  });

  it("cópia externa cifrada: a compactação aparece duas vezes, a segunda como parte de Cifrar e enviar, e a barra recomeça", () => {
    const first = record({ steps: [{ label: "Compactar (.7z)", status: "running" }], progress: progress({ phase: "compress", bytesDone: 30 * MB, bytesTotal: 40 * MB }) });
    const { rerender } = render(<BackupProgressBar record={first} />);
    expect(screen.getByTestId("backup-progress-phase")).toHaveTextContent("Compactando");
    expect(screen.getByRole("progressbar")).toHaveAttribute("aria-valuenow", "75");

    const second = record({
      remote: "uploading",
      remoteEncrypted: true,
      steps: [
        { label: "Compactar (.7z)", status: "done" },
        { label: "Cifrar e enviar para o armazenamento externo", status: "running" },
      ],
      progress: progress({ phase: "compress", bytesDone: 4 * MB, bytesTotal: 40 * MB }),
    });
    rerender(<BackupProgressBar record={second} />);
    expect(screen.getByTestId("backup-progress-phase")).toHaveTextContent("Cifrar e enviar: cifrando a cópia externa");
    expect(screen.getByTestId("backup-progress")).toHaveAttribute("data-phase", "encrypt");
    expect(screen.getByRole("progressbar")).toHaveAttribute("aria-valuenow", "10");

    rerender(<BackupProgressBar record={{ ...second, progress: progress({ phase: "upload", bytesDone: 0, bytesTotal: 38 * MB }) }} />);
    expect(screen.getByTestId("backup-progress-phase")).toHaveTextContent("Enviando para a cópia externa");
  });

  it("backup sem cifra com o envio já marcado (hash e listagem do destino): a compactação continua 'Compactando'", () => {
    render(
      <BackupProgressBar
        record={record({
          remote: "uploading",
          remoteEncrypted: false,
          steps: [
            { label: "Compactar (.7z)", status: "done" },
            { label: "Enviar para o armazenamento externo", status: "running" },
          ],
          progress: progress({ phase: "compress", bytesDone: 40 * MB, bytesTotal: 40 * MB }),
        })}
      />,
    );
    expect(screen.getByTestId("backup-progress-phase")).toHaveTextContent(/^Compactando$/);
    expect(screen.getByTestId("backup-progress")).toHaveAttribute("data-phase", "compress");
    expect(screen.queryByText(/cifrando/i)).toBeNull();
  });

  it("total conhecido: barra determinada com porcentagem, bytes, taxa e previsão", () => {
    render(
      <BackupProgressBar
        record={record({ progress: progress({ phase: "upload", bytesDone: 1.2 * GB, bytesTotal: 3.4 * GB, bytesPerSecond: 18 * MB, etaSeconds: 130 }) })}
      />,
    );
    const bar = screen.getByRole("progressbar");
    expect(bar).toHaveAttribute("data-state", "determinate");
    expect(bar).toHaveAttribute("aria-valuenow", "35");
    expect(bar).toHaveAttribute("aria-valuemin", "0");
    expect(bar).toHaveAttribute("aria-valuemax", "100");
    expect(screen.getByTestId("backup-progress-percent")).toHaveTextContent("35%");
    expect(screen.getByTestId("backup-progress-details")).toHaveTextContent("1,2 GB de 3,4 GB · 18 MB/s · faltam cerca de 2 min");
    // o texto legível vai também para o leitor de tela
    expect(bar.getAttribute("aria-valuetext")).toBe("35% · 1,2 GB de 3,4 GB · 18 MB/s · faltam cerca de 2 min");
  });

  it("total estimado (dump): 'cerca de'", () => {
    render(<BackupProgressBar record={record({ progress: progress({ bytesDone: 1.2 * GB, bytesTotal: 3.4 * GB, totalEstimated: true, bytesPerSecond: 18 * MB }) })} />);
    expect(screen.getByTestId("backup-progress-details")).toHaveTextContent("1,2 GB de cerca de 3,4 GB · 18 MB/s");
    expect(screen.getByRole("progressbar")).toHaveAttribute("aria-valuenow", "35");
  });

  it("estimativa ultrapassada: barra indeterminada, sem porcentagem, com o texto dizendo que passou", () => {
    render(<BackupProgressBar record={record({ progress: progress({ bytesDone: 3.6 * GB, bytesTotal: 3.4 * GB, totalEstimated: true }) })} />);
    const bar = screen.getByRole("progressbar");
    expect(bar).toHaveAttribute("data-state", "indeterminate");
    expect(bar).not.toHaveAttribute("aria-valuenow");
    expect(screen.queryByTestId("backup-progress-percent")).toBeNull();
    expect(screen.getByTestId("backup-progress-details")).toHaveTextContent("passou da estimativa de cerca de 3,4 GB");
  });

  it("total desconhecido: barra indeterminada sem aria-valuenow, só os bytes e a taxa", () => {
    render(<BackupProgressBar record={record({ progress: progress({ bytesDone: 700 * MB, bytesTotal: null, bytesPerSecond: 20 * MB }) })} />);
    const bar = screen.getByRole("progressbar");
    expect(bar).toHaveAttribute("data-state", "indeterminate");
    expect(bar).not.toHaveAttribute("aria-valuenow");
    expect(bar).toHaveAttribute("aria-valuemin", "0");
    expect(bar).toHaveAttribute("aria-valuemax", "100");
    expect(screen.queryByTestId("backup-progress-percent")).toBeNull();
    expect(screen.getByTestId("backup-progress-details")).toHaveTextContent(/^700 MB · 20 MB\/s$/);
    expect(bar.getAttribute("aria-valuetext")).toBe("700 MB · 20 MB/s");
  });

  it("previsão nula: sem 'faltam'; taxa nula ou zero: sem taxa", () => {
    const { rerender } = render(<BackupProgressBar record={record({ progress: progress({ bytesDone: 10 * MB, bytesTotal: 40 * MB, bytesPerSecond: null, etaSeconds: null }) })} />);
    expect(screen.getByTestId("backup-progress-details")).toHaveTextContent(/^10 MB de 40 MB$/);
    rerender(<BackupProgressBar record={record({ progress: progress({ bytesDone: 10 * MB, bytesTotal: 40 * MB, bytesPerSecond: 0, etaSeconds: null }) })} />);
    expect(screen.getByTestId("backup-progress-details")).toHaveTextContent(/^10 MB de 40 MB$/);
    rerender(<BackupProgressBar record={record({ progress: progress({ bytesDone: 10 * MB, bytesTotal: 40 * MB, bytesPerSecond: 2 * MB, etaSeconds: 15 }) })} />);
    expect(screen.getByTestId("backup-progress-details")).toHaveTextContent("faltam cerca de 15 s");
  });

  it("envio de uma vez: o salto de 0 ao total no fim mostra 100%, sem erro", () => {
    const { rerender } = render(<BackupProgressBar record={record({ remote: "uploading", progress: progress({ phase: "upload", bytesDone: 0, bytesTotal: 30 * MB }) })} />);
    expect(screen.getByRole("progressbar")).toHaveAttribute("aria-valuenow", "0");
    rerender(<BackupProgressBar record={record({ remote: "uploading", progress: progress({ phase: "upload", bytesDone: 30 * MB, bytesTotal: 30 * MB }) })} />);
    expect(screen.getByRole("progressbar")).toHaveAttribute("aria-valuenow", "100");
    expect(screen.queryByRole("alert")).toBeNull();
  });

  it("nada fora de um backup rodando com medição", () => {
    const { container, rerender } = render(<BackupProgressBar record={record()} />);
    expect(container).toBeEmptyDOMElement();
    rerender(<BackupProgressBar record={record({ progress: null })} />);
    expect(container).toBeEmptyDOMElement();
    rerender(<BackupProgressBar record={record({ status: "success", progress: progress() })} />);
    expect(container).toBeEmptyDOMElement();
    rerender(<BackupProgressBar record={record({ operation: "restore", progress: progress() })} />);
    expect(container).toBeEmptyDOMElement();
    rerender(<BackupProgressBar record={null} />);
    expect(container).toBeEmptyDOMElement();
  });

  it("movimento: a animação da barra só roda sem prefers-reduced-motion", () => {
    const { rerender } = render(<BackupProgressBar record={record({ progress: progress({ bytesDone: 1 }) })} />);
    const moving = screen.getByRole("progressbar").firstElementChild!;
    expect(moving.className).toContain("motion-safe:animate-backup-indeterminate");
    expect(moving.className).toContain("motion-reduce:w-full");
    expect(moving.className).not.toMatch(/(^|\s)animate-/);
    rerender(<BackupProgressBar record={record({ progress: progress({ bytesDone: 1, bytesTotal: 4 }) })} />);
    const fill = screen.getByRole("progressbar").firstElementChild as HTMLElement;
    expect(fill.className).toContain("motion-safe:transition-[width]");
    expect(fill.className).not.toMatch(/(^|\s)transition/);
    expect(fill.style.width).toBe("25%");
  });

  it("em inglês", () => {
    setLocale("en", { persist: false });
    render(
      <BackupProgressBar
        record={record({ progress: progress({ phase: "dump", bytesDone: 1.2 * GB, bytesTotal: 3.4 * GB, totalEstimated: true, bytesPerSecond: 18 * MB, etaSeconds: 130 }) })}
      />,
    );
    expect(screen.getByRole("progressbar", { name: "Copying databases and files" })).toBeInTheDocument();
    expect(screen.getByTestId("backup-progress-details")).toHaveTextContent("1.2 GB of about 3.4 GB · 18 MB/s · about 2 min left");
  });
});

// ---------------------------------------------------------------------------
// Consulta a cada 1,5 s: aba do projeto
// ---------------------------------------------------------------------------

function projectView(lastBackup: BackupRecord | null, history: BackupRecord[] = lastBackup ? [lastBackup] : []): ProjectBackupView {
  return {
    target: {
      id: "project:p1",
      kind: "project",
      name: "Loja",
      folder: "loja",
      enabled: true,
      frequencyHours: 24,
      localKeep: 2,
      remoteKeep: 5,
      lastBackup,
      lastSuccessAt: null,
      lastRemoteVerifiedAt: null,
      nextRunAt: null,
      available: true,
      followsDefaults: true,
    },
    detection: null,
    choices: {},
    extraFolders: [],
    history,
    destinationConnected: false,
    restoreCheck: null,
  } as unknown as ProjectBackupView;
}

const PROJECT_STATUS = { timezone: "UTC-03:00", backupHour: 3, archiverAvailable: true, targets: [] } as unknown as BackupsStatus;

let view: ProjectBackupView;
/** Próximas respostas de GET /api/backups/records/r1 (a última se repete). */
let recordReplies: Array<BackupRecord | Error>;
let calls: string[];

function count(key: string): number {
  return calls.filter((c) => c === key).length;
}

async function flush(ms = 0) {
  await act(async () => {
    await vi.advanceTimersByTimeAsync(ms);
  });
}

function mockProjectApi() {
  apiFetchMock.mockReset();
  apiFetchMock.mockImplementation(async (path: string, init?: RequestInit) => {
    const key = `${init?.method ?? "GET"} ${path}`;
    calls.push(key);
    switch (key) {
      case "GET /api/backups/projects/p1":
        return view;
      case "GET /api/backups":
        return PROJECT_STATUS;
      case "GET /api/projects/p1/email":
        return { email: { enabled: false } };
      case "GET /api/backups/records/r1": {
        const reply = recordReplies.length > 1 ? recordReplies.shift()! : recordReplies[0]!;
        if (reply instanceof Error) throw reply;
        return reply;
      }
      default:
        return undefined;
    }
  });
}

function renderProject() {
  return render(
    <MemoryRouter>
      <ProjectBackupsCard projectId="p1" projectName="Loja" />
    </MemoryRouter>,
  );
}

describe("aba Backups do projeto: consulta a cada 1,5 s", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    calls = [];
    view = projectView(record({ progress: progress({ bytesDone: 1 * GB, bytesTotal: 4 * GB, totalEstimated: true }) }));
    recordReplies = [record({ progress: progress({ bytesDone: 2 * GB, bytesTotal: 4 * GB, totalEstimated: true }) })];
    mockProjectApi();
  });

  it("mostra a barra no 'Último backup' e atualiza a cada 1,5 s só pelo registro, sem recarregar a aba", async () => {
    renderProject();
    await flush();
    expect(screen.getByRole("progressbar")).toHaveAttribute("aria-valuenow", "25");
    expect(count("GET /api/backups/projects/p1")).toBe(1);

    await flush(BACKUP_PROGRESS_POLL_MS - 1);
    expect(count("GET /api/backups/records/r1")).toBe(0);
    await flush(1);
    expect(count("GET /api/backups/records/r1")).toBe(1);
    expect(screen.getByRole("progressbar")).toHaveAttribute("aria-valuenow", "50");

    await flush(BACKUP_PROGRESS_POLL_MS * 3);
    expect(count("GET /api/backups/records/r1")).toBe(4);
    // a consulta da aba inteira (3 s) fica parada enquanto a barra acompanha o backup
    expect(count("GET /api/backups/projects/p1")).toBe(1);
    // uma barra só na aba (o histórico mostra o selo "Rodando")
    expect(screen.getAllByRole("progressbar")).toHaveLength(1);
  });

  it("quando o backup termina, recarrega a aba UMA vez e para de consultar", async () => {
    recordReplies = [record({ progress: progress({ bytesDone: 3 * GB, bytesTotal: 4 * GB }) }), record({ status: "success", finishedAt: "2026-12-02T12:10:00Z" })];
    renderProject();
    await flush();
    await flush(BACKUP_PROGRESS_POLL_MS);
    expect(screen.getByRole("progressbar")).toHaveAttribute("aria-valuenow", "75");
    view = projectView(record({ status: "success", finishedAt: "2026-12-02T12:10:00Z", fileName: "2026-12-02_09-00.7z", local: true }));
    await flush(BACKUP_PROGRESS_POLL_MS);
    expect(count("GET /api/backups/records/r1")).toBe(2);
    expect(count("GET /api/backups/projects/p1")).toBe(2);
    expect(screen.queryByRole("progressbar")).toBeNull();
    expect(screen.getAllByText("Concluído").length).toBeGreaterThan(0);

    await flush(BACKUP_PROGRESS_POLL_MS * 10);
    expect(count("GET /api/backups/records/r1")).toBe(2);
    expect(count("GET /api/backups/projects/p1")).toBe(2);
  });

  it("se a recarga do fim ainda mostra o backup rodando, não consulta o registro de novo: volta à consulta da aba a cada 3 s", async () => {
    recordReplies = [record({ status: "failed", error: "falhou", finishedAt: "2026-12-02T12:10:00Z" })];
    renderProject();
    await flush();
    await flush(BACKUP_PROGRESS_POLL_MS);
    // a aba recarregada ainda diz "rodando": nada de laço de recargas a cada 1,5 s
    expect(count("GET /api/backups/projects/p1")).toBe(2);
    await flush(2999);
    expect(count("GET /api/backups/projects/p1")).toBe(2);
    await flush(1);
    expect(count("GET /api/backups/projects/p1")).toBe(3);
    expect(count("GET /api/backups/records/r1")).toBe(1);
    // a consulta da aba vê o fim
    view = projectView(record({ status: "failed", error: "falhou", finishedAt: "2026-12-02T12:10:00Z" }));
    await flush(3000);
    expect(count("GET /api/backups/projects/p1")).toBe(4);
    expect(screen.queryByRole("progressbar")).toBeNull();
    await flush(3000 * 3);
    expect(count("GET /api/backups/projects/p1")).toBe(4);
    expect(count("GET /api/backups/records/r1")).toBe(1);
  });

  it("registro que sumiu (404): recarrega a aba uma vez", async () => {
    recordReplies = [new ApiRequestError(404, "not_found", "Registro de backup não encontrado.")];
    renderProject();
    await flush();
    view = projectView(null, []);
    await flush(BACKUP_PROGRESS_POLL_MS);
    expect(count("GET /api/backups/projects/p1")).toBe(2);
    expect(screen.queryByRole("progressbar")).toBeNull();
    await flush(BACKUP_PROGRESS_POLL_MS * 4);
    expect(count("GET /api/backups/records/r1")).toBe(1);
  });

  it("falha que não é 404: não recarrega e recua (3 s, 6 s, 12 s); o primeiro sucesso volta a 1,5 s", async () => {
    const fail = () => new ApiRequestError(429, "rate_limited", "Muitas requisições.");
    recordReplies = [fail(), fail(), fail(), record({ progress: progress({ bytesDone: 3 * GB, bytesTotal: 4 * GB }) })];
    renderProject();
    await flush();
    await flush(BACKUP_PROGRESS_POLL_MS); // 1ª falha
    expect(count("GET /api/backups/records/r1")).toBe(1);
    expect(count("GET /api/backups/projects/p1")).toBe(1);
    expect(screen.getByRole("progressbar")).toHaveAttribute("aria-valuenow", "25");
    for (const [n, wait] of [
      [2, 3_000],
      [3, 6_000],
      [4, 12_000],
    ] as const) {
      await flush(wait - 1);
      expect(count("GET /api/backups/records/r1")).toBe(n - 1);
      await flush(1);
      expect(count("GET /api/backups/records/r1")).toBe(n);
    }
    // a 4ª consulta deu certo: a barra anda e o ritmo volta a 1,5 s
    expect(screen.getByRole("progressbar")).toHaveAttribute("aria-valuenow", "75");
    await flush(BACKUP_PROGRESS_POLL_MS);
    expect(count("GET /api/backups/records/r1")).toBe(5);
    await flush(BACKUP_PROGRESS_POLL_MS);
    expect(count("GET /api/backups/records/r1")).toBe(6);
    // nada disso recarregou a aba nem ligou a consulta de 3 s
    expect(count("GET /api/backups/projects/p1")).toBe(1);
  });

  it("5 falhas seguidas: para de consultar o registro e devolve a aba à consulta de 3 s", async () => {
    recordReplies = [new ApiRequestError(503, "unavailable", "fora")];
    renderProject();
    await flush();
    // 1,5 s + 3 + 6 + 12 + 24: cinco falhas
    for (const wait of [BACKUP_PROGRESS_POLL_MS, 3_000, 6_000, 12_000, 24_000]) await flush(wait);
    expect(count("GET /api/backups/records/r1")).toBe(BACKUP_PROGRESS_MAX_FAILURES);
    expect(count("GET /api/backups/projects/p1")).toBe(1);
    // a aba volta a se atualizar sozinha, a cada 3 s, e o registro não é mais consultado
    await flush(3_000);
    expect(count("GET /api/backups/projects/p1")).toBe(2);
    await flush(3_000);
    expect(count("GET /api/backups/projects/p1")).toBe(3);
    await flush(60_000);
    expect(count("GET /api/backups/records/r1")).toBe(BACKUP_PROGRESS_MAX_FAILURES);
    // a barra segue com o que a consulta da aba traz
    expect(screen.getByRole("progressbar")).toBeInTheDocument();
  });

  it("falha sem resposta do servidor (rede) conta como falha e recua do mesmo jeito", async () => {
    recordReplies = [new TypeError("Failed to fetch"), record({ progress: progress({ bytesDone: 2 * GB, bytesTotal: 4 * GB }) })];
    renderProject();
    await flush();
    await flush(BACKUP_PROGRESS_POLL_MS);
    await flush(BACKUP_PROGRESS_POLL_MS);
    expect(count("GET /api/backups/records/r1")).toBe(1);
    await flush(3_000 - BACKUP_PROGRESS_POLL_MS);
    expect(count("GET /api/backups/records/r1")).toBe(2);
    expect(screen.getByRole("progressbar")).toHaveAttribute("aria-valuenow", "50");
  });

  it("para com a aba oculta e consulta na hora ao voltar", async () => {
    renderProject();
    await flush();
    await flush(BACKUP_PROGRESS_POLL_MS);
    expect(count("GET /api/backups/records/r1")).toBe(1);

    act(() => setVisibility("hidden"));
    await flush(BACKUP_PROGRESS_POLL_MS * 10);
    expect(count("GET /api/backups/records/r1")).toBe(1);

    act(() => setVisibility("visible"));
    await flush();
    expect(count("GET /api/backups/records/r1")).toBe(2);
    await flush(BACKUP_PROGRESS_POLL_MS);
    expect(count("GET /api/backups/records/r1")).toBe(3);
  });

  it("ao desmontar, nenhum temporizador fica e a resposta atrasada não mexe em nada", async () => {
    let release: (r: BackupRecord) => void = () => {};
    apiFetchMock.mockImplementation(async (path: string, init?: RequestInit) => {
      const key = `${init?.method ?? "GET"} ${path}`;
      calls.push(key);
      if (key === "GET /api/backups/projects/p1") return view;
      if (key === "GET /api/backups") return PROJECT_STATUS;
      if (key === "GET /api/backups/records/r1") return new Promise<BackupRecord>((res) => (release = res));
      return undefined;
    });
    const { unmount } = renderProject();
    await flush();
    await flush(BACKUP_PROGRESS_POLL_MS);
    expect(count("GET /api/backups/records/r1")).toBe(1);
    unmount();
    // a resposta chega depois de desmontar: não recarrega nada
    release(record({ status: "success" }));
    await flush(BACKUP_PROGRESS_POLL_MS * 10);
    expect(count("GET /api/backups/records/r1")).toBe(1);
    expect(count("GET /api/backups/projects/p1")).toBe(1);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("sem backup rodando (só na fila, ou sem medição ainda) não há barra; na fila, segue a consulta da aba a cada 3 s", async () => {
    view = projectView(record({ status: "queued", startedAt: null }));
    renderProject();
    await flush();
    expect(screen.queryByRole("progressbar")).toBeNull();
    await flush(3000);
    expect(count("GET /api/backups/projects/p1")).toBe(2);
    expect(count("GET /api/backups/records/r1")).toBe(0);
  });

  it("backup rodando ainda sem medição: sem barra, mas já acompanha o registro", async () => {
    view = projectView(record());
    recordReplies = [record({ progress: progress({ phase: "compress", bytesDone: 5, bytesTotal: 10 }) })];
    renderProject();
    await flush();
    expect(screen.queryByRole("progressbar")).toBeNull();
    await flush(BACKUP_PROGRESS_POLL_MS);
    expect(screen.getByRole("progressbar", { name: "Compactando" })).toHaveAttribute("aria-valuenow", "50");
  });

  it("o backup rodando que só está no histórico (último backup é outro) também é acompanhado", async () => {
    const running = record({ progress: progress({ bytesDone: 1, bytesTotal: 4 }) });
    view = projectView(record({ id: "r0", status: "success" }), [running]);
    renderProject();
    await flush();
    await flush(BACKUP_PROGRESS_POLL_MS);
    expect(count("GET /api/backups/records/r1")).toBe(1);
  });
});

// ---------------------------------------------------------------------------
// Consulta a cada 1,5 s: Configurações → Backups
// ---------------------------------------------------------------------------

function target(id: string, kind: BackupTargetStatus["kind"], name: string, partial: Partial<BackupTargetStatus> = {}): BackupTargetStatus {
  return {
    id,
    kind,
    name,
    folder: id,
    enabled: true,
    frequencyHours: 24,
    localKeep: 2,
    remoteKeep: 5,
    lastBackup: null,
    lastSuccessAt: null,
    lastRemoteVerifiedAt: null,
    nextRunAt: null,
    available: true,
    ...partial,
  };
}

function settingsStatus(running: BackupRecord | null): BackupsStatus {
  const onTarget = (id: string) => (running && running.target === id ? running : null);
  return {
    destination: null,
    encryption: { enabled: true, passwordSet: true, passwordSetAt: "2026-12-01T00:00:00Z", acknowledgedAt: "2026-12-01T00:00:00Z", lastTestAt: null, lastTestOk: null },
    targets: [
      target("panel", "panel", "Painel", { lastBackup: onTarget("panel") }),
      target("email", "email", "E-mail", { lastBackup: onTarget("email") }),
      target("project:p1", "project", "Loja", { lastBackup: onTarget("project:p1"), followsDefaults: true }),
    ],
    projectDefaults: { enabled: true, frequencyHours: 24, localKeep: 2, remoteKeep: 5 },
    running,
    queued: [],
    history: running ? [running] : [],
    timezone: "UTC-03:00",
    backupHour: 3,
    archiverAvailable: true,
    localPath: "/var/lib/paas/backups",
  };
}

let status: BackupsStatus;

function mockSettingsApi() {
  apiFetchMock.mockReset();
  apiFetchMock.mockImplementation(async (path: string, init?: RequestInit) => {
    const key = `${init?.method ?? "GET"} ${path}`;
    calls.push(key);
    if (key === "GET /api/backups") return status;
    if (key === "GET /api/backups/records/r1") {
      const reply = recordReplies.length > 1 ? recordReplies.shift()! : recordReplies[0]!;
      if (reply instanceof Error) throw reply;
      return reply;
    }
    return undefined;
  });
}

function renderSettings() {
  return render(
    <MemoryRouter>
      <BackupSettings />
    </MemoryRouter>,
  );
}

describe("Configurações → Backups: consulta a cada 1,5 s", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    calls = [];
  });

  it.each([
    ["panel", "Painel"],
    ["email", "E-mail"],
  ] as const)("backup do %s rodando: barra no cartão dele, atualizada pelo registro", async (id, name) => {
    const running = record({ target: id, targetName: name, progress: progress({ phase: "compress", bytesDone: 10, bytesTotal: 100 }) });
    status = settingsStatus(running);
    recordReplies = [{ ...running, progress: progress({ phase: "compress", bytesDone: 60, bytesTotal: 100 }) }];
    mockSettingsApi();
    renderSettings();
    await flush();
    const card = screen.getByTestId("backup-progress").closest("[class*='rounded']") as HTMLElement;
    expect(within(card).getByRole("progressbar")).toHaveAttribute("aria-valuenow", "10");
    expect(screen.getAllByRole("progressbar")).toHaveLength(1);
    await flush(BACKUP_PROGRESS_POLL_MS);
    expect(screen.getByRole("progressbar")).toHaveAttribute("aria-valuenow", "60");
    expect(count("GET /api/backups")).toBe(1);
  });

  it("backup de projeto rodando: barra na linha do projeto; ao terminar, recarrega a página uma vez", async () => {
    const running = record({ progress: progress({ phase: "upload", bytesDone: 1, bytesTotal: 4 }), remote: "uploading" });
    status = settingsStatus(running);
    recordReplies = [record({ status: "success", finishedAt: "2026-12-02T12:10:00Z" })];
    mockSettingsApi();
    renderSettings();
    await flush();
    const row = within(screen.getByTestId("projects-card")).getByRole("progressbar", { name: "Enviando para a cópia externa" });
    expect(row).toHaveAttribute("aria-valuenow", "25");
    status = settingsStatus(null);
    await flush(BACKUP_PROGRESS_POLL_MS);
    expect(count("GET /api/backups")).toBe(2);
    expect(screen.queryByRole("progressbar")).toBeNull();
    await flush(BACKUP_PROGRESS_POLL_MS * 4);
    expect(count("GET /api/backups/records/r1")).toBe(1);
    expect(count("GET /api/backups")).toBe(2);
  });

  it("restauração rodando: sem barra e sem consultar o registro; a página segue a consulta de 3 s", async () => {
    status = settingsStatus(record({ operation: "restore", target: "panel", targetName: "Painel" }));
    recordReplies = [record()];
    mockSettingsApi();
    renderSettings();
    await flush();
    expect(screen.queryByRole("progressbar")).toBeNull();
    await flush(3000);
    expect(count("GET /api/backups")).toBe(2);
    expect(count("GET /api/backups/records/r1")).toBe(0);
  });

  it("ao sair da página, nenhum temporizador fica", async () => {
    status = settingsStatus(record({ target: "panel", targetName: "Painel", progress: progress({ bytesDone: 1, bytesTotal: 2 }) }));
    recordReplies = [status.running!];
    mockSettingsApi();
    const { unmount } = renderSettings();
    await flush();
    await flush(BACKUP_PROGRESS_POLL_MS);
    expect(count("GET /api/backups/records/r1")).toBe(1);
    unmount();
    await flush(BACKUP_PROGRESS_POLL_MS * 5);
    expect(count("GET /api/backups/records/r1")).toBe(1);
    expect(vi.getTimerCount()).toBe(0);
  });
});
