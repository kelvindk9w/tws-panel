/**
 * Aviso de deploy que falhou em projeto Dockerfile: com ou sem a troca sem queda o painel guarda a versão anterior e
 * a mantém (ou religa) quando a nova falha; o texto diz isso sem afirmar uma troca que pode não ter acontecido.
 */
import { describe, expect, it } from "vitest";
import { deployNotification, failedDeployOutcome } from "../src/services/notification-sources.js";

describe("aviso de deploy falho no Dockerfile", () => {
  it("a anterior segue no ar: o texto cobre a troca desfeita e a versão religada", () => {
    const text = failedDeployOutcome({ projectType: "dockerfile", hadPublished: true, previousRestored: true });
    expect(text).toBe("A versão anterior segue no ar (mantida pela troca sem queda ou religada) e o site continua com ela.");
    expect(text).not.toMatch(/fora do ar/);
  });

  it("sem versão anterior religada o aviso continua honesto sobre o site poder estar fora", () => {
    expect(failedDeployOutcome({ projectType: "dockerfile", hadPublished: true, previousRestored: false })).toMatch(/pode estar fora do ar/);
    expect(failedDeployOutcome({ projectType: "dockerfile", hadPublished: true })).toMatch(/pode estar fora do ar/);
  });

  it("primeiro deploy e deploy interrompido pelo painel não mudam por ser Dockerfile", () => {
    expect(failedDeployOutcome({ projectType: "dockerfile", hadPublished: false, previousRestored: true })).toMatch(/ainda não foi publicado/);
    expect(failedDeployOutcome({ projectType: "dockerfile", interrupted: "restored", previousRestored: true })).toMatch(/interrompido pela atualização do painel\. A versão anterior foi religada/);
  });

  it("os outros tipos mantêm os textos de antes", () => {
    expect(failedDeployOutcome({ projectType: "node-server", hadPublished: true, previousRestored: true })).toBe("A versão anterior foi religada e o site segue com ela.");
    expect(failedDeployOutcome({ projectType: "static", hadPublished: true, previousRestored: true })).toMatch(/troca sem queda foi desfeita/);
    expect(failedDeployOutcome({ projectType: "compose", hadPublished: true })).toMatch(/pode estar fora do ar/);
  });

  it("a notificação leva o texto do Dockerfile no corpo", () => {
    const n = deployNotification({ projectId: "p1", projectName: "Loja", status: "failed", projectType: "dockerfile", hadPublished: true, previousRestored: true });
    expect(n?.body?.[0]).toMatch(/A versão anterior segue no ar/);
    expect(n?.title).toBe("Deploy de Loja falhou");
  });
});
