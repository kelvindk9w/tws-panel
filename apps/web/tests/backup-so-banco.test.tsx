/**
 * backup-so-banco.test.tsx — backup "só do banco" na tela: o botão "Só o
 * banco" aparece e some conforme a detecção guardada, as mensagens de
 * detection_failed (409) e no_databases (400), o aviso de fila, o selo
 * "Só banco" (histórico, último backup, pontos de restauração), o último
 * backup completo ao lado de um só do banco, a escolha padrão da restauração
 * (completo antes do -banco) e o aviso ao restaurar um só do banco.
 */
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { MemoryRouter } from "react-router";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { BackupPoint, BackupRecord, BackupsStatus, ProjectBackupDetection, ProjectBackupView } from "@paas/core";

const apiFetchMock = vi.hoisted(() => vi.fn());
vi.mock("@/lib/api", async (importOriginal) => {
  const real = await importOriginal<typeof import("../src/lib/api")>();
  return { ...real, apiFetch: apiFetchMock };
});

import { setLocale } from "@/i18n/core";
import { ApiRequestError } from "@/lib/api";
import { ProjectBackupsCard, dbOnlyBlock } from "@/components/project/ProjectBackupsCard";
import { RestoreDialog, defaultRestorePoint, type RestoreTarget } from "@/components/backups/backup-ui";

function record(partial: Partial<BackupRecord> = {}): BackupRecord {
  return {
    id: "r1",
    target: "project:p1",
    targetName: "Loja",
    operation: "backup",
    trigger: "manual",
    status: "success",
    queuedAt: "2026-10-14T12:00:00Z",
    startedAt: "2026-10-14T12:00:00Z",
    finishedAt: "2026-10-14T12:01:00Z",
    fileName: "2026-10-14_09-00.7z",
    sizeBytes: 1000,
    local: true,
    remote: "none",
    remoteEncrypted: false,
    remoteDetail: null,
    steps: [],
    warnings: [],
    error: null,
    ...partial,
  };
}

function detection(partial: Partial<ProjectBackupDetection> = {}): ProjectBackupDetection {
  return {
    detectedAt: "2026-10-14T12:00:00Z",
    databases: [
      { id: "db:db", service: "db", engine: "postgres", image: "postgres:16", databaseName: "loja", user: "app", defaultSelected: true, method: "pg_dump" },
      { id: "db:cache", service: "cache", engine: "redis", image: "redis:7", databaseName: null, user: null, defaultSelected: false, method: "redis" },
    ],
    mounts: [],
    unsavedWrites: [],
    sourceFolder: null,
    error: null,
    ...partial,
  };
}

let view: ProjectBackupView;
let calls: Array<{ key: string; body: unknown }>;
/** Resposta (ou erro) de POST .../run, por escopo. */
let runReply: { full: BackupRecord | Error; database: BackupRecord | Error };
/** Erro de POST .../detect (null = detecta). */
let detectError: Error | null;
/** O que o servidor gravou antes de responder ao POST .../run (ex.: a detecção que falhou). */
let beforeRunReply: (() => void) | null;

function baseView(): ProjectBackupView {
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
      lastBackup: null,
      lastSuccessAt: null,
      lastRemoteVerifiedAt: null,
      nextRunAt: null,
      available: true,
      followsDefaults: true,
    },
    detection: detection(),
    choices: {},
    extraFolders: [],
    history: [],
    destinationConnected: false,
    restoreCheck: {
      settings: { enabled: true, frequency: "daily" },
      isDefault: true,
      last: null,
      unavailableReason: null,
      unavailableCode: null,
      engine: "postgres",
      engines: ["postgres"],
      limits: { memoryMb: 1024, cpus: 1, restoreMinutes: 30 },
    },
  };
}

const STATUS = { timezone: "UTC-03:00", backupHour: 3, archiverAvailable: true, targets: [] } as unknown as BackupsStatus;
let points: BackupPoint[];

