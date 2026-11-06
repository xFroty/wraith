import { generateText } from "ai";
import { normaliseUsage, type Usage } from "../events/types";
import { withRequestFields } from "../providers/cache";
import { type Model, toModel } from "../providers/model";
import type { AgentLanguageModel, ModelCallSettings } from "../providers/types";
import { type ModelPrices, priceCall } from "./cost";
import type { ModelMessage } from "./messages";
import { renderTranscript } from "./compact";

/**
 * A name for a session, written by a model. It improves on the fallback, the
 * first line of the first user turn, which the log fold always derives.
 *
 * It runs after a turn rather than before one and never blocks. Every failure
 * returns `undefined`, so the session keeps the name it already had.
 *
 * The spend is returned to the caller, which records it through
 * `addUsageRecord`, the single door session costs come in by.
 */

export const TITLE_TEMPLATE = `You name coding-assistant sessions so a person scanning a list can tell them apart.

Read the exchange and reply with a title for it. Rules:
- At most 60 characters, and no trailing period.
- Name the task, not the conversation: "Add a --dry-run flag to the build script", never "User asks about the build script".
- Use the concrete nouns from the exchange — file names, flags, commands — over general words.
- If the exchange is too vague to name, reply with the single word: unknown
- Reply with the title alone. No quotes, no preamble, no explanation.`;

/** Longer than the model is asked for, so a slightly chatty answer is trimmed rather than lost. */
const HARD_LIMIT = 80;

export interface TitlerOptions {
  /** The titler's own model; it is usually a cheaper one than the run's. */
  model: Model | AgentLanguageModel;
  /** Its own cache key, such as `title:<sessionId>`, so it does not evict the run's prompt. */
  cacheKey?: string;
  /** Prices over the model's own. */
  pricing?: ModelPrices;
  settings?: ModelCallSettings;
  template?: string;
}

export interface TitleSuggestion {
  title: string;
  usage: Usage;
}

export interface Titler {
  suggest(
    messages: readonly ModelMessage[],
    options?: { signal?: AbortSignal },
  ): Promise<TitleSuggestion | undefined>;
}

export function createTitler(options: TitlerOptions): Titler {
  const template = options.template ?? TITLE_TEMPLATE;
  const model = toModel(options.model);
  const pricing = options.pricing ?? model.pricing;

  return {
    async suggest(messages, callOptions = {}) {
      if (messages.length === 0) return undefined;

      // Same boundary cast as the compactor: the SDK's option types are keyed
      // on the shape of the call, so one cast keeps the rest of the file plain.
      const request = {
        model: model.languageModel,
        system: template,
        prompt: `Here is the exchange to name:\n\n${renderTranscript(messages)}`,
        ...withRequestFields(options.settings ?? {}, model.requestFields(options.cacheKey)),
        // Budget covers reasoning too: a model that thinks first spends the
        // allowance, and `text` comes back blank.
        maxOutputTokens: 200,
        ...(callOptions.signal === undefined ? {} : { abortSignal: callOptions.signal }),
      } as Parameters<typeof generateText>[0];

      let generated;
      try {
        generated = await generateText(request);
      } catch {
        // A throw here would take down the turn the titler decorates.
        return undefined;
      }

      const title = cleanTitle(generated.text);
      if (title === undefined) return undefined;

      return {
        title,
        usage: priceCall(normaliseUsage(generated.usage), pricing, {
          providerUsage: (generated.usage as { raw?: unknown }).raw,
          metadata: generated.providerMetadata,
        }),
      };
    },
  };
}

/**
 * The first line of the model's answer, minus quotes, a label such as `Title:`
 * and trailing periods, or `undefined`. An empty answer or `unknown` gives
 * `undefined`: a bad title is worse than the derived one it would replace.
 */
export function cleanTitle(raw: string): string | undefined {
  const firstLine = raw.split("\n").find((line) => line.trim() !== "");
  if (firstLine === undefined) return undefined;

  const stripped = firstLine
    .trim()
    .replace(/^(?:title|session|name)\s*:\s*/i, "")
    .replace(/^["'`]+|["'`]+$/g, "")
    .replace(/[.\s]+$/, "")
    .trim();

  if (stripped === "") return undefined;
  // The model's own way of saying it could not tell, and a real session could
  // never be usefully called this.
  if (stripped.toLowerCase() === "unknown") return undefined;

  return stripped.length <= HARD_LIMIT ? stripped : `${stripped.slice(0, HARD_LIMIT - 1)}…`;
}
