/**
 * backup-cancelar.test.tsx — "Cancelar backup" na tela:
 *  - o botão junto da barra (aba Backups do projeto; Configurações → Backups: painel, e-mail e a linha do projeto),
 *    também para backup na fila;
 *  - a confirmação diz o que acontece NA ETAPA ATUAL (cada uma das etapas), e acompanha a etapa enquanto aberta;
 *  - "Cancelando…" depois do pedido; aviso no ponto sem volta; nada para restauração, conferência ou backup terminado;
 *  - o pedido (POST na rota do registro, id escapado), a recarga, e o 409/403 mostrados na confirmação;
 *  - a situação "Cancelado" (selo neutro, não é falha), o selo da cópia externa e a nota do que ficou;
 *  - os textos em inglês.
 */
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { MemoryRouter } from "react-router";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { BACKUP_STAGES, type BackupRecord, type BackupStage, type BackupsStatus, type BackupTargetStatus, type ProjectBackupView } from "@paas/core";

const apiFetchMock = vi.hoisted(() => vi.fn());
vi.mock("@/lib/api", async (importOriginal) => {
  const real = await importOriginal<typeof import("../src/lib/api")>();
  return { ...real, apiFetch: apiFetchMock };
});

import { setLocale, translate } from "@/i18n/core";
import { ApiRequestError } from "@/lib/api";
import { BackupCancelButton, cancelNoteText, cancelStageOf } from "@/components/backups/BackupCancel";
import { RecordBadge, RecordLine, remoteBadge } from "@/components/backups/backup-ui";
import { ProjectBackupsCard } from "@/components/project/ProjectBackupsCard";
import { BackupSettings } from "@/pages/settings/BackupSettings";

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
    stage: "dump",
    ...partial,
  };
}

const tr = (key: string, params?: Record<string, string | number>) => translate(key, params);

beforeEach(() => {
  setLocale("pt-BR", { persist: false });
  apiFetchMock.mockReset();
});
afterEach(() => {
  cleanup();
});

function renderButton(r: BackupRecord, onCancelled = vi.fn()) {
  const utils = render(<BackupCancelButton record={r} onCancelled={onCancelled} />);
  return { ...utils, onCancelled };
}

// ---------------------------------------------------------------------------
// Botão e confirmação por etapa
// ---------------------------------------------------------------------------