beforeEach(() => {
  setLocale("pt-BR");
  view = baseView();
  calls = [];
  points = [];
  detectError = null;
  beforeRunReply = null;
  runReply = { full: record({ id: "full1", status: "running" }), database: record({ id: "db1", status: "running", scope: "database" }) };
  apiFetchMock.mockReset();
  apiFetchMock.mockImplementation(async (path: string, init?: RequestInit) => {
    const key = `${init?.method ?? "GET"} ${path}`;
    const body = init?.body ? JSON.parse(String(init.body)) : undefined;
    calls.push({ key, body });
    switch (key) {
      case "GET /api/backups/projects/p1":
        return view;
      case "GET /api/backups":
        return STATUS;
      case "GET /api/projects/p1/email":
        return { email: { enabled: false } };
      case "GET /api/auth/2fa":
        return { enabled: false };
      case "POST /api/backups/projects/p1/detect":
        if (detectError) throw detectError;
        return view;
      case "POST /api/backups/targets/project:p1/run": {
        beforeRunReply?.();
        const reply = body?.scope === "database" ? runReply.database : runReply.full;
        if (reply instanceof Error) throw reply;
        return reply;
      }
      case "GET /api/backups/targets/project:p1/points":
        return { points };
      default:
        throw new Error(`rota inesperada: ${key}`);
    }
  });
});

afterEach(cleanup);

function renderCard() {
  return render(
    <MemoryRouter>
      <ProjectBackupsCard projectId="p1" projectName="Loja" />
    </MemoryRouter>,
  );
}

const PROJECT: RestoreTarget = { id: "project:p1", kind: "project", name: "Loja" };

function renderDialog(given?: BackupPoint[]) {
  return render(
    <MemoryRouter>
      <RestoreDialog target={PROJECT} onClose={() => {}} points={given} />
    </MemoryRouter>,
  );
}

const FULL_OLD: BackupPoint = { fileName: "2026-10-13_03-00.7z", at: "2026-10-13T06:00:00Z", sizeBytes: 9000, local: true, remote: true, scope: "full" };
const DB_NEW: BackupPoint = { fileName: "2026-10-14_10-00-banco.7z", at: "2026-10-14T13:00:00Z", sizeBytes: 500, local: true, remote: false, scope: "database" };
const DB_OLD: BackupPoint = { fileName: "2026-10-12_10-00-banco.7z", at: "2026-10-12T13:00:00Z", sizeBytes: 400, local: true, remote: false, scope: "database" };

describe("quando o botão 'Só o banco' aparece (dbOnlyBlock)", () => {
  it("com banco marcado: disponível; pela escolha guardada, não pelo padrão", () => {
    expect(dbOnlyBlock(detection(), {})).toBeNull();
    // o padrão do postgres é marcado; desmarcado e salvo, sobra o redis (padrão desmarcado)
    expect(dbOnlyBlock(detection(), { "db:db": false })).toBe("noneMarked");
    // o redis marcado à mão basta
    expect(dbOnlyBlock(detection(), { "db:db": false, "db:cache": true })).toBeNull();
  });

  it("sem detecção, detecção com erro e sem banco nenhum: cada um com o seu motivo", () => {
    expect(dbOnlyBlock(null, {})).toBe("noDetection");
    expect(dbOnlyBlock(detection({ databases: [], error: "o projeto estava parado" }), {})).toBe("detectionError");
    expect(dbOnlyBlock(detection({ databases: [] }), {})).toBe("noDatabases");
  });
});

