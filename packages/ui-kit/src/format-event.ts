import type { AgentEvent, ToolDescriber, Usage } from "@wraith-ai/core";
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
}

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

    case "tool-call":
      return {
        lines: [
          formatCall(
            event.toolName,
            options.tools?.call(event.toolName, event.input) ?? oneLine(event.input),
            theme,
          ),
        ],
      };

    case "tool-approval-request":
      return options.approvalsPromptedElsewhere === true
        ? EMPTY
        : { lines: [theme.warning(`? ${event.summary}  (${event.danger})`)] };

    case "tool-approval-resolved": {
      if (options.approvalsPromptedElsewhere === true && event.decidedBy === "user") return EMPTY;
      const mark = event.decision === "approved" ? theme.success("approved") : theme.danger("denied");
      const by = event.decidedBy === "user" ? "" : theme.dim(` by ${event.decidedBy}`);
      const why = event.reason === undefined ? "" : theme.dim(` — ${event.reason}`);
      return { lines: [`  ${mark}${by}${why}`] };
    }

    case "tool-result":
      return {
        lines: [
          theme.dim(
            `  ${options.tools?.result(event.toolName, event.output) ?? summarizeOutput(event.output)}`,
          ),
        ],
      };

    case "tool-error":
      return { lines: [theme.danger(`  ${event.error.code}: ${event.error.message}`)] };

    /**
     * Always shown, whatever the verbosity: half the conversation just went
     * away, and a reader who is not told assumes a bug.
     */
    case "compaction":
      return {
        lines: [
          theme.dim(
            `compacted ${String(event.droppedMessages)} messages, ${String(event.tokensBefore)} → ${String(event.tokensAfter)} tokens`,
          ),
        ],
      };

    case "step-finish":
      return options.verbose === true ? { lines: [theme.dim(`  ${usageLine(event.usage)}`)] } : EMPTY;

    case "run-finish":
      return {
        lines: [
          "",
          theme.dim(`${event.reason}  ${usageLine(event.usage)}`),
        ],
      };

    case "error":
      return { lines: [theme.danger(`${event.error.code}: ${event.error.message}`)] };

    // An unknown event must never break a front end: adding one to the contract
    // is not a breaking change (§5.1).
    default:
      return EMPTY;
  }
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

/** Tool input on one line, short enough to sit next to the tool's name. */
export function oneLine(input: unknown, limit = 72): string {
  if (input === undefined) return "";
  const text = typeof input === "string" ? input : JSON.stringify(input);
  if (text === undefined) return "";
  const flat = text.replace(/\s+/g, " ").trim();
  return flat.length <= limit ? flat : `${flat.slice(0, limit - 1)}…`;
}

/**
 * Tool output is data, not prose, and printing all of it drowns the run. What
 * a reader wants is confirmation that something came back and roughly how much.
 */
function summarizeOutput(output: unknown): string {
  if (output === null || output === undefined) return "(no output)";
  if (typeof output === "string") return oneLine(output);
  if (Array.isArray(output)) return `${String(output.length)} items`;
  if (typeof output === "object") {
    const keys = Object.keys(output as object);
    return keys.length === 0 ? "{}" : oneLine(output);
  }
  return String(output);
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
