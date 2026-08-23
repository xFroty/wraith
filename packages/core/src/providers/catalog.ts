/**
 * Model discovery.
 *
 * Which models exist is the provider's business, so the core never carries a
 * list — it asks. Both OpenRouter and every OpenAI-compatible endpoint expose
 * `GET /models`; the shapes differ only in how much detail they add.
 *
 * Parsing is a pure function so the interesting half is testable without a
 * network call.
 */

export interface CatalogModel {
  id: string;
  name?: string;
  contextLength?: number;
  /** USD per million input tokens, when the provider reports pricing. */
  inputPricePerMillion?: number;
  outputPricePerMillion?: number;
}

function asRecord(value: unknown): Record<string, unknown> | null {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

function asFiniteNumber(value: unknown): number | undefined {
  const parsed = typeof value === "string" ? Number(value) : value;
  return typeof parsed === "number" && Number.isFinite(parsed) ? parsed : undefined;
}

function perMillion(value: unknown): number | undefined {
  const parsed = asFiniteNumber(value);
  return parsed === undefined ? undefined : parsed * 1_000_000;
}

/** Accepts both the OpenRouter payload and a bare OpenAI-compatible one. */
export function parseModelCatalog(payload: unknown): CatalogModel[] {
  const root = asRecord(payload);
  const list = Array.isArray(payload) ? payload : Array.isArray(root?.data) ? root.data : [];

  const models: CatalogModel[] = [];
  for (const raw of list) {
    const entry = asRecord(raw);
    const id = entry?.id;
    if (typeof id !== "string" || id === "") continue;

    const pricing = asRecord(entry?.pricing);
    const model: CatalogModel = { id };

    if (typeof entry?.name === "string") model.name = entry.name;

    const context = asFiniteNumber(entry?.context_length ?? asRecord(entry?.top_provider)?.context_length);
    if (context !== undefined) model.contextLength = context;

    const input = perMillion(pricing?.prompt ?? pricing?.input);
    if (input !== undefined) model.inputPricePerMillion = input;

    const output = perMillion(pricing?.completion ?? pricing?.output);
    if (output !== undefined) model.outputPricePerMillion = output;

    models.push(model);
  }

  return models.sort((left, right) => left.id.localeCompare(right.id));
}
