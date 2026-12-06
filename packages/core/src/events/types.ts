import type { InboxRecord } from "../agent/inbox";
import type { SerializedError } from "../errors";
import type { ApprovalDecidedBy, ApprovalDecision } from "../permissions/types";
import type { SessionRecordInput } from "../session/format";
import type { FileChange } from "../tools/change";
import type { DangerLevel } from "../tools/define";

/**
 * The contract between the core and every front end.
 *
 * Rules that keep it usable from a terminal, a browser and a log file:
 *   - every event is plain JSON, so JSON.stringify is a ready SSE payload
 *     and a ready NDJSON line; no classes, no Error, no Date
 *   - a renderer must ignore event types it does not know, so adding one is
 *     never a breaking change
 *   - `parentRunId` is present from the start; adding it to a shipped UI
 *     would be the breaking change
 */

/** Where a cost figure came from. A mixture is only as good as its worst half. */
export type CostSource = "provider" | "estimate";

export interface Usage {
  /**
   * The whole prompt, cache reads included: that is the SDK's contract.
   *
   * It is the right number for a context meter and the wrong one for a bill:
   * multiplying it by the input rate charges cache reads at ten times their
   * price. The bill uses `noCacheTokens`.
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
  /** Micro-dollars, integer. Absent means unknown, never free. */
  costMicros?: number;
  costSource?: CostSource;
}

/** A list as well as a type, so a stored reason can be checked against it. */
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
     * without a capability catalog omits it, and a front end draws no meter
     * rather than one against an invented window.
     */
    | {
        type: "run-start";
        sessionId: string;
        model: string;
        provider: string;
        contextLimit?: number;
      }
    | { type: "step-start"; step: number }
    /**
     * The first chunk of the step's answer. Before it, a request is out and nothing has come
     * back; after it, the model is working even when its reasoning is encrypted.
     */
    | { type: "response-start"; step: number }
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
        /** Set when the run's model wrote it: the compactor's own model had no room. */
        fellBack?: string;
      }
    /**
     * The summary did not happen; the run goes on without it, or ends if cancelled.
     * Also once at the start of a run whose compactor has no window to measure
     * against (`compaction/unknown-window`): that compactor never runs.
     */
    | { type: "compaction-failed"; error: SerializedError }
    /**
     * A part of the step's answer, text or reasoning, is `(step, index)`: `index` counts the
     * step's parts in the order they start. Every start gets exactly one end, carrying the
     * part's whole text, also when the stream breaks off inside it.
     */
    | { type: "text-start"; step: number; index: number }
    | { type: "text-delta"; step: number; index: number; text: string }
    | { type: "text-end"; step: number; index: number; text: string }
    /** Said only when the provider says it: encrypted reasoning on OpenRouter has no start. */
    | { type: "reasoning-start"; step: number; index: number }
    | { type: "reasoning-delta"; step: number; index: number; text: string }
    /** `text` is empty when the reasoning came encrypted. */
    | { type: "reasoning-end"; step: number; index: number; text: string }
    /** The model began writing a call's arguments, which can stream for a long time. */
    | { type: "tool-input-start"; toolCallId: string; toolName: string }
    | { type: "tool-call"; toolCallId: string; toolName: string; input: unknown }
    /** Running now, not just asked for — what tells a call in a group from one still queued. */
    | { type: "tool-start"; toolCallId: string; toolName: string }
    | {
        type: "tool-approval-request";
        approvalId: string;
        toolCallId: string;
        toolName: string;
        input: unknown;
        danger: DangerLevel;
        summary: string;
        /** What the call would change on disk, for the screen alone. */
        change?: FileChange;
      }
    /**
     * `decidedBy` and `reason` are recorded: a log that records "denied"
     * without recording who decided leaves the most useful question
     * unanswerable.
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
         * the log.
         */
        usage?: Usage;
      }
    /** `change` is what a write did, for the screen alone — never in what the model gets. */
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
    /**
     * `text` is what the run's last step said: the answer, or for a run cut at the step limit
     * whatever came before its tool calls, which may be nothing. `durationMs` is the same
     * reading the run's `finish` record keeps, so a replay agrees.
     */
    | { type: "run-finish"; reason: FinishReason; usage: Usage; text: string; durationMs: number }
    | { type: "error"; error: SerializedError }
    /** Something from outside entered the conversation: the record that went into the log. */
    | { type: "delivery"; record: InboxRecord }
    /**
     * A record for the session's journal, sent as the run makes it and in journal order.
     * What a host stores; a screen has nothing to draw from it.
     */
    | { type: "record"; record: SessionRecordInput }
  );

export type AgentEventType = AgentEvent["type"];

/** Omit over a union collapses it to the shared keys, so distribute first. */
type DistributiveOmit<T, K extends keyof never> = T extends unknown ? Omit<T, K> : never;

/** An event without the fields the loop fills in for every one of them. */
export type AgentEventPayload = DistributiveOmit<AgentEvent, "runId" | "parentRunId" | "ts">;

/**
 * Every counter in `Usage`, in one place. Anything that walks the fields walks
 * this list. A second hand-written list that misses a new counter drops it
 * when a session is read back from disk.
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
 * The weakest source wins, and the empty accumulator is not a source: a
 * mixture of provider and estimate figures degrades to "estimate".
 *
 * `costSource` stays out of `USAGE_KEYS`, because added there it would be
 * summed like a number.
 */
function mergeCostSource(left?: CostSource, right?: CostSource): CostSource | undefined {
  if (left === undefined) return right;
  if (right === undefined) return left;
  return left === "provider" && right === "provider" ? "provider" : "estimate";
}

/**
 * The SDK's usage object, reduced to ours. Structural: no import from `ai`.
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
