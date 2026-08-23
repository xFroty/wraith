import type { Usage } from "../events/types";

/**
 * When to stop looping.
 *
 * Natural termination — the model asked for no tools — is decided by the loop
 * itself and is not expressed here. These are the guards on top of it, and
 * they are ours rather than the SDK's, so they are testable without a model.
 */

export interface LoopState {
  /** Steps completed so far. */
  step: number;
  /** Tool names requested in the step that just finished. */
  toolCalls: readonly string[];
  usage: Usage;
}

export type StopCondition = (state: LoopState) => boolean;

/** The safety net against a runaway loop. Always present. */
export function isStepCount(max: number): StopCondition {
  return (state) => state.step >= max;
}

/** Stops once the model calls a tool that means "I am done". */
export function hasToolCall(...names: readonly string[]): StopCondition {
  return (state) => state.toolCalls.some((name) => names.includes(name));
}

export function isTokenCount(max: number): StopCondition {
  return (state) => (state.usage.totalTokens ?? 0) >= max;
}

export function anyOf(...conditions: readonly StopCondition[]): StopCondition {
  return (state) => conditions.some((condition) => condition(state));
}