describe("botão e confirmação", () => {
  const cancellable = BACKUP_STAGES.filter((s) => s !== "queued" && s !== "remote_cleanup");

  it.each(cancellable)("rodando na etapa %s: a confirmação diz a etapa e o que acontece nela", (stage) => {
    renderButton(record({ stage }));
    fireEvent.click(screen.getByRole("button", { name: "Cancelar backup" }));
    const dialog = screen.getByRole("dialog");
    expect(within(dialog).getByText("Cancelar o backup de Loja?")).toBeInTheDocument();
    expect(screen.getByTestId("backup-cancel-dialog")).toHaveAttribute("data-stage", stage);
    expect(screen.getByTestId("backup-cancel-stage")).toHaveTextContent(tr("backups.cancel.now", { stage: tr(`backups.cancel.stage.${stage}`) }));
    expect(screen.getByTestId("backup-cancel-effect")).toHaveTextContent(tr(`backups.cancel.effect.${stage}`));
    // cancelar não é falha
    expect(dialog).toHaveTextContent("Cancelar não conta como falha");
    expect(apiFetchMock).not.toHaveBeenCalled();
  });

  it("cada etapa tem um texto próprio (nenhum repetido) e sem chave crua", () => {
    const effects = BACKUP_STAGES.map((s) => tr(`backups.cancel.effect.${s}`));
    expect(new Set(effects).size).toBe(BACKUP_STAGES.length);
    for (const e of effects) expect(e).not.toMatch(/^backups\./);
  });

  it("textos que importam em cada etapa: banco intacto no dump, e-mail religado, cópia da VPS que fica, envio apagado, enviada não conferida", () => {
    expect(tr("backups.cancel.effect.dump")).toMatch(/dentro do container.*não é alterado/);
    expect(tr("backups.cancel.effect.email_stopped")).toMatch(/religado/);
    expect(tr("backups.cancel.effect.compress_local")).toMatch(/cópias anteriores continuam/);
    for (const s of ["local_saved", "compress_remote", "upload", "remote_verify"] as const) expect(tr(`backups.cancel.effect.${s}`)).toMatch(/cópia da VPS já foi salva e fica/);
    expect(tr("backups.cancel.effect.upload")).toMatch(/apagada do armazenamento externo/);
    expect(tr("backups.cancel.effect.remote_verify")).toMatch(/enviada, não conferida/);
  });

  it("na fila: o botão aparece e a confirmação diz que ele só sai da fila", () => {
    renderButton(record({ status: "queued", startedAt: null, stage: null }));
    fireEvent.click(screen.getByRole("button", { name: "Cancelar backup" }));
    expect(screen.getByTestId("backup-cancel-dialog")).toHaveAttribute("data-stage", "queued");
    expect(screen.getByTestId("backup-cancel-effect")).toHaveTextContent("O backup sai da fila.");
  });

  it("rodando sem etapa ainda: trata como as conferências do começo", () => {
    expect(cancelStageOf({ status: "running", stage: null })).toBe("checks");
    expect(cancelStageOf({ status: "running", stage: undefined })).toBe("checks");
    expect(cancelStageOf({ status: "queued", stage: "dump" })).toBe("queued");
  });

  it("a confirmação aberta acompanha a etapa que a consulta traz", () => {
    const { rerender, onCancelled } = renderButton(record({ stage: "dump" }));
    fireEvent.click(screen.getByRole("button", { name: "Cancelar backup" }));
    expect(screen.getByTestId("backup-cancel-dialog")).toHaveAttribute("data-stage", "dump");
    rerender(<BackupCancelButton record={record({ stage: "upload", local: true })} onCancelled={onCancelled} />);
    expect(screen.getByTestId("backup-cancel-dialog")).toHaveAttribute("data-stage", "upload");
    expect(screen.getByTestId("backup-cancel-effect")).toHaveTextContent(tr("backups.cancel.effect.upload"));
  });

  it("apagando as cópias externas antigas (ponto sem volta): sem botão, com o aviso", () => {
    renderButton(record({ stage: "remote_cleanup" }));
    expect(screen.queryByRole("button", { name: "Cancelar backup" })).toBeNull();
    expect(screen.getByTestId("backup-cancel-too-late")).toHaveTextContent("não dá mais para cancelar");
  });

  it("cancelamento já pedido: 'Cancelando…' desabilitado, sem abrir confirmação", () => {
    renderButton(record({ cancel: { at: "2026-12-02T12:05:00Z", by: "admin", stage: "dump", localKept: false } }));
    const b = screen.getByTestId("backup-cancelling");
    expect(b).toBeDisabled();
    expect(b).toHaveTextContent("Cancelando…");
    expect(screen.queryByTestId("backup-cancel")).toBeNull();
  });

  it.each([
    ["restauração", record({ operation: "restore" })],
    ["conferência", record({ operation: "verify" })],
    ["teste de restauração", record({ operation: "restore_check" })],
    ["backup concluído", record({ status: "success", stage: null })],
    ["backup que falhou", record({ status: "failed", stage: null })],
    ["backup cancelado", record({ status: "cancelled", stage: null, cancel: { at: "x", by: "admin", stage: "dump", localKept: false } })],
  ])("%s: nenhum botão", (_name, r) => {
    const { container } = renderButton(r);
    expect(container).toBeEmptyDOMElement();
  });

  it("sem registro: nada", () => {
    const { container } = render(<BackupCancelButton record={null} onCancelled={vi.fn()} />);
    expect(container).toBeEmptyDOMElement();
  });
});

// ---------------------------------------------------------------------------
// O pedido
// ---------------------------------------------------------------------------

