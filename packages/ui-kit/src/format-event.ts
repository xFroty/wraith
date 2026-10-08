import type {
  AgentEvent,
  ApprovalDecidedBy,
  ApprovalDecision,
  FileChange,
  FinishReason,
  SerializedError,
  ToolDescriber,
  Usage,
} from "@wraith-ai/core";
import { formatChange } from "./diff";
import { formatCost } from "./format-session";
import type { Theme } from "./theme";

/**
 * One event in, terminal output out. Pure, stateless, shared by the CLI and
 * the TUI so the two cannot drift.
 *
 * Two channels rather than one list of lines (§8.1): `text-delta` arrives in
 * fragments with no line boundaries, so a formatter that only returned lines
 * would push buffering onto every consumer — and two consumers buffering
 * separately is how the same stream ends up looking different in two places.
 */

export interface Rendered {
  /** Written as-is, with no trailing newline. */
  inline?: string;
  /** Complete lines, each written with a newline after it. */
  lines?: string[];
}

const EMPTY: Rendered = {};

export interface FormatOptions {
  /** Reasoning is off by default: it is long, and most runs do not want it. */
  reasoning?: boolean;
  /** Step boundaries and token counts. Off by default for the same reason. */
  verbose?: boolean;
  /**
   * A live prompt is already showing approvals, so rendering the events too
   * would say everything twice — the question the user just answered, and the
   * answer they just gave. A refusal decided by anything other than the person
   * at the keyboard is still shown: nobody saw that one happen.
   */
  approvalsPromptedElsewhere?: boolean;
  /**
   * How to put a tool call into words, from the host's registry (§8.1).
   *
   * Absent is not an error — the raw arguments are shown instead — but it is
   * also not a state worth reaching: every front end has the tools in hand, and
   * a call site that forgets this quietly falls back to JSON.
   */
  tools?: ToolDescriber;
  /**
   * What to do about an error, in the host's own commands. The core's message
   * says what is wrong and names none, since every host has different ones.
   */
  hint?: ErrorHint;
}

export type ErrorHint = (error: SerializedError) => string | undefined;

export function formatEvent(
  event: AgentEvent,
  theme: Theme,
  options: FormatOptions = {},
): Rendered {
  switch (event.type) {
    case "run-start":
      return options.verbose === true
        ? { lines: [theme.dim(`${event.provider}/${event.model}  session ${event.sessionId}`)] }
        : EMPTY;

    case "step-start":
      return options.verbose === true
        ? { lines: [theme.dim(`— step ${String(event.step + 1)}`)] }
        : EMPTY;

    case "text-delta":
      return { inline: theme.text(event.text) };

    case "reasoning-delta":
      return options.reasoning === true ? { inline: theme.reasoning(event.text) } : EMPTY;

    /**
     * Everything about a tool belongs to `createToolStream`, not here.
     *
     * Not a copy left behind for convenience: the loop announces a step's calls
     * before it runs any of them, so rendering these events one by one as they
     * arrive puts every answer after every question. Getting that right needs
     * memory of the calls still in flight, which a stateless formatter cannot
     * have. Leaving a second, order-blind road here would mean a host that
     * forgot to use the stream drew the old, wrong order and nothing said so.
     */
    case "tool-call":
    case "tool-start":
    case "tool-approval-request":
    case "tool-approval-resolved":
    case "tool-result":
    case "tool-error":
      return EMPTY;

    /**
     * Always shown, whatever the verbosity: half the conversation just went
     * away, and a reader who is not told assumes a bug.
     */
    case "compaction":
      return { lines: [formatCompaction(event.droppedMessages, event.tokensBefore, event.tokensAfter, theme)] };

    // The wait is the host's to show, and to take down again at the end.
    case "compaction-start":
      return EMPTY;

    // A cancelled run says so in its own error line; once is enough.
    case "compaction-failed":
      return event.error.code === "run/aborted"
        ? EMPTY
        : { lines: [theme.warning(`compaction failed, continuing without it: ${event.error.message}`)] };

    case "step-finish":
      return options.verbose === true ? { lines: [theme.dim(`  ${usageLine(event.usage)}`)] } : EMPTY;

    case "run-finish":
      return { lines: formatFinish(event.reason, event.usage, theme) };

    case "error":
      return { lines: [formatError(event.error, theme, options.hint)] };

    // An unknown event must never break a front end: adding one to the contract
    // is not a breaking change (§5.1).
    default:
      return EMPTY;
  }
}

/*
 * The lines below are drawn by the live stream and by a conversation replayed
 * from its log. Kept here, once, so a resumed session cannot end its turns or
 * mark its verdicts differently from the one that produced it (§8.1).
 */

