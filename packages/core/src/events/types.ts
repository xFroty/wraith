import type { SerializedError } from "../errors";
import type { ApprovalDecidedBy, ApprovalDecision } from "../permissions/types";
import type { FileChange } from "../tools/change";
import type { DangerLevel } from "../tools/define";

/**
 * The contract between the core and every front end.
 *
 * Rules that keep it usable from a terminal, a browser and a log file alike:
 *   - every event is plain JSON, so JSON.stringify is a ready SSE payload
 *     and a ready NDJSON line; no classes, no Error, no Date
 *   - a renderer must ignore event types it does not know, so adding one is
 *     never a breaking change
 *   - `parentRunId` is here from the start even though sub-agents arrive
 *     later: adding it to a shipped UI would be the breaking change
 */

/** Where a cost figure came from. A mixture is only as good as its worst half. */
export type CostSource = "provider" | "estimate";

export interface Usage {
  /**
   * The whole prompt, cache reads included — that is the SDK's contract, and
   * our own M4.5 measurement agrees (6071 = 5852 read + 216 written + 3).
   *
   * Which makes it the right number for a context meter and the wrong one for a
   * bill: multiplying it by the input rate charges cache reads at ten times
   * their price. The bill uses `noCacheTokens` (§5.16.1).
   */
  inputTokens?: number;
  /** The part of the input billed at the full rate. */
  noCacheTokens?: number;
  outputTokens?: number;
  totalTokens?: number;
  /** Read from the prompt cache — billed at 0.1x the input rate. */
  cacheReadTokens?: number;
  /** Written to the prompt cache — billed at 1.25x (5m) or 2x (1h). */
  cacheWriteTokens?: number;
  /** Micro-dollars, integer. Absent means unknown, never free (§5.16.4). */
  costMicros?: number;
  costSource?: CostSource;
}

/** A list as well as a type, so a stored reason can be checked against it (§5.7). */
export const FINISH_REASONS = [
  "stop",
  "tool-calls",
  "length",
  "content-filter",
  "max-steps",
  "aborted",
  "error",
  "other",
] as const;

export type FinishReason = (typeof FINISH_REASONS)[number];

interface EventBase {
  runId: string;
  /** Set for sub-agent runs; null at the top level. */
  parentRunId: string | null;
  ts: number;
}

export type AgentEvent = EventBase &
  (
    /**
     * `contextLimit` is optional because it is knowledge, not state: a host
     * without a capability catalog has none, and a front end that gets none
     * draws no meter rather than one against an invented window (§5.16.6).
     */
    | {
        type: "run-start";
        sessionId: string;
        model: string;
        provider: string;
        contextLimit?: number;
      }
    | { type: "step-start"; step: number }
    /** A summary is being written; ends with `compaction` or `compaction-failed`, never neither. */
    | { type: "compaction-start" }
    /**
     * History was summarized mid-run. Without this a front end sees half the
     * conversation vanish and cannot tell it apart from a failure.
     */
    | {
        type: "compaction";
        summary: string;
        droppedMessages: number;
        tokensBefore: number;
        tokensAfter: number;
      }
    /** The summary did not happen; the run goes on without it, or ends if cancelled. */
    | { type: "compaction-failed"; error: SerializedError }
    | { type: "text-delta"; text: string }
    | { type: "reasoning-delta"; text: string }
    | { type: "tool-call"; toolCallId: string; toolName: string; input: unknown }
    /** Running now, not just asked for — what tells a call in a group from one still queued (§5.4.2). */
    | { type: "tool-start"; toolCallId: string; toolName: string }
    | {
        type: "tool-approval-request";
        approvalId: string;
        toolCallId: string;
        toolName: string;
        input: unknown;
        danger: DangerLevel;
        summary: string;
        /** What the call would change on disk, for the screen alone (§8.1). */
        change?: FileChange;
      }
    /**
     * `decidedBy` and `reason` are here from the start, before the classifier
     * that makes them interesting (M5.5): a log that records "denied" without
     * recording who decided leaves the most useful question unanswerable.
     */
    | {
        type: "tool-approval-resolved";
        approvalId: string;
        decision: ApprovalDecision;
        decidedBy: ApprovalDecidedBy;
        reason?: string;
        /**
         * What deciding cost, when deciding cost anything. A classifier runs
         * outside the loop, so this is the only route by which its tokens reach
         * the log — and "it costs money, so it is off by default" is only an
         * honest claim if the bill is visible afterwards.
         */
        usage?: Usage;
      }
    /** `change` is what a write did, for the screen alone — never in what the model gets (§8.1). */
    | {
        type: "tool-result";
        toolCallId: string;
        toolName: string;
        output: unknown;
        change?: FileChange;
      }
    | { type: "tool-error"; toolCallId: string; toolName: string; error: SerializedError }
    /** `usage` is the run's running total; `stepUsage` is this request alone. */
    | { type: "step-finish"; step: number; usage: Usage; stepUsage: Usage }
    | { type: "run-finish"; reason: FinishReason; usage: Usage; text: string }
    | { type: "error"; error: SerializedError }
  );

