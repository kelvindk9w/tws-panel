import { describe, expect, it } from "vitest";
import { allDatabasesExcluded, allowsDatabaseChoice, includedDatabaseNames, isValidDatabaseName, MAX_DATABASE_NAME_LENGTH } from "../src/backups";

const lista = [
  { name: "app", sizeBytes: 117_440_512 },
  { name: "dados_publicos", sizeBytes: 11_811_160_064 },
];

describe("escolha de bancos por servidor", () => {
  it("só PostgreSQL e MySQL/MariaDB têm escolha banco por banco", () => {
    expect(["postgres", "mysql", "mariadb"].every((e) => allowsDatabaseChoice(e as never))).toBe(true);
    expect(allowsDatabaseChoice("mongo")).toBe(false);
    expect(allowsDatabaseChoice("redis")).toBe(false);
  });

  it("os incluídos são os da lista menos os desmarcados (nomes que não existem mais não contam)", () => {
    expect(includedDatabaseNames(lista, ["dados_publicos", "apagado"])).toEqual(["app"]);
    expect(includedDatabaseNames(lista, undefined)).toEqual(["app", "dados_publicos"]);
    expect(includedDatabaseNames(lista, [])).toEqual(["app", "dados_publicos"]);
  });

  it("todos desmarcados só quando a lista é conhecida, tem banco e o motor permite escolher", () => {
    expect(allDatabasesExcluded({ engine: "postgres", databases: lista }, ["app", "dados_publicos"])).toBe(true);
    expect(allDatabasesExcluded({ engine: "postgres", databases: lista }, ["app"])).toBe(false);
    expect(allDatabasesExcluded({ engine: "mysql", databases: lista }, undefined)).toBe(false);
    // lista desconhecida (null/ausente) ou vazia: quem decide é a lista lida na hora do backup
    expect(allDatabasesExcluded({ engine: "postgres", databases: null }, ["app"])).toBe(false);
    expect(allDatabasesExcluded({ engine: "postgres" }, ["app"])).toBe(false);
    expect(allDatabasesExcluded({ engine: "postgres", databases: [] }, ["app"])).toBe(false);
    expect(allDatabasesExcluded({ engine: "mongo", databases: lista }, ["app", "dados_publicos"])).toBe(false);
  });

  it("nome válido: texto de 1 a 128 caracteres, sem caractere nulo", () => {
    expect(isValidDatabaseName("app")).toBe(true);
    expect(isValidDatabaseName("x".repeat(MAX_DATABASE_NAME_LENGTH))).toBe(true);
    expect(isValidDatabaseName("x".repeat(MAX_DATABASE_NAME_LENGTH + 1))).toBe(false);
    expect(isValidDatabaseName("")).toBe(false);
    expect(isValidDatabaseName("a\0b")).toBe(false);
    expect(isValidDatabaseName(42)).toBe(false);
    expect(isValidDatabaseName(null)).toBe(false);
  });
});
