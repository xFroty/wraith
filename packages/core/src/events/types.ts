import type { SerializedError } from "../errors";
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
    | { type: "tool-approval-resolved"; approvalId: string; decision: "approved" | "denied" }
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

export function addUsage(left: Usage, right: Usage): Usage {
  const sum = (a?: number, b?: number): number | undefined =>
    a === undefined && b === undefined ? undefined : (a ?? 0) + (b ?? 0);

  const total: Usage = {};
  const inputTokens = sum(left.inputTokens, right.inputTokens);
  const outputTokens = sum(left.outputTokens, right.outputTokens);
  const totalTokens = sum(left.totalTokens, right.totalTokens);

  if (inputTokens !== undefined) total.inputTokens = inputTokens;
  if (outputTokens !== undefined) total.outputTokens = outputTokens;
  if (totalTokens !== undefined) total.totalTokens = totalTokens;
  return total;
}
