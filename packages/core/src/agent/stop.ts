import type { Usage } from "../events/types";

/**
 * When to stop looping.
 *
 * Natural termination, when the model asks for no tools, is decided by the
 * loop itself and is not expressed here. These are guards on top of it. They
 * are ours, not the SDK's, so they can be tested without a model.
 */

export interface LoopState {
  /** Steps completed so far. */
  step: number;
  /** Tool names requested in the step that just finished. */
  toolCalls: readonly string[];
  usage: Usage;
}

export type StopCondition = (state: LoopState) => boolean;

/** A step count of your own; the safety net against a runaway loop is the agent's `maxSteps`. */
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
