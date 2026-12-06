import type { ModelCapabilities, ModelInfo, ModelListing } from "./capabilities";

/**
 * How one provider type reads the capability catalog. The catalog itself only
 * knows models.dev tables; what a backend serves differently from its table is
 * the provider's knowledge, so it lives here and not in the catalog.
 */

export interface CatalogView {
  /** The models.dev table this provider reads. */
  table: string;
  /** Rows the backend really serves, when the table lists more. */
  only?: ReadonlySet<string>;
  /** This backend's own window for a model, where the table's is not it. */
  contextLimit?: (modelId: string) => number;
}

/**
 * The models the Codex backend on a ChatGPT subscription serves. The `openai`
 * table lists everything the API does, and the backend refuses most of it. The
 * catalog cannot tell the two apart, so this set is kept by hand.
 */
export const CODEX_MODELS: ReadonlySet<string> = new Set([
  "gpt-6.1-sol",
  "gpt-6-astra",
  "gpt-6-sol",
  "gpt-6-luna",
  "gpt-5.6-sol",
  "gpt-5.6-luna",
  "gpt-5.6-terra",
  "gpt-5.5",
  "gpt-5.4",
  "gpt-5.4-mini",
  "gpt-5.3-codex-spark",
]);

/**
 * The input window that backend gives on a ChatGPT login. The `openai` table
 * lists the API's, several times larger, so these are kept by hand too.
 */
const CODEX_WINDOW = 272_000;
const CODEX_WINDOWS: Readonly<Record<string, number>> = {
  "gpt-6.1-sol": 500_000,
  "gpt-5.3-codex-spark": 128_000,
};

const VIEWS_BY_TYPE: Readonly<Record<string, CatalogView>> = {
  openrouter: { table: "openrouter" },
  "openai-codex": {
    table: "openai",
    only: CODEX_MODELS,
    contextLimit: (modelId) => CODEX_WINDOWS[modelId] ?? CODEX_WINDOW,
  },
};

/**
 * Each built-in type with a table of its own, and that table: what a build
 * bundles and what the type's constructor reads by default. Derived from the
 * views, so a new type's table cannot be left out.
 */
export const BUNDLED_TABLES: Readonly<Record<string, string>> = Object.fromEntries(
  Object.entries(VIEWS_BY_TYPE).map(([type, view]) => [type, view.table]),
);

/**
 * The table follows the provider's **type**, not its name: `codex` is what a
 * config calls it and `openai` is what models.dev does. Any other type keeps
 * the name, which is what a gateway called `groq` or `deepinfra` needs.
 */
export function catalogView(providerName: string, type?: string): CatalogView {
  return (type === undefined ? undefined : VIEWS_BY_TYPE[type]) ?? { table: providerName };
}

/** The tables a config's providers read, sorted and without repeats. */
export function catalogTables(providers: Readonly<Record<string, { readonly type: string }>>): string[] {
  return [
    ...new Set(Object.entries(providers).map(([name, provider]) => catalogView(name, provider.type).table)),
  ].sort();
}

function seenThrough(view: CatalogView, modelId: string, info: ModelInfo): ModelInfo {
  return view.contextLimit === undefined ? info : { ...info, contextLimit: view.contextLimit(modelId) };
}

export function lookupInView(
  capabilities: ModelCapabilities,
  view: CatalogView,
  modelId: string,
): ModelInfo | null {
  const info = capabilities.lookup(view.table, modelId);
  return info === null ? null : seenThrough(view, modelId, info);
}

/** What a picker offers for this provider; every row resolves through `lookupInView`. */
export function listInView(capabilities: ModelCapabilities, view: CatalogView): readonly ModelListing[] {
  return capabilities
    .list(view.table)
    .filter(({ id }) => view.only === undefined || view.only.has(id))
    .map(({ id, info }) => ({ id, info: seenThrough(view, id, info) }));
}
