import type { ModelMessage } from "ai";
import type { ToolOutcome } from "./tools";

/**
 * The one SDK type that leaks into our contracts: `ModelMessage`, re-exported
 * here. The rest of the core, sessions included, imports it from this module,
 * never from the SDK, so the layer guard holds and one file changes if the
 * representation moves.
 */
export type { ModelMessage };

/**
 * Assembles the conversation the loop sends: the user turn, the tool results,
 * their order, and each result paired with its call by `toolCallId`. The
 * assistant message comes from `response.messages`, never hand-built.
 *
 * A mistake here does not throw; it makes the model behave strangely.
 */

export type UserMessage = Extract<ModelMessage, { role: "user" }>;

export function userMessage(text: string): UserMessage {
  return { role: "user", content: text };
}

/**
 * Where we mark who wrote a user-role message that the user did not. A fixed
 * format name, not the product's: a rename must not orphan stored logs. No
 * vendor reads this key, so it stays in the log and is never sent.
 */
export const ORIGIN_OPTIONS_KEY = "origin";

/** Who wrote a user-role message, when it was not the user. */
type Author = "host" | "summary";

function writtenBy(author: Author, text: string): UserMessage {
  return {
    role: "user",
    content: text,
    providerOptions: { [ORIGIN_OPTIONS_KEY]: { by: author } },
  };
}

function authorOf(message: ModelMessage): unknown {
  if (message.role !== "user") return undefined;
  const options = message.providerOptions as
    | Record<string, Record<string, unknown> | undefined>
    | undefined;
  return options?.[ORIGIN_OPTIONS_KEY]?.["by"];
}

/**
 * A user-role message that is not the user's words, such as a task ending.
 * The stamp keeps it out of the classifier's transcript.
 */
export function hostMessage(text: string): UserMessage {
  return writtenBy("host", text);
}

export function isHostMessage(message: ModelMessage): boolean {
  return authorOf(message) === "host";
}

/**
 * The summary re-enters the conversation as a user turn, labelled so the model
 * reads it as a briefing. A model wrote it, so the stamp tells the classifier
 * it is not the user giving permission.
 */
export function summaryMessage(summary: string): UserMessage {
  return writtenBy(
    "summary",
    `[Summary of the earlier conversation, which has been compacted away]\n\n${summary}`,
  );
}

export function isSummaryMessage(message: ModelMessage): boolean {
  return authorOf(message) === "summary";
}

/**
 * The SDK's reply without the results it wrote for calls we answer. Our tools
 * have no `execute`, so the SDK writes a result only for a call it judged
 * invalid, and the registry answers those too. Two results for one call is a
 * 400 at Anthropic, and the log would keep both.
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
 * Calls of the history's last assistant message that no result follows. The
 * loop writes a step's calls and results back to back, so a gap can only be
 * at the end, where a run stopped between the two.
 */
export function unansweredCalls(
  messages: readonly ModelMessage[],
): { toolCallId: string; toolName: string }[] {
  const answered = new Set<string>();
  for (let index = messages.length - 1; index >= 0; index -= 1) {
    const message = messages[index] as ModelMessage;
    if (message.role === "tool") {
      for (const part of message.content) {
        if (part.type === "tool-result") answered.add(part.toolCallId);
      }
      continue;
    }
    if (message.role !== "assistant" || typeof message.content === "string") return [];

    // A provider-executed tool carries its result in the same message.
    for (const part of message.content) {
      if (part.type === "tool-result") answered.add(part.toolCallId);
    }
    return message.content.flatMap((part) =>
      part.type === "tool-call" && !answered.has(part.toolCallId)
        ? [{ toolCallId: part.toolCallId, toolName: part.toolName }]
        : [],
    );
  }
  return [];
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
 * The value a stored tool result had before `renderOutput` flattened it. A live
 * `tool-result` event carries the tool's own value; the stored copy is wrapped
 * as `{ type: "text", value: "<json>" }`, because that is what a model reads.
 * Anything describing both must undo the wrapper: a describer handed the
 * wrapper gives wrong output without throwing.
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
