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
 * The SDK's reply without the results it wrote itself for calls we answer.
 *
 * Our tools reach the model without `execute`, so the SDK writes a result only
 * for a call it judged invalid — and the registry answers that one too. Two
 * results for one call is a 400 at Anthropic, and the log would keep both.
 */
export function withoutResultsFor(
  messages: readonly ModelMessage[],
  answered: ReadonlySet<string>,
): ModelMessage[] {
  const kept: ModelMessage[] = [];
  for (const message of messages) {
    if (message.role !== "tool") {
      kept.push(message);
      continue;
    }
    const content = message.content.filter(
      (part) => !("toolCallId" in part && answered.has(part.toolCallId)),
    );
    if (content.length > 0) kept.push({ ...message, content });
  }
  return kept;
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

/**
 * What a stored tool result was before `renderOutput` flattened it.
 *
 * A live `tool-result` event carries the tool's own value; the same result read
 * back out of a message carries `{ type: "text", value: "<json>" }`, because
 * that is what a model can read. Anything describing both has to undo that,
 * and quietly: a describer handed the wrapper produces a line like "written,
 * undefined bytes" — wrong without throwing, which is the worst of the two.
 */
export function toolResultValue(output: unknown): unknown {
  if (output === null || typeof output !== "object") return output;

  const part = output as { type?: unknown; value?: unknown };
  // An error has its own line and its own colour; describing it as a result
  // would say the call succeeded.
  if (part.type === "error-text") return undefined;
  if (part.type === "json") return part.value;
  if (part.type !== "text" || typeof part.value !== "string") return output;

  try {
    return JSON.parse(part.value);
  } catch {
    // A tool that returned a plain string round-trips as itself.
    return part.value;
  }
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
