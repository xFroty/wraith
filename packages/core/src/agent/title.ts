import { generateText } from "ai";
import { normaliseUsage, type Usage } from "../events/types";
import type { AgentLanguageModel, ModelCallSettings } from "../providers/types";
import { type ModelPrices, priceCall } from "./cost";
import type { ModelMessage } from "./messages";
import { renderTranscript } from "./compact";

/**
 * A name for a session, written by a model (§5.7).
 *
 * The fallback — the first line of the first user turn — is derived by the log
 * fold and always exists. This only ever improves on it, which decides
 * everything about the shape below: it runs after a turn rather than before
 * one, it never blocks, and every way it can fail returns `undefined` so the
 * session keeps the name it already had. A titler that could stop a session
 * from having a name would be a worse mechanism than no titler at all — the
 * same reason a silent classifier passes the question on instead of refusing
 * (§5.13).
 *
 * The spend goes back to the caller rather than being swallowed here, because
 * the caller is the only one who can put it through `addUsageRecord`, which is
 * the single door session costs come in by (§5.16.4, trap 3).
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
  model: AgentLanguageModel;
  /** The titler's own prices; it is usually a cheaper model than the run's (§5.16). */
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

  return {
    async suggest(messages, callOptions = {}) {
      if (messages.length === 0) return undefined;

      // Same boundary cast as the compactor: the SDK's option types are keyed
      // on the shape of the call, so one cast keeps the rest of the file plain.
      const request = {
        model: options.model,
        system: template,
        prompt: `Here is the exchange to name:\n\n${renderTranscript(messages)}`,
        ...options.settings,
        // Enough for sixty characters *and* for a model that thinks before it
        // answers. Budgeting for the answer alone is what made every case in
        // the M5.5 classifier evaluation come back empty — the reasoning ate
        // the whole allowance and `text` arrived blank.
        maxOutputTokens: 200,
        ...(callOptions.signal === undefined ? {} : { abortSignal: callOptions.signal }),
      } as Parameters<typeof generateText>[0];

      let generated;
      try {
        generated = await generateText(request);
      } catch {
        // A titler that throws would take down the turn it was meant to
        // decorate. There is nothing here worth failing a session over.
        return undefined;
      }

      const title = cleanTitle(generated.text);
      if (title === undefined) return undefined;

      return {
        title,
        usage: priceCall(normaliseUsage(generated.usage), options.pricing, {
          providerUsage: (generated.usage as { raw?: unknown }).raw,
          metadata: generated.providerMetadata,
        }),
      };
    },
  };
}

/**
 * What survives from the model's answer, or nothing.
 *
 * Models wrap titles in quotes, prefix them with "Title:", and occasionally
 * explain themselves for a paragraph. Taking the first line and stripping the
 * decoration recovers the usable answers; refusing the rest is deliberate,
 * because a bad title is worse than the derived one it would replace.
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
