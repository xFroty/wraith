import type { ModelMessage } from "ai";
import type { ToolOutcome } from "./tools";

/**
 * The one deliberate leak of an SDK type into our contracts (§5.7).
 *
 * Re-inventing the message format would be worse than the coupling, but it is
 * funnelled through this module so the rest of the core — sessions included —
 * never imports it from the SDK directly. That keeps the layer guard honest
 * and leaves exactly one file to change if the representation ever moves.
 */
export type { ModelMessage };

/**
 * Assembling the conversation is the part of the loop we own, so it is the
 * part most worth testing.
 *
 * The assistant message — text plus tool-call parts — comes ready from
 * `response.messages`; we never hand-build it. What is ours: the user turn,
 * the tool results, their order, and pairing each result to its call by
 * `toolCallId`. A mistake here does not throw, it just makes the model behave
 * strangely, which is why these are pure functions with direct tests.
 */

export function userMessage(text: string): ModelMessage {
  return { role: "user", content: text };
}

/**
 * One tool message carrying every result of a step. Parallel calls belong in a
 * single message: splitting them teaches the model to stop calling tools in
 * parallel.
 */
export function toolResultMessage(outcomes: readonly ToolOutcome[]): ModelMessage {
  return {
    role: "tool",
    content: outcomes.map((outcome) => ({
      type: "tool-result" as const,
      toolCallId: outcome.toolCallId,
      toolName: outcome.toolName,
      output:
        outcome.error === undefined
          ? { type: "text" as const, value: renderOutput(outcome.output) }
          : { type: "error-text" as const, value: outcome.error.message },
    })),
  };
}

/** Tools return data; the model reads text. Objects go over as JSON. */
function renderOutput(output: unknown): string {
  if (typeof output === "string") return output;
  if (output === undefined) return "";
  try {
    return JSON.stringify(output);
  } catch {
    return String(output);
  }
}

export function withUserPrompt(
  history: readonly ModelMessage[],
  prompt: string,
): ModelMessage[] {
  return [...history, userMessage(prompt)];
}
