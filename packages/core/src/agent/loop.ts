import { type ModelMessage, streamText } from "ai";
import {
  type AgentEvent,
  type AgentEventPayload,
  type FinishReason,
  type Usage,
  addUsage,
} from "../events/types";
import { AgentError, serializeError } from "../errors";
import { mapProviderError } from "../providers/errors";
import type { SessionRecordInput } from "../session/format";
import type { Session } from "../session/session";
import type { Agent } from "./agent";
import { applyCompaction } from "./compact";
import { toolResultMessage, userMessage } from "./messages";
import type { ToolCall, ToolOutcome } from "./tools";

/**
 * Our tool loop.
 *
 * Tools go to the model without an `execute` function, so the SDK validates
 * the arguments and hands the call back rather than running anything. We
 * decide what happens next, which is what makes approvals, checkpoints and
 * mid-stream steering possible (§2.1).
 *
 * Verified against the SDK before this was written: `fullStream` does not
 * throw when the signal fires — it emits an `abort` part and ends — while the
 * derived promises (`response`, `toolCalls`, `usage`) reject with AbortError.
 * That is why the abort check happens before anything is awaited.
 */

export interface RunInput {
  session: Session;
  prompt: string;
}

export interface RunDeps {
  signal?: AbortSignal;
  /** Set by a sub-agent so its events can be told apart (M8). */
  parentRunId?: string;
}

export interface RunResult {
  runId: string;
  /** History as the model now sees it: compaction already applied. */
  messages: ModelMessage[];
  /**
   * What this run added to the session, in order, ready for a `SessionStore`.
   * The loop produces them and stores nothing itself (§5.7).
   */
  records: SessionRecordInput[];
  usage: Usage;
  text: string;
  reason: FinishReason;
}

