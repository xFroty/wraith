import { type ModelMessage, streamText } from "ai";
import {
  type AgentEvent,
  type AgentEventPayload,
  type FinishReason,
  type Usage,
  addUsage,
  normaliseUsage,
} from "../events/types";
import { AgentError, serializeError } from "../errors";
import { mapProviderError } from "../providers/errors";
import type { SessionRecordInput } from "../session/format";
import type { Session } from "../session/session";
import type { Agent } from "./agent";
import { applyCompaction } from "./compact";
import { priceCall, routedProvider } from "./cost";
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
  let lastRoutedProvider = typeof input.session.meta.routedProvider === "string"
    ? input.session.meta.routedProvider
    : undefined;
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
    // Only when known: a front end without it draws no context meter at all,
    // rather than a bar against a window somebody guessed (§5.16.6).
    ...(agent.contextLimit === undefined ? {} : { contextLimit: agent.contextLimit }),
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
    /**
     * The one part carrying tokens *and* provider bookkeeping, which is why the
     * bill is read here and not from `await result.usage` (§5.16.5). This
     * replaces that await rather than joining it: two sources for one number
     * agree until the stream is interrupted, which is where nobody compares.
     */
    let stepUsage: Usage = {};
    let stepMetadata: unknown;
    /**
     * The vendor's own usage block, kept beside the normalised counters: it is
     * the only place `is_byok` survives, and without that flag OpenRouter's
     * `upstream_inference_cost` cannot be told apart from the same money
     * reported twice (§5.16.2).
     */
    let stepProviderUsage: unknown;

    try {
      for await (const part of result.fullStream) {
        switch (part.type) {
          case "finish-step":
            stepUsage = normaliseUsage(part.usage);
            stepProviderUsage = (part.usage as { raw?: unknown }).raw;
            stepMetadata = part.providerMetadata;
            break;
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

    const priced = priceCall(stepUsage, agent.pricing, {
      providerUsage: stepProviderUsage,
      metadata: stepMetadata,
    });
    lastInputTokens = priced.inputTokens;
    addUsageRecord(priced);

    // Which upstream OpenRouter actually routed to. Recorded the same way the
    // model is — only when it changes — because it answers the question a bare
    // "cacheReadTokens: 0" cannot: sticky routing sent this turn somewhere that
    // had never seen the prefix (§5.16.7).
    const routed = routedProvider(stepMetadata);
    if (routed !== undefined && routed !== lastRoutedProvider) {
      lastRoutedProvider = routed;
      records.push({ type: "meta", meta: { routedProvider: routed } });
    }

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
    // `usage` stays the running total it has always been — the meaning of a
    // field already reaching consumers is not changed quietly. `stepUsage` is
    // the new one: recovering "what did the last request weigh" from a
    // difference of two totals is state every front end would keep separately,
    // and two of them would keep it differently (§5.16.6).
    yield event({ type: "step-finish", step, usage, stepUsage: priced });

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
