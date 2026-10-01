import { generateText } from "ai";
import { type Usage, normaliseUsage } from "../events/types";
import type { AgentLanguageModel, ModelCallSettings } from "../providers/types";
import { summaryMessage } from "../session/format";
import { type ModelPrices, priceCall } from "./cost";
import type { ModelMessage } from "./messages";

/**
 * Compaction: history summarized by a model when the context window runs out
 * (§5.11).
 *
 * A model writes the summary rather than a heuristic trimming the oldest
 * messages, because what matters after an hour of work is the goal, the
 * decisions and the constraints — exactly what mechanical truncation throws
 * away first.
 *
 * The threshold is checked before a request goes out, never after one fails:
 * a context-length error costs a full round trip and arrives when the run is
 * already too long to recover cheaply.
 */

export interface CompactionPolicy {
  /** Turns kept verbatim at the end. Fresh context is what a summary cannot rebuild. */
  keepLastTurns: number;
  /** Head-room for the system prompt and tool declarations, which we do not measure. */
  bufferTokens: number;
  summaryMaxTokens: number;
  reserveOutputTokens: number;
}

export const defaultCompactionPolicy: CompactionPolicy = {
  keepLastTurns: 2,
  bufferTokens: 20_000,
  summaryMaxTokens: 4_096,
  reserveOutputTokens: 4_096,
};

/**
 * What compaction decided — deliberately *not* the resulting history.
 *
 * The loop rebuilds the messages from these numbers using the same rule the
 * session log replays on resume. If a compactor handed back its own array,
 * a custom implementation could return something a reload would not reproduce,
 * and the same session would behave differently before and after a restart.
 */
export interface CompactionResult {
  summary: string;
  /** How many trailing messages survive verbatim. */
  keptMessages: number;
  droppedMessages: number;
  tokensBefore: number;
  tokensAfter: number;
  /** What the summarizing call itself cost. It is real money and it is counted. */
  usage: Usage;
}

/** The one way to turn a compaction decision into history, used everywhere. */
export function applyCompaction(
  messages: readonly ModelMessage[],
  result: Pick<CompactionResult, "summary" | "keptMessages">,
): ModelMessage[] {
  return [
    summaryMessage(result.summary),
    ...messages.slice(messages.length - result.keptMessages),
  ];
}

export interface CompactionInput {
  messages: readonly ModelMessage[];
  /** Input tokens the provider reported for the previous request, when it did. */
  lastInputTokens?: number;
  signal?: AbortSignal;
  /** Called just before the summarizing model is, so a front end can say it is waiting. */
  onStart?: () => void;
}

export interface Compactor {
  maybeCompact(input: CompactionInput): Promise<CompactionResult | null>;
  /**
   * Compacts because somebody asked, whatever the threshold says. Optional: a
   * compactor without it cannot do this, and a host has to say so, not pretend.
   */
  compactNow?(input: CompactionInput, note?: string): Promise<CompactionResult | null>;
}

export interface CompactorOptions {
  model: AgentLanguageModel;
  /**
   * Window size, usually from `ModelCapabilities`. Required on purpose.
   *
   * It used to be optional and an unknown limit made `maybeCompact` return null
   * forever — a compactor that was built, wired, and silently did nothing. That
   * is the worst shape a feature can have: it looks present and is absent, and
   * the first symptom is the provider refusing an over-long request. A host
   * with no window size must decide not to build a compactor at all, and say so
   * in its own code. Missing data still never blocks a run — it just stops
   * being invisible.
   */
  contextLimit: number;
  policy?: Partial<CompactionPolicy>;
  /** Overrides the built-in summarization template. */
  template?: string;
  settings?: ModelCallSettings;
  /**
   * Prices for *this* model, not the run's.
   *
   * Compaction may run on a cheaper model than the conversation (§5.11), and
   * pricing its tokens at the run's rate is invisible to every test that only
   * checks the cost is above zero (§5.16, decision 3).
   */
  pricing?: ModelPrices;
}

/**
 * A briefing for whoever picks the work up, not a recap of a chat.
 *
 * The headings are the point: "summarize this" produces prose about the
 * conversation, while a template produces the state an agent needs to keep
 * working.
 *
 * Stays a constant rather than moving to a `.md` file, which is how this was
 * once planned: `node:fs` is banned in `agent/`, and the mechanism that embeds
 * a file in the binary hands back a path that still has to be read (§8.2.1).
 * Prompts owned by an application live in that application.
 */