describe("pedido de cancelamento", () => {
  it("confirmar: POST na rota do registro, fecha a confirmação e recarrega a tela", async () => {
    apiFetchMock.mockResolvedValue(record({ cancel: { at: "x", by: "admin", stage: "dump", localKept: false } }));
    const { onCancelled } = renderButton(record());
    fireEvent.click(screen.getByRole("button", { name: "Cancelar backup" }));
    fireEvent.click(screen.getByTestId("backup-cancel-confirm"));
    await waitFor(() => expect(onCancelled).toHaveBeenCalledTimes(1));
    expect(apiFetchMock).toHaveBeenCalledWith("/api/backups/records/r1/cancel", expect.objectContaining({ method: "POST" }));
    expect(screen.queryByRole("dialog")).toBeNull();
  });

  it("'Continuar o backup' fecha sem pedir nada", () => {
    const { onCancelled } = renderButton(record());
    fireEvent.click(screen.getByRole("button", { name: "Cancelar backup" }));
    fireEvent.click(screen.getByRole("button", { name: "Continuar o backup" }));
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(apiFetchMock).not.toHaveBeenCalled();
    expect(onCancelled).not.toHaveBeenCalled();
  });

  it("segurança: o id vai escapado no caminho (não muda de rota)", async () => {
    apiFetchMock.mockResolvedValue(record());
    renderButton(record({ id: "../targets/x?y=1#z" }));
    fireEvent.click(screen.getByRole("button", { name: "Cancelar backup" }));
    fireEvent.click(screen.getByTestId("backup-cancel-confirm"));
    await waitFor(() => expect(apiFetchMock).toHaveBeenCalled());
    expect(apiFetchMock.mock.calls[0]![0]).toBe("/api/backups/records/..%2Ftargets%2Fx%3Fy%3D1%23z/cancel");
  });

  it("terminou nesse meio-tempo (409): mostra o motivo do servidor e recarrega a tela", async () => {
    apiFetchMock.mockRejectedValue(new ApiRequestError(409, "backup_not_running", "Este backup já terminou (concluído). Nada foi alterado."));
    const { onCancelled } = renderButton(record());
    fireEvent.click(screen.getByRole("button", { name: "Cancelar backup" }));
    fireEvent.click(screen.getByTestId("backup-cancel-confirm"));
    expect(await screen.findByRole("alert")).toHaveTextContent("Este backup já terminou (concluído). Nada foi alterado.");
    expect(onCancelled).toHaveBeenCalledTimes(1);
  });

  it("sem permissão (403): mostra o motivo e não recarrega", async () => {
    apiFetchMock.mockRejectedValue(new ApiRequestError(403, "forbidden", "Este token só pode ler."));
    const { onCancelled } = renderButton(record());
    fireEvent.click(screen.getByRole("button", { name: "Cancelar backup" }));
    fireEvent.click(screen.getByTestId("backup-cancel-confirm"));
    expect(await screen.findByRole("alert")).toHaveTextContent("Este token só pode ler.");
    expect(onCancelled).not.toHaveBeenCalled();
    expect(screen.getByRole("dialog")).toBeInTheDocument();
  });

  it("enquanto o pedido anda: botões desabilitados (sem pedido em dobro)", async () => {
    let resolve!: (r: BackupRecord) => void;
    apiFetchMock.mockReturnValue(new Promise<BackupRecord>((r) => (resolve = r)));
    renderButton(record());
    fireEvent.click(screen.getByRole("button", { name: "Cancelar backup" }));
    const confirm = screen.getByTestId("backup-cancel-confirm");
    fireEvent.click(confirm);
    await waitFor(() => expect(confirm).toBeDisabled());
    fireEvent.click(confirm);
    expect(apiFetchMock).toHaveBeenCalledTimes(1);
    await act(async () => resolve(record()));
  });
});

// ---------------------------------------------------------------------------
// Situação "Cancelado" e o que ficou
// ---------------------------------------------------------------------------

