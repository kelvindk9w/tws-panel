/**
 * Saída do script de listagem de bancos (databaseListScript): uma linha por banco, "<nome em hexadecimal> <tamanho>".
 * Os dublês do Docker respondem com isto quando o script tem a marca DATABASE_LIST_MARK.
 */
export function databaseListOutput(names: ReadonlyArray<string | { name: string; size?: number | null }>): string {
  return names
    .map((n) => (typeof n === "string" ? { name: n, size: null } : { name: n.name, size: n.size ?? null }))
    .map((n) => `${Buffer.from(n.name, "utf8").toString("hex")} ${n.size ?? ""}`.trimEnd() + "\n")
    .join("");
}