export const COMPACTION_TEMPLATE = `You are compacting the transcript of an AI agent's working session so the agent can keep going with a smaller context.

Write a briefing in Markdown under exactly these headings:

## Goal
What the user asked for, in their terms.

## Constraints
Rules, preferences and limits stated so far, including anything the user rejected.

## Progress
What has actually been done: files created or changed, commands run, results observed.

## Key decisions
Choices made and the reason for each.

## Next steps
What remains, in the order it should happen.

## Critical context
Facts the agent would get wrong from memory: exact names, paths, ids, versions, error text.

Rules:
- Preserve exact identifiers, paths and error messages; never paraphrase them.
- Record failures and dead ends — they stop the work being repeated.
- Omit pleasantries, reasoning that led nowhere, and anything already superseded.
- Write it for the agent that continues the work, not for a reader of the chat.`;

/**
 * How full the context is — for the compactor and for a status bar, from one
 * function (§5.16.6).
 *
 * The percentage is measured against the compaction threshold, not against the
 * bare window. A bar reading 60% at the moment compaction takes half the
 * history away is worse than no bar: it says there is room exactly when there
 * is none. Two implementations of this one sum would drift at the first change
 * to the policy, and the symptom would be a meter that lies precisely while
 * somebody is looking at it.
 */
export interface ContextUsage {
  /** Input tokens the last request reported, or an estimate before the first. */
  used: number;
  /** `contextLimit − reserveOutputTokens − bufferTokens`. */
  threshold: number;
  limit: number;
  /** `used / threshold`, capped at 1. Zero when the window leaves no room. */
  fraction: number;
}

export function contextUsage(
  policy: CompactionPolicy,
  contextLimit: number,
  lastInputTokens?: number,
): ContextUsage {
  const threshold = contextLimit - policy.reserveOutputTokens - policy.bufferTokens;
  const used = lastInputTokens ?? 0;
  // A window smaller than its own reserve cannot be compacted into shape, and
  // there is nothing honest to draw for it either — so it reads as empty rather
  // than as full, and the compactor below leaves it alone.
  const fraction = threshold <= 0 ? 0 : Math.min(1, used / threshold);
  return { used, threshold, limit: contextLimit, fraction };
}

/** Cheap and deliberately rough; the provider's own count corrects it (§5.11). */
export function estimateTokens(messages: readonly ModelMessage[]): number {
  let characters = 0;
  for (const message of messages) {
    characters += typeof message.content === "string"
      ? message.content.length
      : JSON.stringify(message.content).length;
  }
  return Math.ceil(characters / 4);
}

const TOOL_OUTPUT_LIMIT = 2_000;

function renderPart(part: unknown): string {
  if (typeof part === "string") return part;
  const record = part as Record<string, unknown>;
  switch (record.type) {
    case "text":
      return String(record.text ?? "");
    case "reasoning":
      return "";
    case "tool-call":
      return `[calls ${String(record.toolName)} with ${JSON.stringify(record.input)}]`;
    case "tool-result": {
      const output = JSON.stringify(record.output ?? "");
      return `[result of ${String(record.toolName)}: ${truncate(output, TOOL_OUTPUT_LIMIT)}]`;
    }
    case "image":
    case "file":
      // Attachments are dropped rather than described: re-sending megabytes of
      // base64 to *save* context would defeat the exercise.
      return "[attachment omitted]";
    default:
      return "";
  }
}

function truncate(value: string, limit: number): string {
  return value.length <= limit ? value : `${value.slice(0, limit)}… (truncated)`;
}

/**
 * The transcript goes to the summarizer as plain text, not as a message array.
 *
 * Replaying tool calls and results as real messages would require declaring the
 * tools again, and some providers reject a tool result whose declaration is
 * missing. Text works everywhere and costs less.
 */
export function renderTranscript(messages: readonly ModelMessage[]): string {
  const lines: string[] = [];
  for (const message of messages) {
    const body = Array.isArray(message.content)
      ? message.content.map(renderPart).filter((part) => part !== "").join("\n")
      : String(message.content);
    if (body.trim() === "") continue;
    lines.push(`### ${message.role}\n${body}`);
  }
  return lines.join("\n\n");
}

/**
 * Where to cut so the tail stays intact.
 *
 * Turns start at user messages, so cutting there keeps every assistant message
 * with the tool results that answer it. An orphaned tool result is not a worse
 * summary — it is a 400 from the provider.
 */
