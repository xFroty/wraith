import type { Config, ModelCapabilities } from "@wraith-ai/core";

/**
 * What the `/model` search offers (§5.9.1): the profiles, then what the catalog
 * lists for each configured provider.
 *
 * Two kinds of row stay out. A `deprecated` model is on its way to refusing
 * requests, and one the catalog says cannot call tools cannot do the work
 * this agent exists for. Neither is blocked — a ref typed by hand still goes
 * through — they are just not offered.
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

  const listed = Object.keys(config.providers).flatMap((provider) =>
    capabilities
      .list(provider)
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
