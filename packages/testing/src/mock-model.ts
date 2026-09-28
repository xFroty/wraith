import { MockLanguageModelV4, simulateReadableStream } from "ai/test";

/**
 * A model whose answers are written in advance.
 *
 * Our loop calls the model once per step, so a scripted model needs a
 * different reply per call — that is what makes multi-step behaviour testable
 * without a network, a key, or a bill.
 *
 * The chunk shapes here are the provider-side ones, confirmed against the SDK:
 * `finishReason` is an object, and usage counts are nested under `total`.
 */

export interface ScriptedToolCall {
  toolCallId: string;
  toolName: string;
  input: unknown;
}

export interface ScriptedStep {
  /** One delta, or one per element — the way a provider streams a longer answer. */
  text?: string | readonly string[];
  reasoning?: string;
  toolCalls?: readonly ScriptedToolCall[];
  inputTokens?: number;
  outputTokens?: number;
  /** Prompt-cache counters, as a provider reports them under input tokens. */
  cacheReadTokens?: number;
  cacheWriteTokens?: number;
  /** Defaults to "tool-calls" when the step calls tools, "stop" otherwise. */
  finishReason?: string;
  /**
   * Vendor bookkeeping, as it rides on the provider's finish chunk: the real
   * cost of the call and which upstream served it (§5.16.5). Scriptable because
   * a loop that reads it has to be testable without a bill — the end-to-end
   * check that we can *parse* a real one goes through `fake-provider.ts`.
   */
  providerMetadata?: Record<string, Record<string, unknown>>;
}

function chunksFor(step: ScriptedStep, index: number): unknown[] {
  const chunks: unknown[] = [{ type: "stream-start", warnings: [] }];

  if (step.reasoning !== undefined) {
    const id = `r${index}`;
    chunks.push(
      { type: "reasoning-start", id },
      { type: "reasoning-delta", id, delta: step.reasoning },
      { type: "reasoning-end", id },
    );
  }

  if (step.text !== undefined) {
    const id = `t${index}`;
    const deltas = typeof step.text === "string" ? [step.text] : step.text;
    chunks.push(
      { type: "text-start", id },
      ...deltas.map((delta) => ({ type: "text-delta", id, delta })),
      { type: "text-end", id },
    );
  }

  for (const call of step.toolCalls ?? []) {
    chunks.push({
      type: "tool-call",
      toolCallId: call.toolCallId,
      toolName: call.toolName,
      input: JSON.stringify(call.input),
    });
  }

  const calledTools = (step.toolCalls ?? []).length > 0;
  chunks.push({
    type: "finish",
    finishReason: {
      unified: step.finishReason ?? (calledTools ? "tool-calls" : "stop"),
      raw: undefined,
    },
    usage: {
      inputTokens: {
        total: step.inputTokens ?? 0,
        ...(step.cacheReadTokens === undefined ? {} : { cacheRead: step.cacheReadTokens }),
        ...(step.cacheWriteTokens === undefined ? {} : { cacheWrite: step.cacheWriteTokens }),
      },
      outputTokens: { total: step.outputTokens ?? 0 },
    },
    ...(step.providerMetadata === undefined
      ? {}
      : { providerMetadata: step.providerMetadata }),
  });

  return chunks;
}

/** One call as the provider saw it. `tools` matters to prefix stability. */
export interface ScriptedRequest {
  prompt: unknown;
  tools: unknown;
  /**
   * Everything else the SDK passed down — token budgets, sampling, whatever a
   * portable setting was mapped onto. Kept because a per-call setting that
   * quietly stops being sent has no other symptom.
   */
  options?: Record<string, unknown>;
}

export interface ScriptedModel {
  model: MockLanguageModelV4;
  /** Prompts the model was called with, in order — for asserting on history. */
  readonly calls: unknown[];
  /** The same calls with everything else that shapes the request body. */
  readonly requests: ScriptedRequest[];
}

export interface ScriptedSummaryOptions {
  inputTokens?: number;
  outputTokens?: number;
}

/**
 * A model that answers a single non-streaming call.
 *
 * Compaction asks for one summary with `generateText`, so it needs
 * `doGenerate` rather than the streaming script above.
 */
export function scriptedSummary(
  text: string,
  options: ScriptedSummaryOptions = {},
): ScriptedModel {
  const calls: unknown[] = [];
  const requests: ScriptedRequest[] = [];

  const model = new MockLanguageModelV4({
    doGenerate: async (callOptions: { prompt: unknown; tools?: unknown }) => {
      calls.push(callOptions.prompt);
      requests.push({ prompt: callOptions.prompt, tools: callOptions.tools });
      return {
        content: [{ type: "text", text }],
        finishReason: { unified: "stop", raw: undefined },
        usage: {
          inputTokens: { total: options.inputTokens ?? 0 },
          outputTokens: { total: options.outputTokens ?? 0 },
        },
        warnings: [],
      } as never;
    },
  });

  return { model, calls, requests };
}

export interface ScriptedAnswer {
  text?: string;
  /**
   * Thrown instead of answering. Providers fail, time out and go offline, and
   * for anything that judges a call the behaviour on that path is the design —
   * so it has to be as scriptable as a successful answer.
   */
  error?: Error;
  inputTokens?: number;
  outputTokens?: number;
}

/**
 * A model that answers a sequence of non-streaming calls.
 *
 * `scriptedSummary` covers the one-shot case; a two-stage classifier needs a
 * different answer per call, and needs the second one to be able to fail.
 */
export function scriptedAnswers(answers: readonly ScriptedAnswer[]): ScriptedModel {
  const calls: unknown[] = [];
  const requests: ScriptedRequest[] = [];
  let index = 0;

  const model = new MockLanguageModelV4({
    doGenerate: async (callOptions: { prompt: unknown; tools?: unknown }) => {
      calls.push(callOptions.prompt);
      requests.push({
        prompt: callOptions.prompt,
        tools: callOptions.tools,
        options: callOptions as unknown as Record<string, unknown>,
      });
      const answer = answers[Math.min(index, answers.length - 1)];
      index += 1;
      if (answer === undefined) throw new Error("scriptedAnswers needs at least one answer");
      if (answer.error !== undefined) throw answer.error;

      return {
        content: [{ type: "text", text: answer.text ?? "" }],
        finishReason: { unified: "stop", raw: undefined },
        usage: {
          inputTokens: { total: answer.inputTokens ?? 0 },
          outputTokens: { total: answer.outputTokens ?? 0 },
        },
        warnings: [],
      } as never;
    },
  });

  return { model, calls, requests };
}

export function scriptedModel(steps: readonly ScriptedStep[]): ScriptedModel {
  const calls: unknown[] = [];
  const requests: ScriptedRequest[] = [];
  let index = 0;

  const model = new MockLanguageModelV4({
    doStream: async (options: { prompt: unknown; tools?: unknown }) => {
      calls.push(options.prompt);
      requests.push({ prompt: options.prompt, tools: options.tools });
      const step = steps[Math.min(index, steps.length - 1)];
      index += 1;
      if (step === undefined) throw new Error("scriptedModel needs at least one step");
      return { stream: simulateReadableStream({ chunks: chunksFor(step, index) as never[] }) };
    },
  });

  return { model, calls, requests };
}