describe("aba Backups do projeto — Só o banco", () => {
  it("com banco marcado, o botão fica ao lado de Fazer backup agora, com a explicação do motivo", async () => {
    renderCard();
    const button = await screen.findByTestId("db-only-run");
    expect(button).toHaveTextContent("Só o banco");
    expect(button).toBeEnabled();
    expect(screen.getByRole("button", { name: /Fazer backup agora/ })).toBeInTheDocument();
    expect(screen.getByTestId("db-only-hint")).toHaveTextContent(/backup rápido só dos bancos de dados marcados, sem volumes, arquivos e código/);
    expect(screen.queryByTestId("db-only-unavailable")).not.toBeInTheDocument();
  });

  it("nenhum banco marcado (escolha salva): o botão some e a tela diz o que marcar, sem 'Detectar de novo' ali", async () => {
    view.choices = { "db:db": false };
    renderCard();
    const note = await screen.findByTestId("db-only-unavailable");
    expect(note).toHaveTextContent(/Nenhum banco de dados está marcado para o backup/);
    expect(within(note).queryByRole("button")).not.toBeInTheDocument();
    expect(screen.queryByTestId("db-only-run")).not.toBeInTheDocument();
  });

  it("marcar sem salvar não libera o botão: vale a escolha guardada, a que o servidor confere", async () => {
    view.choices = { "db:db": false };
    renderCard();
    await screen.findByTestId("db-only-unavailable");
    fireEvent.click(screen.getByRole("checkbox", { name: /PostgreSQL · serviço db/ }));
    expect(screen.queryByTestId("db-only-run")).not.toBeInTheDocument();
  });

  it("sem banco detectado, com detecção que falhou ou sem detecção: explica e oferece Detectar de novo", async () => {
    for (const [d, text] of [
      [detection({ databases: [] }), /não encontrou banco de dados neste projeto/],
      [detection({ databases: [], error: "o projeto estava parado" }), /não conseguiu conferir os bancos de dados deste projeto/],
      [null, /aparece quando o painel encontrar os bancos de dados/],
    ] as const) {
      view = { ...baseView(), detection: d };
      renderCard();
      const note = await screen.findByTestId("db-only-unavailable");
      expect(note).toHaveTextContent(text);
      expect(screen.queryByTestId("db-only-run")).not.toBeInTheDocument();
      cleanup();
    }
    // o atalho detecta de novo e, com banco marcado, o botão aparece
    view = { ...baseView(), detection: detection({ databases: [] }) };
    renderCard();
    const note = await screen.findByTestId("db-only-unavailable");
    view = baseView();
    fireEvent.click(within(note).getByRole("button", { name: /Detectar de novo/ }));
    expect(await screen.findByTestId("db-only-run")).toBeInTheDocument();
    expect(calls.some((c) => c.key === "POST /api/backups/projects/p1/detect")).toBe(true);
  });

  it("Só o banco pede o escopo 'database'; Fazer backup agora não manda escopo (o completo)", async () => {
    renderCard();
    fireEvent.click(await screen.findByTestId("db-only-run"));
    expect(await screen.findByTestId("project-run-notice")).toHaveTextContent("Backup só do banco iniciado. Acompanhe abaixo.");
    expect(calls.find((c) => c.key === "POST /api/backups/targets/project:p1/run")?.body).toEqual({ scope: "database" });
    calls = [];
    fireEvent.click(screen.getByRole("button", { name: /Fazer backup agora/ }));
    expect(await screen.findByText("Backup na fila. Acompanhe abaixo.")).toBeInTheDocument();
    expect(calls.find((c) => c.key === "POST /api/backups/targets/project:p1/run")?.body).toBeUndefined();
  });

  it("409 detection_failed: mensagem sem jargão, com o detalhe à parte, e a aba recarrega", async () => {
    runReply.database = new ApiRequestError(409, "detection_failed", "docker inspect falhou: container parado");
    renderCard();
    fireEvent.click(await screen.findByTestId("db-only-run"));
    const alert = await screen.findByTestId("project-run-error");
    expect(alert).toHaveTextContent("Não deu para conferir os bancos de dados do projeto agora. Confira se o projeto está rodando e clique em “Detectar de novo”.");
    expect(alert).toHaveTextContent("Detalhe: docker inspect falhou: container parado");
    await waitFor(() => expect(calls.filter((c) => c.key === "GET /api/backups/projects/p1").length).toBeGreaterThanOrEqual(2));
  });

  it("409 detection_failed sem texto do servidor: só a mensagem, sem 'Detalhe'", async () => {
    runReply.database = new ApiRequestError(409, "detection_failed", "");
    renderCard();
    fireEvent.click(await screen.findByTestId("db-only-run"));
    const alert = await screen.findByTestId("project-run-error");
    expect(alert).toHaveTextContent(/Não deu para conferir os bancos de dados/);
    expect(alert).not.toHaveTextContent("Detalhe");
  });

  it("400 no_databases: diz para marcar um banco ou usar o backup completo", async () => {
    runReply.database = new ApiRequestError(400, "no_databases", "Nenhum banco de dados deste projeto está marcado para o backup.");
    renderCard();
    fireEvent.click(await screen.findByTestId("db-only-run"));
    expect(await screen.findByTestId("project-run-error")).toHaveTextContent(
      "Não há banco de dados marcado para copiar. Marque pelo menos um em “O que entra no backup” e salve, ou use “Fazer backup agora” para o backup completo.",
    );
  });

  it("outro erro (ex.: 409 not_deployed) mostra o texto do servidor, para os dois botões", async () => {
    runReply.database = new ApiRequestError(409, "not_deployed", "Faça o primeiro deploy do projeto antes do backup.");
    runReply.full = new ApiRequestError(409, "not_deployed", "Faça o primeiro deploy do projeto antes do backup.");
    renderCard();
    fireEvent.click(await screen.findByTestId("db-only-run"));
    expect(await screen.findByTestId("project-run-error")).toHaveTextContent("Faça o primeiro deploy do projeto antes do backup.");
    fireEvent.click(screen.getByRole("button", { name: /Fazer backup agora/ }));
    await waitFor(() => expect(screen.getByTestId("project-run-error")).toHaveTextContent("Faça o primeiro deploy"));
  });

  it("depois do 409, a aba recarregada mostra o motivo 'detecção falhou' com o atalho, e o atalho responde ali mesmo", async () => {
    runReply.database = new ApiRequestError(409, "detection_failed", "o projeto estava parado");
    // o servidor detecta de novo antes de responder e guarda a detecção com erro
    beforeRunReply = () => {
      view = { ...view, detection: detection({ databases: [], error: "o projeto estava parado" }) };
    };
    renderCard();
    fireEvent.click(await screen.findByTestId("db-only-run"));
    expect(await screen.findByTestId("project-run-error")).toHaveTextContent(/Não deu para conferir os bancos de dados/);
    const note = await screen.findByTestId("db-only-unavailable");
    expect(note).toHaveTextContent(/não conseguiu conferir os bancos de dados deste projeto/);
    expect(screen.queryByTestId("db-only-run")).not.toBeInTheDocument();
    // o atalho: com o projeto de pé, a detecção encontra o banco e o botão volta; o retorno fica perto do clique
    beforeRunReply = null;
    view = { ...view, detection: detection() };
    fireEvent.click(within(note).getByTestId("db-only-detect"));
    expect(await screen.findByTestId("project-run-notice")).toHaveTextContent("Detecção atualizada.");
    expect(screen.queryByTestId("project-run-error")).not.toBeInTheDocument();
    expect(await screen.findByTestId("db-only-run")).toBeInTheDocument();
  });

  it("o atalho 'Detectar de novo' que falha mostra o erro perto dos botões", async () => {
    view = { ...baseView(), detection: null };
    detectError = new ApiRequestError(409, "detection_failed", "Docker não respondeu.");
    renderCard();
    fireEvent.click(await screen.findByTestId("db-only-detect"));
    expect(await screen.findByTestId("project-run-error")).toHaveTextContent("Docker não respondeu.");
    expect(screen.getByTestId("db-only-unavailable")).toBeInTheDocument();
  });

  it("em inglês: os erros 409 e 400 também ficam claros", async () => {
    setLocale("en");
    runReply.database = new ApiRequestError(400, "no_databases", "Nenhum banco de dados deste projeto está marcado para o backup.");
    renderCard();
    const button = await screen.findByTestId("db-only-run");
    expect(button).toHaveTextContent("Database only");
    fireEvent.click(button);
    expect(await screen.findByTestId("project-run-error")).toHaveTextContent(/There is no selected database to copy/);
  });

  it("com um backup completo rodando: Só o banco continua liberado e avisa que entrou na fila", async () => {
    const running = record({ id: "full1", status: "running", finishedAt: null });
    view.target = { ...view.target, lastBackup: running };
    view.history = [running];
    runReply.database = record({ id: "db1", status: "queued", scope: "database", startedAt: null, finishedAt: null });
    renderCard();
    const button = await screen.findByTestId("db-only-run");
    expect(button).toBeEnabled();
    expect(screen.getByRole("button", { name: /Fazer backup agora/ })).toBeDisabled();
    fireEvent.click(button);
    expect(await screen.findByTestId("project-run-notice")).toHaveTextContent(
      "Backup só do banco na fila: começa assim que o backup em andamento terminar.",
    );
  });

  it("com um só do banco rodando: o completo continua liberado e avisa que entrou na fila; Só o banco espera", async () => {
    const running = record({ id: "db1", status: "running", scope: "database", finishedAt: null, fileName: null });
    view.target = { ...view.target, lastBackup: running };
    view.history = [running];
    runReply.full = record({ id: "full1", status: "queued", startedAt: null, finishedAt: null });
    renderCard();
    const button = await screen.findByTestId("db-only-run");
    expect(button).toBeDisabled();
    const full = screen.getByRole("button", { name: /Fazer backup agora/ });
    expect(full).toBeEnabled();
    fireEvent.click(full);
    expect(await screen.findByTestId("project-run-notice")).toHaveTextContent(
      "Backup completo na fila: começa assim que o backup em andamento terminar.",
    );
  });
});

