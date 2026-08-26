import type { SerializedError } from "../errors";
import type { ApprovalDecidedBy, ApprovalDecision } from "../permissions/types";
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

export interface Usage {
  inputTokens?: number;
  outputTokens?: number;
  totalTokens?: number;
  /** Read from the prompt cache — billed at 0.1x the input rate. */
  cacheReadTokens?: number;
  /** Written to the prompt cache — billed at 1.25x (5m) or 2x (1h). */
  cacheWriteTokens?: number;
}

export type FinishReason =
  | "stop"
  | "tool-calls"
  | "length"
  | "content-filter"
  | "max-steps"
  | "aborted"
  | "error"
  | "other";

interface EventBase {
  runId: string;
  /** Set for sub-agent runs; null at the top level. */
  parentRunId: string | null;
  ts: number;
}

export type AgentEvent = EventBase &
  (
    | { type: "run-start"; sessionId: string; model: string; provider: string }
    | { type: "step-start"; step: number }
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
    | { type: "text-delta"; text: string }
    | { type: "reasoning-delta"; text: string }
    | { type: "tool-call"; toolCallId: string; toolName: string; input: unknown }
    | {
        type: "tool-approval-request";
        approvalId: string;
        toolCallId: string;
        toolName: string;
        input: unknown;
        danger: DangerLevel;
        summary: string;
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
    | { type: "tool-result"; toolCallId: string; toolName: string; output: unknown }
    | { type: "tool-error"; toolCallId: string; toolName: string; error: SerializedError }
    | { type: "step-finish"; step: number; usage: Usage }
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
  "outputTokens",
  "totalTokens",
  "cacheReadTokens",
  "cacheWriteTokens",
] as const satisfies readonly (keyof Usage)[];

export function addUsage(left: Usage, right: Usage): Usage {
  const total: Usage = {};
  for (const key of USAGE_KEYS) {
    const a = left[key];
    const b = right[key];
    if (a === undefined && b === undefined) continue;
    total[key] = (a ?? 0) + (b ?? 0);
  }
  return total;
}
