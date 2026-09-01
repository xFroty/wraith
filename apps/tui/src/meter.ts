import { type ContextUsage, contextUsage } from "@wraith-ai/core";
import type { TuiState } from "./state";

/**
 * How full the context is, asked once and shown in two places.
 *
 * `/context` prints it and the status bar draws it, and both go through the
 * core's `contextUsage()` — the same function the compactor asks before it
 * fires. Two implementations of one sum drift at the first change to the
 * policy, and the symptom is a meter that lies precisely while somebody is
 * looking at it (§5.16.6).
 */

export function contextMeter(state: TuiState): ContextUsage | undefined {
  if (state.contextLimit === undefined || state.contextPolicy === undefined) return undefined;
  return contextUsage(
    state.contextPolicy,
    state.contextLimit,
    // Absent before the first request: the meter then reads empty, which is
    // true, rather than being hidden until a number arrives.
    state.lastInputTokens ?? 0,
  );
}

/** Whole percent of the compaction threshold, for a bar with no room to explain. */
export function contextPercent(usage: ContextUsage): number {
  return Math.round(usage.fraction * 100);
}