describe("selo 'Só banco' e o último backup completo", () => {
  it("no histórico, só os backups só do banco levam o selo", async () => {
    view.history = [
      record({ id: "db1", fileName: "2026-10-14_10-00-banco.7z", scope: "database" }),
      record({ id: "full1", fileName: "2026-10-13_03-00.7z", scope: "full" }),
      record({ id: "old1", fileName: "2026-10-12_03-00.7z" }),
      record({ id: "rest1", operation: "restore", fileName: "2026-10-14_10-00-banco.7z", scope: "database" }),
    ];
    renderCard();
    const lines = await screen.findAllByTestId("backup-record");
    expect(lines).toHaveLength(4);
    expect(within(lines[0]!).getByTestId("scope-badge")).toHaveTextContent("Só banco");
    expect(within(lines[1]!).queryByTestId("scope-badge")).not.toBeInTheDocument();
    expect(within(lines[2]!).queryByTestId("scope-badge")).not.toBeInTheDocument();
    // a restauração não é um backup: o selo fica só no backup
    expect(within(lines[3]!).queryByTestId("scope-badge")).not.toBeInTheDocument();
  });

  it("último backup só do banco: selo no resumo e o último completo ao lado (o último sucesso do item)", async () => {
    const db = record({ id: "db1", fileName: "2026-10-14_10-00-banco.7z", scope: "database", finishedAt: "2026-10-14T13:00:00Z" });
    view.target = { ...view.target, lastBackup: db, lastSuccessAt: "2026-10-13T06:00:00Z" };
    view.history = [db, record({ id: "full1", fileName: "2026-10-13_03-00.7z", finishedAt: "2026-10-13T06:00:00Z" })];
    renderCard();
    const lastFull = await screen.findByTestId("project-last-full");
    expect(lastFull.textContent).toMatch(/^Último backup completo: 13\/10\/2026/);
    const summary = lastFull.previousElementSibling as HTMLElement;
    expect(within(summary).getByTestId("scope-badge")).toHaveTextContent("Só banco");
  });

  it("completo incompleto ('concluído com avisos') ou agendado sem nada a copiar no histórico NÃO vira o último completo", async () => {
    const db = record({ id: "db1", fileName: "2026-10-14_10-00-banco.7z", scope: "database", finishedAt: "2026-10-14T13:00:00Z" });
    // dump que falhou / Redis sem SAVE: completo com avisos, que o servidor não conta (lastSuccessAt fica no anterior)
    const incomplete = record({ id: "full2", fileName: "2026-10-13_03-00.7z", status: "warning", finishedAt: "2026-10-13T06:00:00Z", warnings: ["SAVE do Redis não confirmou"] });
    // agendado sem nada a copiar: aviso sem arquivo
    const empty = record({ id: "full3", fileName: null, status: "warning", finishedAt: "2026-10-13T09:00:00Z", trigger: "schedule" });
    const failed = record({ id: "full4", status: "failed", finishedAt: "2026-10-13T10:00:00Z" });
    view.target = { ...view.target, lastBackup: db, lastSuccessAt: "2026-10-01T06:00:00Z" };
    view.history = [db, failed, empty, incomplete];
    renderCard();
    expect((await screen.findByTestId("project-last-full")).textContent).toMatch(/^Último backup completo: 01\/10\/2026/);
    cleanup();
    // sem nenhum completo íntegro: diz que ainda não há, mesmo com os "completos" com aviso no histórico
    view.target = { ...view.target, lastSuccessAt: null };
    renderCard();
    expect(await screen.findByTestId("project-last-full")).toHaveTextContent("Ainda sem backup completo.");
  });

  it("último backup completo: sem selo e sem a linha do último completo", async () => {
    const full = record({ id: "full1" });
    view.target = { ...view.target, lastBackup: full };
    view.history = [full];
    renderCard();
    await screen.findAllByTestId("backup-record");
    expect(screen.queryByTestId("project-last-full")).not.toBeInTheDocument();
    expect(screen.queryByTestId("scope-badge")).not.toBeInTheDocument();
  });
});