export function formatCompaction(
  droppedMessages: number,
  tokensBefore: number,
  tokensAfter: number,
  theme: Theme,
): string {
  return theme.dim(
    `compacted ${String(droppedMessages)} messages, ${String(tokensBefore)} → ${String(tokensAfter)} tokens`,
  );
}

export function formatFinish(reason: FinishReason, usage: Usage, theme: Theme): string[] {
  return ["", theme.dim(`${reason}  ${usageLine(usage)}`)];
}

export function formatError(error: SerializedError, theme: Theme, hint?: ErrorHint): string {
  const advice = hint?.(error);
  return theme.danger(`${error.code}: ${error.message}${advice === undefined ? "" : ` ${advice}`}`);
}

export interface Verdict {
  decision: ApprovalDecision;
  decidedBy: ApprovalDecidedBy;
  reason?: string | undefined;
}

/** Who let a call through, as the line under it. */
export function formatVerdict(verdict: Verdict, theme: Theme): string {
  const mark =
    verdict.decision === "approved" ? theme.success("approved") : theme.danger("denied");
  const by = verdict.decidedBy === "user" ? "" : theme.dim(` by ${verdict.decidedBy}`);
  const why = verdict.reason === undefined ? "" : theme.dim(` — ${verdict.reason}`);
  return `  ${mark}${by}${why}`;
}

/** A write's diff, indented under its result line. */
export function formatChangeUnder(change: FileChange, theme: Theme): string[] {
  return formatChange(change, { theme }).map((line) => `    ${line}`);
}

/**
 * A call as one painted line: `name(arguments)`.
 *
 * The two halves are coloured differently, so the shape is spelled out here as
 * well as in `callLine()` in the core — a single pre-joined string cannot carry
 * two paints. Only the arguments are shortened: the name is never the part
 * worth losing, and a reader scanning a transcript scans names.
 */
export function formatCall(
  toolName: string,
  args: string | undefined,
  theme: Theme,
  limit = 72,
): string {
  return `${theme.label(toolName)}${theme.dim(`(${oneLine(args, limit)})`)}`;
}

/**
 * What came back, as the line under its call. Shared by the live stream and a
 * replayed session, so a resumed conversation cannot drift from the one that
 * produced it (§8.1).
 */
export function formatResult(
  toolName: string,
  output: unknown,
  theme: Theme,
  tools?: ToolDescriber,
  limit?: number,
): string {
  return theme.dim(`  ${tools?.result(toolName, output) ?? summarizeOutput(output, limit)}`);
}

/**
 * Tool output is data, not prose, and printing all of it drowns the run. What a
 * reader wants is confirmation that something came back and roughly how much.
 */
function summarizeOutput(output: unknown, limit?: number): string {
  if (output === null || output === undefined) return "(no output)";
  if (typeof output === "string") return oneLine(output, limit);
  if (Array.isArray(output)) return `${String(output.length)} items`;
  if (typeof output === "object") {
    const keys = Object.keys(output as object);
    return keys.length === 0 ? "{}" : oneLine(output, limit);
  }
  return String(output);
}

/** Tool input on one line, short enough to sit next to the tool's name. */
export function oneLine(input: unknown, limit = 72): string {
  if (input === undefined) return "";
  const text = typeof input === "string" ? input : JSON.stringify(input);
  if (text === undefined) return "";
  const flat = text.replace(/\s+/g, " ").trim();
  return flat.length <= limit ? flat : `${flat.slice(0, limit - 1)}…`;
}

/**
 * Tokens and money on one line — the only place either is rendered.
 *
 * `wraith sessions` used to carry a second version of this and it drifted in
 * the obvious way: the two agreed on input and output and disagreed about
 * everything added later. One function means a counter reaches every screen or
 * none of them (§5.16.1).
 */
export function usageLine(usage: Usage): string {
  const parts: string[] = [];
  if (usage.inputTokens !== undefined) parts.push(`${String(usage.inputTokens)} in`);
  if (usage.outputTokens !== undefined) parts.push(`${String(usage.outputTokens)} out`);
  // Zero is worth printing: prompt caching fails silently, and a zero here is
  // the only sign that a run which should have hit the cache did not (§5.12).
  if (usage.cacheReadTokens !== undefined) parts.push(`${String(usage.cacheReadTokens)} cached`);
  if (usage.cacheWriteTokens !== undefined) {
    parts.push(`${String(usage.cacheWriteTokens)} written`);
  }
  // Absent means unpriced, so nothing is printed at all — a `$0.00` here would
  // be indistinguishable from a model that really is free (§5.16.4).
  if (usage.costMicros !== undefined) {
    parts.push(formatCost(usage.costMicros, usage.costSource !== "provider"));
  }
  return parts.length === 0 ? "no usage reported" : parts.join(", ");
}