const CANCEL = { at: "2026-12-02T12:05:00Z", by: "admin", stage: "dump" as BackupStage, localKept: false };

describe("situação cancelado", () => {
  it("selo 'Cancelado' neutro (não é o vermelho de falha)", () => {
    render(<RecordBadge record={record({ status: "cancelled", cancel: CANCEL })} />);
    const badge = screen.getByText("Cancelado");
    expect(badge.className).toContain("bg-secondary");
    expect(badge.className).not.toContain("text-red-400");
  });

  it("nota do que ficou, por caso", () => {
    const t = tr as Parameters<typeof cancelNoteText>[1];
    expect(cancelNoteText(record({ status: "cancelled", cancel: { ...CANCEL, stage: "queued" } }), t)).toBe("Cancelado na fila por admin: nada foi feito.");
    expect(cancelNoteText(record({ status: "cancelled", cancel: CANCEL }), t)).toBe("Cancelado por admin: nada novo foi gravado; as cópias anteriores continuam.");
    const kept = { ...CANCEL, stage: "upload" as BackupStage, localKept: true };
    expect(cancelNoteText(record({ status: "cancelled", local: true, remote: "none", cancel: kept }), t)).toBe("Cancelado por admin: a cópia da VPS foi salva.");
    expect(cancelNoteText(record({ status: "cancelled", local: true, remote: "cancelled", cancel: kept }), t)).toMatch(/a externa foi cancelada/);
    expect(cancelNoteText(record({ status: "cancelled", local: true, remote: "uploaded", cancel: kept }), t)).toMatch(/enviada, mas não foi conferida/);
    expect(cancelNoteText(record({ status: "cancelled", local: true, remote: "verified", cancel: kept }), t)).toMatch(/antigas não foram apagadas/);
    expect(cancelNoteText(record({ cancel: CANCEL }), t)).toBe("Cancelamento pedido por admin: parando…");
    expect(cancelNoteText(record(), t)).toBeNull();
    expect(cancelNoteText(record({ status: "success", cancel: CANCEL }), t)).toBeNull();
  });

  it("selo da cópia externa: cancelada, enviada não conferida, e nenhum quando não havia cópia externa", () => {
    expect(remoteBadge(record({ status: "cancelled", local: true, remote: "cancelled" }))).toEqual({ label: "Externa cancelada", variant: "secondary" });
    expect(remoteBadge(record({ status: "cancelled", local: true, remote: "uploaded" }))).toEqual({ label: "Externa não conferida", variant: "warning" });
    // fora do cancelamento, "enviado" continua "Conferindo"
    expect(remoteBadge(record({ status: "running", local: true, remote: "uploaded" }))?.label).toBe("Conferindo");
    expect(remoteBadge(record({ status: "cancelled", local: false, remote: "none" }))).toBeNull();
    // conferência guardada de uma cópia cancelada não vale (não há objeto)
    expect(
      remoteBadge(record({ status: "cancelled", local: true, remote: "cancelled", remoteCheck: { status: "ok", at: "x", reason: null } as BackupRecord["remoteCheck"] }))?.label,
    ).toBe("Externa cancelada");
  });

  it("linha do histórico: nota neutra, sem texto vermelho, e 'Conferir' quando a cópia da VPS ficou", () => {
    render(
      <ul>
        <RecordLine
          record={record({ status: "cancelled", local: true, fileName: "loja-2026-12-02-1200.7z", remote: "cancelled", cancel: { ...CANCEL, localKept: true } })}
          onVerify={vi.fn()}
        />
      </ul>,
    );
    const note = screen.getByTestId("backup-cancel-note");
    expect(note).toHaveTextContent("a cópia da VPS foi salva; a externa foi cancelada");
    expect(note.className).not.toContain("red");
    expect(screen.getByText(/cópia externa cancelada/)).toBeInTheDocument();
    expect(screen.getByTestId("backup-checks")).toBeInTheDocument();
  });

  it("cancelado sem cópia da VPS: sem 'Conferir'", () => {
    render(
      <ul>
        <RecordLine record={record({ status: "cancelled", fileName: "loja-2026-12-02-1200.7z", cancel: CANCEL })} onVerify={vi.fn()} />
      </ul>,
    );
    expect(screen.queryByTestId("backup-checks")).toBeNull();
  });
});

