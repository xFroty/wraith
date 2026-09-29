import type { LanguageModelMiddleware, ModelMessage } from "ai";
import type { ReasoningEffort } from "../config/schema";

/**
 * Which effort each turn of a conversation ran at (§5.9.1).
 *
 * The loop stamps every assistant message with the level it was produced at,
 * under a key of its own in `providerOptions`. Vendors read only their own
 * namespace, so the stamp rides along in every request and changes nothing
 * there. A factory that can change effort mid-conversation without restarting
 * the prompt cache reads the stamps back and renders the changes in its own
 * dialect; every other factory never looks.
 *
 * A fixed format key rather than the application's name: renaming the product
 * must not make the effort history of old logs unreadable.
 */
export const TURN_OPTIONS_KEY = "turn";

/**
 * OpenRouter models documented as taking an effort change mid-conversation
 * without restarting the prompt cache (2026-09), in OpenRouter's ids. The
 * catalog does not say which do, so the list is kept by hand, as pi and
 * opencode keep theirs (§5.9.1). Here rather than beside the factory, so a
 * host can read it without importing the vendor's SDK.
 */
export const TURN_EFFORT_MODELS: ReadonlySet<string> = new Set([
  "anthropic/claude-fable-5.1",
  "anthropic/claude-opus-5",
  "openai/gpt-6-astra",
]);

type CallParams = Parameters<NonNullable<LanguageModelMiddleware["transformParams"]>>[0]["params"];
export type Prompt = CallParams["prompt"];
export type PromptMessage = Prompt[number];

/** An effort someone chose. `provider-default` is the absence of a choice. */
export type ExplicitEffort = Exclude<ReasoningEffort, "provider-default">;

const EXPLICIT: ReadonlySet<string> = new Set(["none", "minimal", "low", "medium", "high", "xhigh"]);

/** Levels the per-turn form carries. `none` is refused by Claude, so it goes by request. */
const PER_TURN: ReadonlySet<string> = new Set(["minimal", "low", "medium", "high", "xhigh"]);

export function explicitEffort(level: unknown): ExplicitEffort | undefined {
  return typeof level === "string" && EXPLICIT.has(level) ? (level as ExplicitEffort) : undefined;
}

const LEAST_FIRST: readonly ExplicitEffort[] = ["none", "minimal", "low", "medium", "high", "xhigh"];

/**
 * The least thinking a model takes, for a quick side question — the
 * classifier's first stage. `none` only where the model lists it (a catalog
 * toggle counts): GPT-6.1 Sol and GPT-6 Astra do not, and a hard-coded `none`
 * got every first stage refused, so every question fell to a person. Otherwise
 * the lowest level it lists; `low` when the catalog does not know the model;
 * nothing at all when it says the model does not reason.
 */
export function quickestEffort(
  info: { reasoningEfforts?: readonly string[]; reasoning?: boolean } | null | undefined,
): ExplicitEffort | undefined {
  if (info?.reasoning === false) return undefined;
  return LEAST_FIRST.find((level) => info?.reasoningEfforts?.includes(level) === true) ?? "low";
}

/** Only assistant messages carry a stamp: they are what a level produced. */
export function stampEffort(message: ModelMessage, effort: ExplicitEffort | undefined): ModelMessage {
  if (effort === undefined || message.role !== "assistant") return message;
  return {
    ...message,
    providerOptions: { ...message.providerOptions, [TURN_OPTIONS_KEY]: { effort } },
  };
}

export function effortOf(message: { providerOptions?: unknown }): ExplicitEffort | undefined {
  const options = message.providerOptions as Record<string, Record<string, unknown> | undefined> | undefined;
  return explicitEffort(options?.[TURN_OPTIONS_KEY]?.["effort"]);
}

export interface TurnEffortPlan {
  prompt: Prompt;
  /** The request-level effort, fixed for the session: its first explicit level. */
  base: ExplicitEffort | undefined;
}

/**
 * The effort changes of a conversation, placed before the user turns they
 * apply to — or `undefined` when the per-turn form cannot say it, and the
 * whole request has to go by request-level effort instead.
 *
 * A pure function of the history, which is what keeps the prefix identical on
 * every request and after a resume: a change is rendered from the stamps of
 * the turns before it, never from anything that moves. Two shapes fall back —
 * a return to the default after an explicit level (there is no per-turn value
 * meaning "the model's default") and `none` — and they fall back for the rest
 * of the session, because they stay in the history.
 */
export function planTurnEfforts(
  prompt: Prompt,
  current: ExplicitEffort | undefined,
  render: (level: ExplicitEffort) => PromptMessage,
): TurnEffortPlan | undefined {
  const starts: number[] = [];
  const levels: (ExplicitEffort | undefined)[] = [];
  const settled: boolean[] = [];

  prompt.forEach((message, index) => {
    if (message.role === "user") {
      starts.push(index);
      levels.push(undefined);
      settled.push(false);
      return;
    }
    const turn = starts.length - 1;
    if (message.role === "assistant" && turn >= 0 && settled[turn] !== true) {
      levels[turn] = effortOf(message);
      settled[turn] = true;
    }
  });

  // The turn being answered runs at the level asked for now. A turn in the
  // middle that never got an answer (a cancelled one) changes nothing.
  for (let turn = 0; turn < levels.length; turn += 1) {
    if (settled[turn] === true) continue;
    levels[turn] = turn === levels.length - 1 ? current : levels[turn - 1];
  }

  let first: number | undefined;
  for (let turn = 0; turn < levels.length; turn += 1) {
    const level = levels[turn];
    if (level === undefined) {
      if (first !== undefined) return undefined;
      continue;
    }
    if (!PER_TURN.has(level)) return undefined;
    first ??= turn;
  }

  if (first === undefined) return { prompt, base: undefined };

  const base = levels[first];
  const changes = new Map<number, ExplicitEffort>();
  for (let turn = first + 1; turn < levels.length; turn += 1) {
    const level = levels[turn];
    const start = starts[turn];
    if (level !== undefined && start !== undefined && level !== levels[turn - 1]) {
      changes.set(start, level);
    }
  }

  const rendered: PromptMessage[] = [];
  prompt.forEach((message, index) => {
    const change = changes.get(index);
    if (change !== undefined) rendered.push(render(change));
    rendered.push(message);
  });

  return { prompt: rendered, base };
}