export type AgentEventType = AgentEvent["type"];

/** Omit over a union collapses it to the shared keys, so distribute first. */
type DistributiveOmit<T, K extends keyof never> = T extends unknown ? Omit<T, K> : never;

/** An event without the fields the loop fills in for every one of them. */
export type AgentEventPayload = DistributiveOmit<AgentEvent, "runId" | "parentRunId" | "ts">;

/**
 * Every counter in `Usage`, in one place. Anything that walks the fields walks
 * this list — a second hand-written list is how a new counter ends up added to
 * the type, carried by the loop, and then quietly dropped when a session is
 * read back from disk.
 */
export const USAGE_KEYS = [
  "inputTokens",
  "noCacheTokens",
  "outputTokens",
  "totalTokens",
  "cacheReadTokens",
  "cacheWriteTokens",
  "costMicros",
] as const satisfies readonly (keyof Usage)[];

/**
 * The weakest source wins, and the empty accumulator is not a source.
 *
 * A total in which one turn is an invoice and the next is a guess is a guess,
 * so a mixture degrades to "estimate" — the one direction in which being wrong
 * does not flatter us. `costSource` stays out of `USAGE_KEYS` on purpose: added
 * there it would be summed like a number, and `"providerestimate"` in a field
 * nobody prints is invisible in a way a NaN never is (§5.16.1).
 */
function mergeCostSource(left?: CostSource, right?: CostSource): CostSource | undefined {
  if (left === undefined) return right;
  if (right === undefined) return left;
  return left === "provider" && right === "provider" ? "provider" : "estimate";
}

/**
 * The SDK's usage object, reduced to ours.
 *
 * Structural on purpose — no import from `ai` — so it can live beside `Usage`
 * instead of beside one of its three callers. It used to live beside all three:
 * the loop, the compactor and the classifier each wrote out the field list, and
 * the two auxiliary ones silently dropped every cache counter, which is the
 * M4.5 illness in a place nobody reads (§5.16.1).
 *
 * Counters are copied, never computed: what the bill does when a provider omits
 * `noCacheTokens` is `cost.ts`'s decision, and a number derived here would be
 * indistinguishable from one the provider sent.
 */
export function normaliseUsage(usage: {
  inputTokens?: number | undefined;
  outputTokens?: number | undefined;
  totalTokens?: number | undefined;
  inputTokenDetails?:
    | {
        noCacheTokens?: number | undefined;
        cacheReadTokens?: number | undefined;
        cacheWriteTokens?: number | undefined;
      }
    | undefined;
}): Usage {
  const result: Usage = {};
  if (typeof usage.inputTokens === "number") result.inputTokens = usage.inputTokens;
  if (typeof usage.outputTokens === "number") result.outputTokens = usage.outputTokens;
  if (typeof usage.totalTokens === "number") result.totalTokens = usage.totalTokens;

  const details = usage.inputTokenDetails;
  if (typeof details?.noCacheTokens === "number") result.noCacheTokens = details.noCacheTokens;
  if (typeof details?.cacheReadTokens === "number") {
    result.cacheReadTokens = details.cacheReadTokens;
  }
  if (typeof details?.cacheWriteTokens === "number") {
    result.cacheWriteTokens = details.cacheWriteTokens;
  }
  return result;
}

export function addUsage(left: Usage, right: Usage): Usage {
  const total: Usage = {};
  for (const key of USAGE_KEYS) {
    const a = left[key];
    const b = right[key];
    if (a === undefined && b === undefined) continue;
    total[key] = (a ?? 0) + (b ?? 0);
  }

  const source = mergeCostSource(left.costSource, right.costSource);
  if (source !== undefined) total.costSource = source;
  return total;
}
