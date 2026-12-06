// A subpath of its own: importing it loads the vendor's SDK, the core's index never does.
import { bundledTable } from "../snapshot/table";
import rows from "../snapshot/tables/openrouter.json";
import { openrouter as fromFactory, type OpenRouterOptions } from "./factories/openrouter";
import type { Provider } from "./model";

export type { OpenRouterOptions };

/**
 * OpenRouter from code: `openrouter({ apiKey }).model("anthropic/claude-sonnet-5.5")`.
 *
 * Windows and prices come from the `openrouter` table bundled at build time,
 * unless `capabilities` names another catalog. Here and not in the factory:
 * the config's registry loads the factory too, and brings its own catalog.
 */
export function openrouter(options: OpenRouterOptions): Provider {
  return fromFactory({ ...options, capabilities: options.capabilities ?? bundledTable("openrouter", rows) });
}
