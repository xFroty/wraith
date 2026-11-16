import type { LanguageModelMiddleware, ModelMessage } from "ai";
import type { ReasoningEffort } from "../config/schema";

/**
 * Which effort each turn of a conversation ran at. The loop stamps each
 * assistant message under `providerOptions[TURN_OPTIONS_KEY]`; vendors read
 * only their own namespace, so the stamp changes nothing for them. A factory
 * that can change effort mid-conversation without restarting the prompt cache
 * reads the stamps and renders the changes in its own dialect; the rest never
 * look. The key is a fixed format name, so renaming the product does not make
 * old logs unreadable.
 */
export const TURN_OPTIONS_KEY = "turn";

/**
 * Models documented as taking an effort change mid-conversation without
 * restarting the prompt cache (OpenRouter, 2026-11), in OpenRouter's ids; Codex
 * looks its models up as `openai/<id>`. No catalog says which do, so this list
 * is kept by hand. It is here so a host can read it without a vendor's SDK.
 */
export const TURN_EFFORT_MODELS: ReadonlySet<string> = new Set([
  "anthropic/claude-fable-5.1",
  "anthropic/claude-fable-5.2",
  "anthropic/claude-opus-5",
  "openai/gpt-6-astra",
  "openai/gpt-6-luna",
  "openai/gpt-6-sol",
  "openai/gpt-6.1-sol",
  "openai/gpt-6.1-terra",
]);

type CallParams = Parameters<NonNullable<LanguageModelMiddleware["transformParams"]>>[0]["params"];
export type Prompt = CallParams["prompt"];
export type PromptMessage = Prompt[number];

/** An effort someone chose. `provider-default` is the absence of a choice. */
export type ExplicitEffort = Exclude<ReasoningEffort, "provider-default">;

const EXPLICIT: ReadonlySet<string> = new Set(["none", "minimal", "low", "medium", "high", "xhigh", "max"]);

/** Levels the per-turn form carries. `none` is refused by Claude, so it goes by request. */
const PER_TURN: ReadonlySet<string> = new Set(["minimal", "low", "medium", "high", "xhigh", "max"]);

export function explicitEffort(level: unknown): ExplicitEffort | undefined {
  return typeof level === "string" && EXPLICIT.has(level) ? (level as ExplicitEffort) : undefined;
}

const LEAST_FIRST: readonly ExplicitEffort[] = ["none", "minimal", "low", "medium", "high", "xhigh", "max"];

/**
 * The least thinking a model takes for a quick side question, such as the
 * classifier's first stage. `none` only where the model lists it (a catalog
 * toggle counts); a hard-coded `none` gets every first stage refused.
 * Otherwise the lowest level it lists; `low` when the catalog does not know
 * the model; nothing when it says the model does not reason.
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
 * apply to. Returns `undefined` when the per-turn form cannot express them,
 * and the whole request then goes by request-level effort.
 *
 * A pure function of the history, so the prefix is identical on every request
 * and after a resume: a change is rendered from the stamps of the turns before
 * it. Two shapes fall back: a return to the default after an explicit level
 * (no per-turn value means "the model's default"), and `none`. A fallback
 * lasts for the rest of the session, since it stays in the history.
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
