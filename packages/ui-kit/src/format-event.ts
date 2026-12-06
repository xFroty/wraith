import {
  formatDuration,
  instructionFilesOf,
  onDemandNames,
  type AgentEvent,
  type ApprovalDecidedBy,
  type ApprovalDecision,
  type FileChange,
  type FinishReason,
  type SerializedError,
  type ToolDescriber,
  type Usage,
} from "@wraith-ai/core";
import { formatChange } from "./diff";
import { formatCost, formatInstructions, formatMessage, formatOnDemand, formatTask } from "./format-session";
import type { Theme } from "./theme";

/**
 * One event in, terminal output out. Pure and stateless, shared by the CLI and
 * the TUI so the two cannot drift. `text-delta` arrives in fragments with no
 * line boundaries, so the result has an `inline` channel as well as `lines`.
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
   * Set when a live prompt already shows the approvals, so the events are not
   * rendered again. A refusal decided by anything other than the user is still
   * shown, since nobody saw it happen.
   */
  approvalsPromptedElsewhere?: boolean;
  /**
   * How to put a tool call into words, from the host's registry. Absent is not
   * an error: the raw arguments are shown instead. Every front end should pass
   * it, since a call site that leaves it out shows JSON without saying so.
   */
  tools?: ToolDescriber;
  /**
   * What to do about an error, in the host's own commands. The core's message
   * says what is wrong and names none, since every host has different ones.
   */
  hint?: ErrorHint;
  /** The mark a call's first line under it hangs from. Absent: `⎿`. */
  branch?: string;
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
     * Every tool event is rendered by `createToolStream`, not here. The loop
     * announces a step's calls before running any of them, so rendering each
     * event as it arrives would put every answer after every question, and a
     * host that skipped the stream would not notice.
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
      return {
        lines: [
          formatCompaction(event.droppedMessages, event.tokensBefore, event.tokensAfter, theme),
          // A bill from the run's model where the user chose a cheaper one: said, not slipped in.
          ...(event.fellBack === undefined ? [] : [theme.warning(`  ${event.fellBack}`)]),
        ],
      };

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
      return { lines: formatFinish(event.reason, event.usage, theme, event.durationMs) };

    case "error":
      return { lines: [formatError(event.error, theme, options.hint)] };

    // Drawn as what it becomes: a line typed mid-run reads like a prompt, and
    // a task's ending is one line.
    case "delivery": {
      if (event.record.type === "message") {
        const names = onDemandNames(event.record.message);
        if (names !== undefined) return { lines: [formatOnDemand(names, theme)] };
        const files = instructionFilesOf(event.record.message);
        if (files !== undefined) return { lines: [formatInstructions(files, theme)] };
        return { lines: formatMessage(event.record.message, { theme }) };
      }
      const line = formatTask(event.record, theme);
      return line === undefined ? EMPTY : { lines: [line] };
    }

    // An unknown event must never break a front end: adding one to the contract
    // is not a breaking change.
    default:
      return EMPTY;
  }
}

/*
 * The lines below are drawn by the live stream and by a conversation replayed
 * from its log. Kept here, once, so a resumed session cannot end its turns or
 * mark its verdicts differently from the one that produced it.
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

/** A run from a journal older than the field has no length, and says none rather than zero. */
export function formatFinish(
  reason: FinishReason,
  usage: Usage,
  theme: Theme,
  durationMs?: number,
): string[] {
  const took = durationMs === undefined ? "" : `  ${formatDuration(durationMs)}`;
  return ["", theme.dim(`${reason}${took}  ${usageLine(usage)}`)];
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

/** One column wide, like every glyph a frame counts. */
export const CALL_BRANCH = "⎿";

/**
 * A line under its call: the first hangs from the call by `branch`, the rest
 * line up behind it. Lines here open with two spaces, maybe inside a colour.
 */
export function underCall(line: string, first: boolean, branch: string = CALL_BRANCH): string {
  const lead = /^((?:\u001b\[[0-9;]*m)*) {2}/.exec(line);
  const mark = first ? `  ${branch} ` : "    ";
  return lead === null ? `${mark}${line}` : `${lead[1] ?? ""}${mark}${line.slice(lead[0].length)}`;
}

/** A write's diff, indented under its result line. */
export function formatChangeUnder(change: FileChange, theme: Theme): string[] {
  return formatChange(change, { theme }).map((line) => `    ${line}`);
}

/**
 * A call as one painted line: `name(arguments)`. A pre-joined string cannot
 * carry two colours, so the shape is repeated here and in `callLine()` in the
 * core. Only the arguments are shortened, never the name.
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
 * produced it.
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
 * Tokens and money on one line: the only place either is rendered. One
 * function means a counter reaches every screen or none of them.
 */
export function usageLine(usage: Usage): string {
  const parts: string[] = [];
  if (usage.inputTokens !== undefined) parts.push(`${String(usage.inputTokens)} in`);
  if (usage.outputTokens !== undefined) parts.push(`${String(usage.outputTokens)} out`);
  // Zero is worth printing: prompt caching fails silently, and a zero here is
  // the only sign that a run which should have hit the cache did not.
  if (usage.cacheReadTokens !== undefined) parts.push(`${String(usage.cacheReadTokens)} cached`);
  if (usage.cacheWriteTokens !== undefined) {
    parts.push(`${String(usage.cacheWriteTokens)} written`);
  }
  // Absent means unpriced, so nothing is printed at all — a `$0.00` here would
  // be indistinguishable from a model that really is free.
  if (usage.costMicros !== undefined) {
    parts.push(formatCost(usage.costMicros, usage.costSource !== "provider"));
  }
  return parts.length === 0 ? "no usage reported" : parts.join(", ");
}
