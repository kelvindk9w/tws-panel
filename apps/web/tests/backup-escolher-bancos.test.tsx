/**
 * backup-escolher-bancos.test.tsx — escolher os bancos de cada servidor na tela: a lista com o tamanho sob cada
 * servidor (todos marcados por padrão), salvar as EXCLUSÕES, o aviso de "todos desmarcados", a janela de "Fazer
 * backup agora"/"Só o banco" (escolha só desta vez), "Fora deste backup, por escolha" no histórico e o aviso na
 * restauração. Em pt-BR e en.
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
import { ProjectBackupsCard, dbOnlyBlock } from "@/components/project/ProjectBackupsCard";
import { choosableServers } from "@/components/project/BackupRunDialog";
import { RestoreDialog, excludedNames } from "@/components/backups/backup-ui";

const MB = 1024 * 1024;
const GB = 1024 * MB;

function record(partial: Partial<BackupRecord> = {}): BackupRecord {
  return {
    id: "r1",
    target: "project:p1",
    targetName: "Loja",
    operation: "backup",
    trigger: "schedule",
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
      {
        id: "db:db",
        service: "db",
        engine: "postgres",
        image: "postgres:16",
        databaseName: "app",
        user: "app",
        defaultSelected: true,
        method: "pg_dump",
        databases: [
          { name: "app", sizeBytes: 112 * MB },
          { name: "dados_publicos", sizeBytes: 11 * GB },
        ],
        databasesError: null,
      },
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
let points: BackupPoint[];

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
    excludedDatabases: {},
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

beforeEach(() => {
  setLocale("pt-BR");
  view = baseView();
  calls = [];
  points = [];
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
      case "PUT /api/backups/targets/project:p1":
        return undefined;
      case "POST /api/backups/targets/project:p1/run":
        return record({ id: "run1", status: "running", trigger: "manual", scope: body?.scope ?? "full" });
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

const runCalls = () => calls.filter((c) => c.key === "POST /api/backups/targets/project:p1/run");

describe("configuração: os bancos de cada servidor", () => {
  it("lista os bancos com o tamanho, todos marcados; desmarcar e salvar manda só a exclusão", async () => {
    renderCard();
    const lista = await screen.findByTestId("db-list-db");
    expect(lista).toHaveTextContent("Bancos neste servidor");
    expect(lista).toHaveTextContent("um banco criado depois entra sozinho");
    const app = within(lista).getByRole("checkbox", { name: /app · 112/ });
    const dados = within(lista).getByRole("checkbox", { name: /dados_publicos · 11/ });
    expect(app).toBeChecked();
    expect(dados).toBeChecked();
    const salvar = screen.getByRole("button", { name: "Salvar itens" });
    expect(salvar).toBeDisabled();
    fireEvent.click(dados);
    expect(dados).not.toBeChecked();
    expect(salvar).toBeEnabled();
    fireEvent.click(salvar);
    await waitFor(() => expect(calls.some((c) => c.key === "PUT /api/backups/targets/project:p1")).toBe(true));
    const put = calls.find((c) => c.key === "PUT /api/backups/targets/project:p1")!.body as { excludedDatabases: unknown };
    expect(put.excludedDatabases).toEqual({ "db:db": ["dados_publicos"] });
  });

  it("marcar de novo volta ao salvo (nada a salvar); a escolha salva aparece desmarcada", async () => {
    view.excludedDatabases = { "db:db": ["dados_publicos"] };
    renderCard();
    const lista = await screen.findByTestId("db-list-db");
    const dados = within(lista).getByRole("checkbox", { name: /dados_publicos/ });
    expect(dados).not.toBeChecked();
    fireEvent.click(dados);
    fireEvent.click(dados);
    expect(screen.getByRole("button", { name: "Salvar itens" })).toBeDisabled();
  });

  it("todos desmarcados: aviso claro de que o servidor fica fora, como desmarcado", async () => {
    renderCard();
    const lista = await screen.findByTestId("db-list-db");
    for (const box of within(lista).getAllByRole("checkbox")) fireEvent.click(box);
    expect(screen.getByTestId("db-list-all-excluded-db")).toHaveTextContent(/Todos os bancos deste servidor estão desmarcados: ele fica fora do backup/);
  });

  it("sem lista: detecção antiga manda detectar de novo; erro mostra o motivo; exclusão salva aparece em texto", async () => {
    view.detection = detection();
    const db = view.detection.databases[0]!;
    delete db.databases;
    view.excludedDatabases = { "db:db": ["dados_publicos"] };
    const { unmount } = renderCard();
    expect(await screen.findByTestId("db-list-db")).toHaveTextContent(/Detectar de novo/);
    expect(screen.getByTestId("db-list-saved-out-db")).toHaveTextContent("Fora do backup, por escolha: dados_publicos");
    unmount();
    db.databases = null;
    db.databasesError = "O servidor do banco está parado.";
    renderCard();
    expect(await screen.findByTestId("db-list-db")).toHaveTextContent(/O servidor do banco está parado\. Enquanto isso, todos os bancos entram no backup/);
  });

  it("servidor desmarcado não mostra a lista; Redis/MongoDB não têm lista", async () => {
    view.choices = { "db:db": false };
    renderCard();
    await screen.findByText("Bancos de dados");
    expect(screen.queryByTestId("db-list-db")).not.toBeInTheDocument();
  });

  it("salvar tira da escolha os nomes que não existem mais no servidor", async () => {
    view.excludedDatabases = { "db:db": ["apagado", "dados_publicos"] };
    renderCard();
    const lista = await screen.findByTestId("db-list-db");
    fireEvent.click(within(lista).getByRole("checkbox", { name: /app/ }));
    fireEvent.click(screen.getByRole("button", { name: "Salvar itens" }));
    await waitFor(() => expect(calls.some((c) => c.key === "PUT /api/backups/targets/project:p1")).toBe(true));
    expect((calls.find((c) => c.key === "PUT /api/backups/targets/project:p1")!.body as { excludedDatabases: unknown }).excludedDatabases).toEqual({
      "db:db": ["app", "dados_publicos"],
    });
  });
});

describe("dbOnlyBlock e choosableServers", () => {
  it("servidor com todos os bancos desmarcados vale como desmarcado", () => {
    expect(dbOnlyBlock(detection(), {}, { "db:db": ["app", "dados_publicos"] })).toBe("allExcluded");
    expect(dbOnlyBlock(detection(), {}, { "db:db": ["app"] })).toBeNull();
    expect(dbOnlyBlock(detection(), {})).toBeNull();
  });

  it("só servidores marcados, com lista conhecida e com banco", () => {
    expect(choosableServers(detection(), {}).map((d) => d.id)).toEqual(["db:db"]);
    expect(choosableServers(detection(), { "db:db": false })).toEqual([]);
    expect(choosableServers(null, {})).toEqual([]);
    const semLista = detection();
    semLista.databases[0]!.databases = null;
    expect(choosableServers(semLista, {})).toEqual([]);
  });

  it("o aviso do 'Só o banco' diz que todos estão desmarcados (sem o atalho de detectar)", async () => {
    view.excludedDatabases = { "db:db": ["app", "dados_publicos"] };
    renderCard();
    const bloco = await screen.findByTestId("db-only-unavailable");
    expect(bloco).toHaveTextContent(/Todos os bancos dos servidores marcados estão desmarcados/);
    expect(screen.queryByTestId("db-only-detect")).not.toBeInTheDocument();
  });
});

describe("janela do backup manual: escolha só desta vez", () => {
  it("Fazer backup agora abre a janela já com a escolha salva; sem mudar nada, o pedido é o de sempre", async () => {
    view.excludedDatabases = { "db:db": ["dados_publicos"] };
    renderCard();
    fireEvent.click(await screen.findByRole("button", { name: /Fazer backup agora/ }));
    const dialog = screen.getByTestId("backup-run-dialog");
    expect(within(dialog).getByTestId("backup-run-only-this-time")).toHaveTextContent(/vale só para este backup.*continua a mesma/);
    expect(within(dialog).getByRole("checkbox", { name: /dados_publicos/ })).not.toBeChecked();
    expect(within(dialog).getByRole("checkbox", { name: /app/ })).toBeChecked();
    expect(runCalls()).toEqual([]);
    fireEvent.click(within(dialog).getByTestId("backup-run-start"));
    await waitFor(() => expect(runCalls()).toHaveLength(1));
    expect(runCalls()[0]!.body).toBeUndefined();
    expect(screen.queryByTestId("backup-run-dialog")).not.toBeInTheDocument();
  });

  it("o que muda na janela vai só no pedido (a configuração não é salva)", async () => {
    view.excludedDatabases = { "db:db": ["dados_publicos"] };
    renderCard();
    fireEvent.click(await screen.findByRole("button", { name: /Fazer backup agora/ }));
    const dialog = screen.getByTestId("backup-run-dialog");
    fireEvent.click(within(dialog).getByRole("checkbox", { name: /dados_publicos/ }));
    expect(within(dialog).getByTestId("backup-run-changed")).toBeInTheDocument();
    fireEvent.click(within(dialog).getByTestId("backup-run-start"));
    await waitFor(() => expect(runCalls()).toHaveLength(1));
    expect(runCalls()[0]!.body).toEqual({ excludedDatabases: { "db:db": [] } });
    expect(calls.some((c) => c.key === "PUT /api/backups/targets/project:p1")).toBe(false);
  });

  it("Só o banco: manda o escopo e a escolha; tudo desmarcado bloqueia o começo; Cancelar não pede nada", async () => {
    renderCard();
    fireEvent.click(await screen.findByTestId("db-only-run"));
    let dialog = screen.getByTestId("backup-run-dialog");
    expect(dialog).toHaveAccessibleName("Backup só do banco");
    for (const box of within(dialog).getAllByRole("checkbox")) fireEvent.click(box);
    expect(within(dialog).getByTestId("backup-run-nothing")).toBeInTheDocument();
    expect(within(dialog).getByTestId("backup-run-all-excluded")).toBeInTheDocument();
    expect(within(dialog).getByTestId("backup-run-start")).toBeDisabled();
    fireEvent.click(within(dialog).getByRole("button", { name: "Cancelar" }));
    expect(runCalls()).toEqual([]);
    fireEvent.click(screen.getByTestId("db-only-run"));
    dialog = screen.getByTestId("backup-run-dialog");
    fireEvent.click(within(dialog).getByRole("checkbox", { name: /app/ }));
    fireEvent.click(within(dialog).getByTestId("backup-run-start"));
    await waitFor(() => expect(runCalls()).toHaveLength(1));
    expect(runCalls()[0]!.body).toEqual({ scope: "database", excludedDatabases: { "db:db": ["app"] } });
  });

  it("sem lista de bancos para escolher, o backup começa direto (como antes)", async () => {
    view.detection!.databases[0]!.databases = null;
    renderCard();
    fireEvent.click(await screen.findByRole("button", { name: /Fazer backup agora/ }));
    await waitFor(() => expect(runCalls()).toHaveLength(1));
    expect(screen.queryByTestId("backup-run-dialog")).not.toBeInTheDocument();
  });

  it("em inglês", async () => {
    setLocale("en");
    renderCard();
    fireEvent.click(await screen.findByRole("button", { name: /Back up now/ }));
    const dialog = screen.getByTestId("backup-run-dialog");
    expect(within(dialog).getByTestId("backup-run-only-this-time")).toHaveTextContent(/applies to this backup only/);
    expect(screen.getByTestId("db-list-db")).toHaveTextContent("Databases on this server");
  });
});

describe("registro e restauração", () => {
  it("o histórico mostra 'Fora deste backup, por escolha' com serviço/banco", async () => {
    view.history = [record({ excludedDatabases: [{ service: "db", names: ["dados_publicos"] }] })];
    renderCard();
    expect(await screen.findByTestId("record-excluded-databases")).toHaveTextContent("Fora deste backup, por escolha: db/dados_publicos");
    expect(excludedNames([{ service: "db", names: ["a", "b"] }, { service: "my", names: ["c"] }])).toBe("db/a, db/b, my/c");
    expect(excludedNames(undefined)).toBe("");
  });

  it("a janela de restaurar avisa que o banco não está no backup e não será tocado", async () => {
    const com: BackupPoint = {
      fileName: "2026-10-14_03-00.7z",
      at: "2026-10-14T06:00:00Z",
      sizeBytes: 9000,
      local: true,
      remote: false,
      scope: "full",
      excludedDatabases: [{ service: "db", names: ["dados_publicos"] }],
    };
    const sem: BackupPoint = { fileName: "2026-10-13_03-00.7z", at: "2026-10-13T06:00:00Z", sizeBytes: 9000, local: true, remote: false, scope: "full" };
    render(
      <MemoryRouter>
        <RestoreDialog target={{ id: "project:p1", kind: "project", name: "Loja" }} onClose={() => {}} points={[com, sem]} />
      </MemoryRouter>,
    );
    expect(await screen.findByTestId("restore-excluded-databases")).toHaveTextContent(
      "Este backup não tem db/dados_publicos: ficaram de fora por escolha quando ele foi feito. A restauração não apaga nem mexe nesses bancos",
    );
    fireEvent.click(screen.getAllByRole("radio")[1]!);
    expect(screen.queryByTestId("restore-excluded-databases")).not.toBeInTheDocument();
  });
});
