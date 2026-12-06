import { generateText } from "ai";
import { AgentError, isAgentError } from "../errors";
import { type Usage, normaliseUsage } from "../events/types";
import { withRequestFields } from "../providers/cache";
import { type Model, toModel } from "../providers/model";
import type { AgentLanguageModel, ModelCallSettings } from "../providers/types";
import { summaryMessage } from "../session/format";
import { priceCall } from "./cost";
import { attachmentOf, type ModelMessage } from "./messages";

/**
 * Compaction: history summarized by a model when the context window runs out.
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
  /**
   * A cap on the summary's length. Absent: as long as the summarising model
   * writes and its window still holds. A cap of ours cut long sessions'
   * summaries short, and a cut summary is refused, not kept.
   */
  summaryMaxTokens?: number | undefined;
  reserveOutputTokens: number;
}

export const defaultCompactionPolicy: CompactionPolicy = {
  keepLastTurns: 2,
  bufferTokens: 20_000,
  reserveOutputTokens: 4_096,
};

/** The least room a summary needs, to judge whether a summariser can take the transcript at all. */
const SUMMARY_ROOM = 4_096;

/** What a compaction spent before it failed, so a host can still bill it; undefined when it spent nothing. */
export function compactionSpend(error: unknown): Usage | undefined {
  if (!isAgentError(error) || error.code !== "compaction/truncated") return undefined;
  return error.details.usage as Usage | undefined;
}

/**
 * What compaction decided, not the resulting history.
 *
 * The loop rebuilds the messages from these numbers with the same rule the
 * session log replays on resume. A compactor that returned its own array could
 * return history a reload would not reproduce, and a session would then behave
 * differently across a restart.
 */
export interface CompactionResult {
  summary: string;
  /** How many trailing messages survive verbatim. */
  keptMessages: number;
  droppedMessages: number;
  tokensBefore: number;
  tokensAfter: number;
  /**
   * What the summarizing call itself cost. It is counted in the session total.
   */
  usage: Usage;
  /**
   * Why the run's model wrote the summary instead of the compactor's own:
   * the transcript did not fit the smaller window. Absent when it did.
   */
  fellBack?: string;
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
  /** The session's id, as the routing key: the run passes it, so must a host. */
  cacheKey?: string;
  /**
   * The run's model: the loop passes its own, so must a host. Its window says
   * when the conversation is full, which the summariser's cannot: a cheaper
   * summariser often has a smaller one. It also writes a summary the
   * summariser has no room for, since its window held the whole history.
   */
  model: Model;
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
  /**
   * The summarising model, which may be cheaper than the run's: its own prices
   * come with it, and its requests are keyed by the session the run passes.
   * Absent: the run's own model summarises. The window is never this model's:
   * the run passes its own with each history.
   */
  model?: Model | AgentLanguageModel | undefined;
  policy?: Partial<CompactionPolicy>;
  /** Overrides the built-in summarization template. */
  template?: string;
  settings?: ModelCallSettings;
}

/**
 * A briefing for whoever picks the work up, not a recap of a chat; the fixed
 * headings carry the state an agent needs to keep working.
 *
 * A constant, not a `.md` file: `node:fs` is banned in `agent/`.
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
 * How full the context is, for the compactor and for a status bar, from one
 * function: two copies of this sum would drift on the next policy change.
 *
 * The percentage is measured against the compaction threshold, not the bare
 * window: against the window, the bar would read roomy exactly when compaction
 * is about to run.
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
  // A window with no room past its reserve and buffer reads as empty, not
  // full, so the compactor leaves it alone.
  const fraction = threshold <= 0 ? 0 : Math.min(1, used / threshold);
  return { used, threshold, limit: contextLimit, fraction };
}

/**
 * What one image costs, roughly: Anthropic scales a large one to about 1,600
 * tokens. Its base64 counted as text would be a hundred times that, and would
 * start a compaction on the first screenshot.
 */
export const IMAGE_TOKEN_ESTIMATE = 1_600;

/** The rough rate every estimate here uses; the provider's own count corrects it. */
const CHARACTERS_PER_TOKEN = 4;

