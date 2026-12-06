import { capabilitiesFromTable, type ModelCapabilities, type ModelInfo } from "../providers/capabilities";

/**
 * One bundled table as a catalog, for the constructor of the type that reads
 * it. Each constructor imports its own file, so a host that builds OpenRouter
 * models never loads the rows of another provider.
 *
 * Through `unknown`: the committed stub is `{}` and a generated table holds
 * hundreds of rows, and a cast that only compiles for one of them would break
 * the build that fills it in.
 */
export function bundledTable(table: string, rows: unknown): ModelCapabilities {
  return capabilitiesFromTable({ [table]: rows as Record<string, ModelInfo> });
}