export async function* run(
  agent: Agent,
  input: RunInput,
  deps: RunDeps = {},
): AsyncGenerator<AgentEvent, RunResult> {
  const runId = agent.newId("run");
  const parentRunId = deps.parentRunId ?? null;
  const controller = new AbortController();
  const signal = deps.signal ?? controller.signal;

  const event = (payload: AgentEventPayload): AgentEvent =>
    ({ runId, parentRunId, ts: agent.now(), ...payload }) as AgentEvent;

  const prompt = userMessage(input.prompt);
  let messages: ModelMessage[] = [...input.session.messages, prompt];

  // Which model wrote which turn, recorded only when it changes. A session can
  // be resumed with a different one, and that is also the moment the prompt
  // cache resets — a log that cannot say so leaves both facts to guesswork.
  const records: SessionRecordInput[] = [];
  const identity = modelIdentity(agent);
  if (identityChanged(input.session.meta, identity)) {
    records.push({ type: "meta", meta: identity });
  }
  records.push({ type: "message", message: prompt });
  let usage: Usage = {};
  let lastInputTokens: number | undefined;
  let text = "";

  const addUsageRecord = (delta: Usage): void => {
    usage = addUsage(usage, delta);
    records.push({ type: "usage", usage: delta });
  };

  const finish = (reason: FinishReason): RunResult => ({
    runId,
    messages,
    records,
    usage,
    text,
    reason,
  });

  yield event({
    type: "run-start",
    sessionId: input.session.id,
    model: agent.modelId,
    provider: agent.providerName,
  });

  for (let step = 0; step < agent.maxSteps; step += 1) {
    yield event({ type: "step-start", step });

    // Before the request, never after a context-length error: recovering from
    // one costs a wasted round trip at the least convenient moment (§5.11).
    if (agent.compactor !== undefined) {
      const compacted = await agent.compactor.maybeCompact({
        messages,
        ...(lastInputTokens === undefined ? {} : { lastInputTokens }),
        signal,
      });

      if (compacted !== null) {
        // Rebuilt here rather than taken from the compactor, so the live
        // history and the one a reload projects are the same by construction.
        messages = applyCompaction(messages, compacted);
        records.push({
          type: "compaction",
          summary: compacted.summary,
          keptMessages: compacted.keptMessages,
          droppedMessages: compacted.droppedMessages,
          tokensBefore: compacted.tokensBefore,
          tokensAfter: compacted.tokensAfter,
        });
        addUsageRecord(compacted.usage);
        yield event({
          type: "compaction",
          summary: compacted.summary,
          droppedMessages: compacted.droppedMessages,
          tokensBefore: compacted.tokensBefore,
          tokensAfter: compacted.tokensAfter,
        });
      }
    }

    // The SDK's overloads are keyed on the shape of `tools`; building the
    // options object once and casting at this single boundary keeps the
    // rest of the file free of SDK type gymnastics.
    const callOptions = {
      model: agent.model,
      ...(agent.system === undefined ? {} : { system: agent.system }),
      messages,
      tools: agent.tools.modelTools,
      abortSignal: signal,
      ...agent.settings,
    } as Parameters<typeof streamText>[0];

    const result = streamText(callOptions);

    let aborted = false;
    let streamError: unknown;

    try {
      for await (const part of result.fullStream) {
        switch (part.type) {
          case "text-delta":
            text += part.text;
            yield event({ type: "text-delta", text: part.text });
            break;
          case "reasoning-delta":
            yield event({ type: "reasoning-delta", text: part.text });
            break;
          case "tool-call":
            yield event({
              type: "tool-call",
              toolCallId: part.toolCallId,
              toolName: part.toolName,
              input: part.input,
            });
            break;
          case "abort":
            aborted = true;
            break;
          case "error":
            streamError = part.error;
            break;
          default:
            break;
        }
      }
    } catch (error) {
      streamError = error;
    }

    if (aborted) {
      yield event({
        type: "error",
        error: serializeError(new AgentError("run/aborted", "The run was cancelled.")),
      });
      return finish("aborted");
    }

    if (streamError !== undefined) {
      const mapped = mapProviderError(streamError, {
        providerName: agent.providerName,
        modelId: agent.modelId,
      });
      yield event({ type: "error", error: serializeError(mapped) });
      return finish("error");
    }

    const stepUsage = normaliseUsage(await result.usage);
    lastInputTokens = stepUsage.inputTokens;
    addUsageRecord(stepUsage);

    const responseMessages = (await result.response).messages;
    messages = [...messages, ...responseMessages];
    for (const message of responseMessages) records.push({ type: "message", message });

    // The SDK's tool-call object carries provider bookkeeping we do not want
    // crossing into the ToolRunner port, so it is narrowed to our own shape.
    const calls: ToolCall[] = (await result.toolCalls).map((call) => ({
      toolCallId: call.toolCallId,
      toolName: call.toolName,
      input: call.input,
    }));
    yield event({ type: "step-finish", step, usage });

    if (calls.length === 0) {
      const reason = toFinishReason(await result.finishReason);
      yield event({ type: "run-finish", reason, usage, text });
      return finish(reason);
    }

    const outcomes: ToolOutcome[] = [];
    for (const call of calls) {
      /**
       * A verdict that only ever reaches the stream dies with the process, and
       * the session then shows the call without the decision that allowed it.
       * Both routes out of the runner pass through here, so the record is
       * written once whichever one a runner uses.
       */
      const noteApproval = (payload: AgentEventPayload): void => {
        if (payload.type !== "tool-approval-resolved") return;
        const record: SessionRecordInput = {
          type: "approval",
          toolCallId: call.toolCallId,
          toolName: call.toolName,
          decision: payload.decision,
          decidedBy: payload.decidedBy,
        };
        if (payload.reason !== undefined) record.reason = payload.reason;
        if (payload.usage !== undefined) record.usage = payload.usage;
        records.push(record);

        // A classifier answers on a model of its own, outside this loop, so
        // this is the only door its tokens have into the session's bill —
        // the same one compaction's spending comes through.
        if (payload.usage !== undefined) addUsageRecord(payload.usage);
      };

      // Approvals happen inside the runner, out of band. Draining as the call
      // runs is what lets a question reach an observer before its answer does
      // (§5.4.1); `outcome.events` is the fallback for a runner that predates
      // `emit` and hands its record over at the end.
      const outcome = yield* drain(
        (emit) =>
          // `messages` already carries this step's assistant message, so an
          // approval handler that judges intent sees the call it is judging.
          agent.tools.execute(call, {
            signal,
            sessionId: input.session.id,
            runId,
            emit,
            messages,
          }),
        event,
        noteApproval,
      );
      outcomes.push(outcome);

      for (const payload of outcome.events ?? []) {
        noteApproval(payload);
        yield event(payload);
      }

      if (outcome.error === undefined) {
        yield event({
          type: "tool-result",
          toolCallId: outcome.toolCallId,
          toolName: outcome.toolName,
          output: outcome.output,
        });
      } else {
        // A failing tool is a result the model can react to, not a crash.
        yield event({
          type: "tool-error",
          toolCallId: outcome.toolCallId,
          toolName: outcome.toolName,
          error: outcome.error,
        });
      }
    }

    const resultMessage = toolResultMessage(outcomes);
    messages = [...messages, resultMessage];
    records.push({ type: "message", message: resultMessage });

    const state = {
      step: step + 1,
      toolCalls: calls.map((call) => call.toolName),
      usage,
    };
    if (agent.stopWhen(state)) {
      yield event({ type: "run-finish", reason: "max-steps", usage, text });
      return finish("max-steps");
    }
  }

  yield event({ type: "run-finish", reason: "max-steps", usage, text });
  return finish("max-steps");
}