/** Cheap and rough; the provider's own count corrects it. */
export function estimateTokens(messages: readonly ModelMessage[]): number {
  let characters = 0;
  let images = 0;
  for (const message of messages) {
    if (typeof message.content === "string") {
      characters += message.content.length;
      continue;
    }
    for (const part of message.content as readonly unknown[]) {
      const counted = withoutImageData(part);
      images += counted.images;
      characters += JSON.stringify(counted.part).length;
    }
  }
  return Math.ceil(characters / CHARACTERS_PER_TOKEN) + images * IMAGE_TOKEN_ESTIMATE;
}

/** A part with its images taken out and counted, in a prompt or in a tool result. */
function withoutImageData(part: unknown): { part: unknown; images: number } {
  if (attachmentOf(part) !== undefined) return { part: "", images: 1 };
  const record = part as { type?: unknown; output?: { type?: unknown; value?: unknown } };
  if (record.type !== "tool-result" || record.output?.type !== "content" || !Array.isArray(record.output.value)) {
    return { part, images: 0 };
  }
  const items = record.output.value as readonly unknown[];
  const kept = items.filter((item) => attachmentOf(item) === undefined);
  return { part: { ...record, output: { ...record.output, value: kept } }, images: items.length - kept.length };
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
      const output = JSON.stringify(imagesNamed(record.output ?? ""));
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

/** A result's images named, not kept: a cut through base64 is noise the summariser pays for. */
function imagesNamed(output: unknown): unknown {
  const result = output as { type?: unknown; value?: unknown };
  if (result.type !== "content" || !Array.isArray(result.value)) return output;
  return {
    ...result,
    value: (result.value as readonly unknown[]).map((item) =>
      attachmentOf(item) === undefined ? item : "[attachment omitted]",
    ),
  };
}

function truncate(value: string, limit: number): string {
  return value.length <= limit ? value : `${value.slice(0, limit)}… (truncated)`;
}

/**
 * The transcript goes to the summarizer as plain text, not as a message array.
 * Some providers reject a tool result whose declaration is missing, and text
 * works everywhere and costs less.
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
 * with the tool results that answer it. An orphaned tool result is a 400 from
 * the provider.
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
  // re-summarizing its own summary and shrinks nothing.
  let size = estimateTokens(messages.slice(cut));
  while (cut < messages.length && size > tailBudget) {
    size -= estimateTokens(messages.slice(cut, cut + 1));
    cut += 1;
  }

  // Never begin the kept tail with a result whose call was dropped.
  while (cut < messages.length && messages[cut]?.role === "tool") cut += 1;
  return cut;
}

/** Share of the threshold the verbatim tail may take. */
const TAIL_SHARE = 0.25;

/** Who writes this summary, and why when it is not the compactor's own model. */
interface Summariser {
  model: Model;
  fellBack?: string;
}

/** The run's window. Unknown is said, never guessed: a guess compacts too late or too often. */
function windowOf(model: Model): number {
  if (model.contextLimit !== undefined) return model.contextLimit;
  throw new AgentError(
    "compaction/unknown-window",
    `The context window of ${model.ref ?? model.modelId} is unknown, so nothing is compacted; ` +
      "give it as .model(id, { contextLimit }).",
  );
}

export function createCompactor(options: CompactorOptions = {}): Compactor {
  const policy = { ...defaultCompactionPolicy, ...options.policy };
  const template = options.template ?? COMPACTION_TEMPLATE;
  const own = options.model === undefined ? undefined : toModel(options.model);

  const promptTokens = (prompt: string): number => Math.ceil((template.length + prompt.length) / CHARACTERS_PER_TOKEN);

  /**
   * The cap the summary call is sent with: the policy's, else the model's output
   * limit and the room its window has left after the prompt, whichever is less.
   * The room keeps `bufferTokens` back, since the prompt's size is an estimate.
   * Undefined when nothing is known: the provider's own limit applies.
   */
  const budgetFor = (model: Model, prompt: string): number | undefined => {
    if (policy.summaryMaxTokens !== undefined) return policy.summaryMaxTokens;
    const room =
      model.contextLimit === undefined ? undefined : model.contextLimit - promptTokens(prompt) - policy.bufferTokens;
    const limits = [model.info?.outputLimit, room].filter((limit): limit is number => limit !== undefined && limit > 0);
    return limits.length === 0 ? undefined : Math.min(...limits);
  };

  /**
   * The compactor's own model when the request fits its window, or when its
   * window is unknown and only the provider can say; the run's model when it
   * would not fit. A request that is sure to fail fails on every step after.
   */
  const summariserFor = (run: Model, prompt: string): Summariser => {
    if (own === undefined) return { model: run };
    if (own.contextLimit === undefined) return { model: own };

    const needed = promptTokens(prompt) + (policy.summaryMaxTokens ?? SUMMARY_ROOM);
    if (needed <= own.contextLimit) return { model: own };
    const name = own.ref ?? own.modelId;
    return {
      model: run,
      fellBack:
        `the transcript needs about ${String(needed)} tokens and ${name} holds ${String(own.contextLimit)}, ` +
        "so the run's model summarised it",
    };
  };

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

    const prompt = `${heading}Here is the transcript to compact:\n\n${renderTranscript(dropped)}`;
    const { model, fellBack } = summariserFor(input.model, prompt);
    const budget = budgetFor(model, prompt);

    // Same boundary cast as the loop: the SDK's option types are keyed on the
    // shape of the call, so one cast here keeps the rest of the file plain.
    const callOptions = {
      model: model.languageModel,
      system: template,
      prompt,
      ...withRequestFields(options.settings ?? {}, model.requestFields(input.cacheKey)),
      ...(budget === undefined ? {} : { maxOutputTokens: budget }),
      ...(input.signal === undefined ? {} : { abortSignal: input.signal }),
    } as Parameters<typeof generateText>[0];

    input.onStart?.();
    const generated = await generateText(callOptions);
    // Priced here, where the model that ran is known. The loop folds this
    // into the session total through the one door every spend goes through.
    const usage = priceCall(normaliseUsage(generated.usage), model.pricing, {
      providerUsage: (generated.usage as { raw?: unknown }).raw,
      metadata: generated.providerMetadata,
    });

    // A summary cut short would replace the history with its beginning: the end,
    // where the latest work is described, would be lost without a word.
    if (generated.finishReason === "length") {
      const name = model.ref ?? model.modelId;
      throw new AgentError(
        "compaction/truncated",
        `The summary from ${name} was cut off at its output limit` +
          `${budget === undefined ? "" : ` (${String(budget)} tokens)`}, so the history is left as it is.` +
          (policy.summaryMaxTokens === undefined ? "" : " Raise compaction.summaryMaxTokens, or remove it."),
        { details: { usage } },
      );
    }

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
      usage,
      ...(fellBack === undefined ? {} : { fellBack }),
    };
  };

  return {
    async maybeCompact(input: CompactionInput): Promise<CompactionResult | null> {
      // The provider's count measured a prefix of what we are about to send, so
      // it is a floor; the estimate covers everything added since.
      const tokensBefore = Math.max(estimateTokens(input.messages), input.lastInputTokens ?? 0);
      // The same sum a status bar draws. Taking it from `contextUsage` keeps
      // the two from disagreeing.
      const usage = contextUsage(policy, windowOf(input.model), tokensBefore);
      if (usage.fraction < 1) return null;

      const cut = findCut(input.messages, policy.keepLastTurns, usage.threshold * TAIL_SHARE);
      return cut === 0 ? null : summarize(input, cut, tokensBefore);
    },

    async compactNow(input: CompactionInput, note?: string): Promise<CompactionResult | null> {
      const tokensBefore = Math.max(estimateTokens(input.messages), input.lastInputTokens ?? 0);
      const usage = contextUsage(policy, windowOf(input.model), tokensBefore);

      // Asked for, so the threshold is not consulted; the tail is kept all the same.
      const cut = findCut(input.messages, policy.keepLastTurns, usage.threshold * TAIL_SHARE);
      return cut === 0 ? null : summarize(input, cut, tokensBefore, note);
    },
  };
}