// ---------------------------------------------------------------------------
// Nas telas
// ---------------------------------------------------------------------------

function projectView(lastBackup: BackupRecord | null): ProjectBackupView {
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
    history: lastBackup ? [lastBackup] : [],
    destinationConnected: false,
    restoreCheck: null,
  } as unknown as ProjectBackupView;
}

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

function settingsStatus(records: BackupRecord[]): BackupsStatus {
  const on = (id: string) => records.find((r) => r.target === id) ?? null;
  return {
    destination: null,
    encryption: { enabled: true, passwordSet: true, passwordSetAt: "2026-12-01T00:00:00Z", acknowledgedAt: "2026-12-01T00:00:00Z", lastTestAt: null, lastTestOk: null },
    targets: [
      target("panel", "panel", "Painel", { lastBackup: on("panel") }),
      target("email", "email", "E-mail", { lastBackup: on("email") }),
      target("project:p1", "project", "Loja", { lastBackup: on("project:p1"), followsDefaults: true }),
    ],
    projectDefaults: { enabled: true, frequencyHours: 24, localKeep: 2, remoteKeep: 5 },
    running: records.find((r) => r.status === "running") ?? null,
    queued: records.filter((r) => r.status === "queued"),
    history: records,
    timezone: "UTC-03:00",
    backupHour: 3,
    archiverAvailable: true,
    localPath: "/var/lib/paas/backups",
  };
}

describe("aba Backups do projeto", () => {
  it("backup rodando: botão junto da barra; confirmar pede o cancelamento e recarrega a aba", async () => {
    let view = projectView(record({ stage: "files" }));
    const calls: string[] = [];
    apiFetchMock.mockImplementation(async (path: string, init?: RequestInit) => {
      const key = `${init?.method ?? "GET"} ${path}`;
      calls.push(key);
      if (key === "GET /api/backups/projects/p1") return view;
      if (key === "GET /api/backups") return { timezone: "UTC-03:00", backupHour: 3, archiverAvailable: true, targets: [] };
      if (key === "GET /api/projects/p1/email") return { email: { enabled: false } };
      if (key === "GET /api/backups/records/r1") return view.target.lastBackup;
      if (key === "POST /api/backups/records/r1/cancel") {
        view = projectView(record({ status: "cancelled", stage: null, finishedAt: "2026-12-02T12:06:00Z", cancel: { ...CANCEL, stage: "files" } }));
        return record({ cancel: { ...CANCEL, stage: "files" } });
      }
      return undefined;
    });
    render(
      <MemoryRouter>
        <ProjectBackupsCard projectId="p1" projectName="Loja" />
      </MemoryRouter>,
    );
    fireEvent.click(await screen.findByTestId("backup-cancel"));
    expect(screen.getByTestId("backup-cancel-effect")).toHaveTextContent(tr("backups.cancel.effect.files"));
    fireEvent.click(screen.getByTestId("backup-cancel-confirm"));
    await waitFor(() => expect(screen.queryByTestId("backup-cancel")).toBeNull());
    expect(calls).toContain("POST /api/backups/records/r1/cancel");
    expect(calls.filter((c) => c === "GET /api/backups/projects/p1").length).toBeGreaterThanOrEqual(2);
    expect(await screen.findAllByText("Cancelado")).not.toHaveLength(0);
    expect(screen.getAllByTestId("backup-cancel-note")[0]).toHaveTextContent("Cancelado por admin: nada novo foi gravado");
  });

  it("backup na fila: o botão também aparece", async () => {
    apiFetchMock.mockImplementation(async (path: string) => {
      if (path === "/api/backups/projects/p1") return projectView(record({ status: "queued", startedAt: null, stage: null }));
      if (path === "/api/backups") return { timezone: "UTC-03:00", backupHour: 3, archiverAvailable: true, targets: [] };
      if (path === "/api/projects/p1/email") return { email: { enabled: false } };
      return undefined;
    });
    render(
      <MemoryRouter>
        <ProjectBackupsCard projectId="p1" projectName="Loja" />
      </MemoryRouter>,
    );
    fireEvent.click(await screen.findByTestId("backup-cancel"));
    expect(screen.getByTestId("backup-cancel-dialog")).toHaveAttribute("data-stage", "queued");
  });
});