/**
 * Runs a tool call, yielding whatever it publishes while it is still running.
 *
 * A generator cannot yield from inside an `await`, so the work and the queue are
 * raced: every time something is published, the race resolves, the queue drains,
 * and the wait resumes. Without this an approval request would only reach the
 * stream once the tool it was guarding had already finished.
 */
async function* drain(
  start: (emit: (payload: AgentEventPayload) => void) => Promise<ToolOutcome>,
  event: (payload: AgentEventPayload) => AgentEvent,
  note: (payload: AgentEventPayload) => void,
): AsyncGenerator<AgentEvent, ToolOutcome> {
  const queue: AgentEventPayload[] = [];
  let wake: (() => void) | undefined;

  const work = start((payload) => {
    queue.push(payload);
    wake?.();
    wake = undefined;
  });

  // Settled separately from `await work`, so the loop below can tell "the tool
  // finished" from "something was published" without swallowing a rejection.
  let running = true;
  const finished = work.then(
    (outcome) => {
      running = false;
      return outcome;
    },
    (error: unknown) => {
      running = false;
      throw error;
    },
  );
  // The rejection is handled by the `await finished` below; this keeps the race
  // from reporting an unhandled one in the meantime.
  finished.catch(() => undefined);

  while (running || queue.length > 0) {
    while (queue.length > 0) {
      const payload = queue.shift();
      if (payload === undefined) continue;
      note(payload);
      yield event(payload);
    }
    if (!running) break;
    await Promise.race([
      finished.catch(() => undefined),
      new Promise<void>((resolve) => {
        wake = resolve;
      }),
    ]);
  }

  return finished;
}

/**
 * The same three fields `run-start` carries, in the shape the log stores.
 *
 * `profile` is written as null rather than omitted: a projection merges meta
 * records key by key, so a missing key would leave the previous run's profile
 * standing next to the new model — a line that reads true and is not.
 */
function modelIdentity(agent: Agent): Record<string, unknown> {
  return {
    model: agent.modelId,
    provider: agent.providerName,
    profile: agent.modelRef ?? null,
  };
}

function identityChanged(meta: Record<string, unknown>, identity: Record<string, unknown>): boolean {
  return (
    meta.model !== identity.model ||
    meta.provider !== identity.provider ||
    meta.profile !== identity.profile
  );
}

/**
 * The SDK normalises cache counters across vendors under `inputTokenDetails`,
 * so keeping them is a matter of not dropping them. They matter because prompt
 * caching fails silently: a prompt below the model's minimum is simply not
 * cached and nobody reports it — a zero here is the only signal (§5.12).
 */
function normaliseUsage(usage: {
  inputTokens?: number | undefined;
  outputTokens?: number | undefined;
  totalTokens?: number | undefined;
  inputTokenDetails?:
    | { cacheReadTokens?: number | undefined; cacheWriteTokens?: number | undefined }
    | undefined;
}): Usage {
  const result: Usage = {};
  if (typeof usage.inputTokens === "number") result.inputTokens = usage.inputTokens;
  if (typeof usage.outputTokens === "number") result.outputTokens = usage.outputTokens;
  if (typeof usage.totalTokens === "number") result.totalTokens = usage.totalTokens;

  const details = usage.inputTokenDetails;
  if (typeof details?.cacheReadTokens === "number") {
    result.cacheReadTokens = details.cacheReadTokens;
  }
  if (typeof details?.cacheWriteTokens === "number") {
    result.cacheWriteTokens = details.cacheWriteTokens;
  }
  return result;
}

const KNOWN_REASONS: readonly FinishReason[] = [
  "stop",
  "tool-calls",
  "length",
  "content-filter",
  "error",
  "other",
];

function toFinishReason(reason: string): FinishReason {
  return KNOWN_REASONS.includes(reason as FinishReason) ? (reason as FinishReason) : "other";
}
