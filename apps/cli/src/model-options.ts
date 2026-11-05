import { type Config, type ModelCapabilities, catalogView, listInView } from "@wraith-ai/core";

/**
 * What the `/model` search offers: the profiles, then what the catalog lists
 * for each configured provider.
 *
 * Two kinds of row stay out: a `deprecated` model, which is on its way to
 * refusing requests, and one the catalog says cannot call tools, which this
 * agent needs. Neither is blocked; a ref typed by hand still goes through.
 */

export interface ModelOptionRow {
  ref: string;
  profile?: boolean;
  name?: string | undefined;
  contextLimit?: number | undefined;
  inputPrice?: number | undefined;
  outputPrice?: number | undefined;
  efforts?: readonly string[] | undefined;
  releaseDate?: string | undefined;
}

export function modelOptions(config: Config, capabilities: ModelCapabilities): ModelOptionRow[] {
  const profiles: ModelOptionRow[] = Object.keys(config.models).map((name) => ({
    ref: name,
    profile: true,
  }));

  const listed = Object.entries(config.providers).flatMap(([provider, { type }]) =>
    listInView(capabilities, catalogView(provider, type))
      .filter(({ info }) => info.status !== "deprecated" && info.supportsToolCall !== false)
      .map(({ id, info }) => ({
        ref: `${provider}:${id}`,
        name: info.name,
        contextLimit: info.contextLimit,
        inputPrice: info.inputPricePerMillion,
        outputPrice: info.outputPricePerMillion,
        efforts: info.reasoningEfforts,
        releaseDate: info.releaseDate,
      })),
  );

  return [...profiles, ...listed];
}
