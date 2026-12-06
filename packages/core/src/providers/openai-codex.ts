// A subpath of its own: importing it loads the vendor's SDK, the core's index never does.
import { bundledTable } from "../snapshot/table";
import rows from "../snapshot/tables/openai.json";
import {
  CODEX_PROVIDER_NAME,
  openaiCodex as fromFactory,
  type CodexProvider,
  type OpenAICodexOptions,
} from "./factories/openai-codex";

export { CODEX_PROVIDER_NAME, type CodexProvider, type OpenAICodexOptions };

/**
 * Codex on a ChatGPT subscription, from code. One person, their own account:
 * never back a server for many users with one subscription.
 *
 * Models.dev lists Codex models under `openai`, so that bundled table is the
 * default catalog; the backend's own windows are applied on top of it.
 */
export function openaiCodex(options: OpenAICodexOptions): CodexProvider {
  return fromFactory({ ...options, capabilities: options.capabilities ?? bundledTable("openai", rows) });
}