export function findCut(
  messages: readonly ModelMessage[],
  keepLastTurns: number,
  tailBudget = Number.POSITIVE_INFINITY,
): number {
  const starts: number[] = [];
  for (let index = 0; index < messages.length; index += 1) {
    if (messages[index]?.role === "user") starts.push(index);
  }

  let cut = starts.length <= keepLastTurns ? 0 : (starts[starts.length - keepLastTurns] ?? 0);

  // Turns that alone outgrow the budget are cut inside, or compaction keeps
  // re-summarizing its own summary and shrinks nothing (§5.11).
  let size = estimateTokens(messages.slice(cut));
  while (cut < messages.length && size > tailBudget) {
    size -= estimateTokens(messages.slice(cut, cut + 1));
    cut += 1;
  }

  // Never begin the kept tail with a result whose call was dropped.
  while (cut < messages.length && messages[cut]?.role === "tool") cut += 1;
  return cut;
}

/** Share of the threshold the verbatim tail may take — opencode's figure. */
const TAIL_SHARE = 0.25;

export function createCompactor(options: CompactorOptions): Compactor {
  const policy = { ...defaultCompactionPolicy, ...options.policy };
  const template = options.template ?? COMPACTION_TEMPLATE;

  /** Everything after the decision to compact, shared so both roads bill alike. */
  const summarize = async (
    input: CompactionInput,
    cut: number,
    tokensBefore: number,
    note?: string,
  ): Promise<CompactionResult | null> => {
    const dropped = input.messages.slice(0, cut);
    const kept = input.messages.slice(cut);

    // Ahead of the transcript, where nothing a tool printed can pass for it.
    const guidance = note?.trim() ?? "";
    const heading = guidance === "" ? "" : `The user asked this of the summary: ${guidance}\n\n`;

    // Same boundary cast as the loop: the SDK's option types are keyed on the
    // shape of the call, so one cast here keeps the rest of the file plain.
    const callOptions = {
      model: options.model,
      system: template,
      prompt: `${heading}Here is the transcript to compact:\n\n${renderTranscript(dropped)}`,
      ...options.settings,
      maxOutputTokens: policy.summaryMaxTokens,
      ...(input.signal === undefined ? {} : { abortSignal: input.signal }),
    } as Parameters<typeof generateText>[0];

    input.onStart?.();
    const generated = await generateText(callOptions);

    const summary = generated.text.trim();
    if (summary === "") return null;

    const compacted = applyCompaction(input.messages, {
      summary,
      keptMessages: kept.length,
    });
    return {
      summary,
      keptMessages: kept.length,
      droppedMessages: dropped.length,
      tokensBefore,
      tokensAfter: estimateTokens(compacted),
      // Priced here, where the model that ran is known. The loop folds this
      // into the session total through the one door every spend goes through
      // (§5.16.4, trap 3).
      usage: priceCall(normaliseUsage(generated.usage), options.pricing, {
        providerUsage: (generated.usage as { raw?: unknown }).raw,
        metadata: generated.providerMetadata,
      }),
    };
  };

  return {
    async maybeCompact(input: CompactionInput): Promise<CompactionResult | null> {
      // The provider's count measured a prefix of what we are about to send, so
      // it is a floor; the estimate covers everything added since.
      const tokensBefore = Math.max(estimateTokens(input.messages), input.lastInputTokens ?? 0);
      // The same sum a status bar draws, asked as a question instead of
      // recomputed here — that is what keeps the two from disagreeing (§5.16.6).
      const usage = contextUsage(policy, options.contextLimit, tokensBefore);
      if (usage.fraction < 1) return null;

      const cut = findCut(input.messages, policy.keepLastTurns, usage.threshold * TAIL_SHARE);
      return cut === 0 ? null : summarize(input, cut, tokensBefore);
    },

    async compactNow(input: CompactionInput, note?: string): Promise<CompactionResult | null> {
      const tokensBefore = Math.max(estimateTokens(input.messages), input.lastInputTokens ?? 0);
      const usage = contextUsage(policy, options.contextLimit, tokensBefore);

      // Asked for, so the threshold is not consulted; the tail is kept all the same.
      const cut = findCut(input.messages, policy.keepLastTurns, usage.threshold * TAIL_SHARE);
      return cut === 0 ? null : summarize(input, cut, tokensBefore, note);
    },
  };
}