describe("restauração: escolha padrão e aviso do só do banco", () => {
  it("defaultRestorePoint: o completo mais recente antes de qualquer -banco; só -banco, o mais recente; vazio, nada", () => {
    expect(defaultRestorePoint([DB_NEW, FULL_OLD, DB_OLD])).toBe(FULL_OLD);
    // ponto sem escopo (servidor antigo) vale como completo
    const legacy = { ...FULL_OLD, scope: undefined };
    expect(defaultRestorePoint([DB_NEW, legacy])).toBe(legacy);
    expect(defaultRestorePoint([DB_NEW, DB_OLD])).toBe(DB_NEW);
    expect(defaultRestorePoint([])).toBeNull();
  });

  it("com completo e -banco: vem marcado o completo, mesmo mais antigo; os -banco têm o selo", async () => {
    points = [DB_NEW, FULL_OLD, DB_OLD];
    renderDialog();
    const dialog = await screen.findByTestId("restore-dialog");
    const radios = await within(dialog).findAllByRole("radio", { name: /\d/ });
    const labels = radios.map((r) => r.closest("label") as HTMLElement);
    expect(radios[1]).toBeChecked();
    expect(radios[0]).not.toBeChecked();
    expect(within(labels[0]!).getByTestId("scope-badge")).toHaveTextContent("Só banco");
    expect(within(labels[1]!).queryByTestId("scope-badge")).not.toBeInTheDocument();
    expect(within(labels[2]!).getByTestId("scope-badge")).toBeInTheDocument();
    expect(within(dialog).queryByTestId("restore-database-only")).not.toBeInTheDocument();
    expect(within(dialog).queryByTestId("restore-only-database-points")).not.toBeInTheDocument();
  });

  it("escolher um -banco avisa que só os bancos voltam (volumes, arquivos e código ficam); voltar ao completo tira o aviso", async () => {
    points = [DB_NEW, FULL_OLD];
    renderDialog();
    const dialog = await screen.findByTestId("restore-dialog");
    const radios = await within(dialog).findAllByRole("radio", { name: /\d/ });
    fireEvent.click(radios[0]!);
    expect(within(dialog).getByTestId("restore-database-only")).toHaveTextContent(
      "Este é um backup só do banco: serão restaurados só os bancos de dados que estavam marcados quando ele foi feito. Volumes, arquivos e código do projeto ficam como estão.",
    );
    fireEvent.click(radios[1]!);
    expect(within(dialog).queryByTestId("restore-database-only")).not.toBeInTheDocument();
  });

  it("só há -banco (ex.: Restaurar de outro servidor): escolhe o mais recente e avisa que não há completo", async () => {
    renderDialog([DB_OLD, DB_NEW].sort((a, b) => b.at.localeCompare(a.at)));
    const dialog = await screen.findByTestId("restore-dialog");
    const radios = await within(dialog).findAllByRole("radio", { name: /\d/ });
    expect(radios[0]).toBeChecked();
    expect(within(dialog).getByTestId("restore-only-database-points")).toHaveTextContent(/Não há backup completo para restaurar/);
    expect(within(dialog).getByTestId("restore-database-only")).toBeInTheDocument();
  });

  it("em inglês: selo e aviso traduzidos", async () => {
    setLocale("en");
    renderDialog([DB_NEW]);
    const dialog = await screen.findByTestId("restore-dialog");
    expect(await within(dialog).findByTestId("scope-badge")).toHaveTextContent("Database only");
    expect(within(dialog).getByTestId("restore-database-only")).toHaveTextContent(/only the databases that were selected/);
  });
});