describe("Configurações → Backups", () => {
  function mockSettings(records: BackupRecord[]) {
    apiFetchMock.mockImplementation(async (path: string, init?: RequestInit) => {
      if ((init?.method ?? "GET") === "GET" && path === "/api/backups") return settingsStatus(records);
      if (path.startsWith("/api/backups/records/")) return records.find((r) => path.includes(r.id)) ?? record();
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

  it.each([
    ["panel", "Painel"],
    ["email", "E-mail"],
  ] as const)("backup do %s rodando: botão no cartão dele", async (id, name) => {
    mockSettings([record({ target: id, targetName: name, stage: id === "email" ? "email_stopped" : "dump" })]);
    renderSettings();
    const card = await screen.findByTestId(`target-${id}`);
    fireEvent.click(await within(card).findByTestId("backup-cancel"));
    expect(screen.getByRole("dialog")).toHaveTextContent(`Cancelar o backup de ${name}?`);
    if (id === "email") expect(screen.getByTestId("backup-cancel-effect")).toHaveTextContent("religado");
  });

  it("projeto na fila: botão na linha dele; confirmar chama a rota do registro", async () => {
    const queued = record({ id: "r9", status: "queued", startedAt: null, stage: null });
    mockSettings([queued]);
    renderSettings();
    const row = await screen.findByTestId("projects-card");
    fireEvent.click(await within(row).findByTestId("backup-cancel"));
    fireEvent.click(screen.getByTestId("backup-cancel-confirm"));
    await waitFor(() => expect(apiFetchMock).toHaveBeenCalledWith("/api/backups/records/r9/cancel", expect.objectContaining({ method: "POST" })));
  });
});

// ---------------------------------------------------------------------------
// Inglês
// ---------------------------------------------------------------------------

describe("em inglês", () => {
  it("botão, confirmação, situação e nota", () => {
    setLocale("en", { persist: false });
    renderButton(record({ stage: "upload", local: true }));
    fireEvent.click(screen.getByRole("button", { name: "Cancel backup" }));
    expect(screen.getByRole("dialog")).toHaveTextContent("Cancel the backup of Loja?");
    expect(screen.getByTestId("backup-cancel-stage")).toHaveTextContent("Now: uploading the external copy.");
    expect(screen.getByTestId("backup-cancel-effect")).toHaveTextContent("The upload stops and the part already sent is deleted from external storage.");
    cleanup();
    render(<RecordBadge record={record({ status: "cancelled", cancel: CANCEL })} />);
    expect(screen.getByText("Cancelled")).toBeInTheDocument();
    expect(cancelNoteText(record({ status: "cancelled", cancel: CANCEL }), tr as Parameters<typeof cancelNoteText>[1])).toBe("Cancelled by admin: nothing new was saved; earlier copies stay.");
  });

  it("erro do servidor em português vira o texto traduzido pelo código", async () => {
    setLocale("en", { persist: false });
    apiFetchMock.mockRejectedValue(new ApiRequestError(409, "cancel_too_late", "O backup já está no fim."));
    renderButton(record({ stage: "remote_verify", local: true }));
    fireEvent.click(screen.getByRole("button", { name: "Cancel backup" }));
    fireEvent.click(screen.getByTestId("backup-cancel-confirm"));
    expect(await screen.findByRole("alert")).toHaveTextContent("it can no longer be cancelled");
  });
});
