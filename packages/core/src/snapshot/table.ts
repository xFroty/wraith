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

/**
 * The bundled table of each built-in type, loaded on demand: a registry made from
 * config loads only the tables of the providers it builds. Keyed by provider type,
 * like the factories; the specifiers stay literal so the bundler still finds them.
 */
export const bundledTableLoaders: Readonly<Record<string, () => Promise<ModelCapabilities>>> = {
  openrouter: () => import("./tables/openrouter.json").then((module) => bundledTable("openrouter", module.default)),
  "openai-codex": () => import("./tables/openai.json").then((module) => bundledTable("openai", module.default)),
};
