import { type ModelMessage, streamText } from "ai";
import {
  type AgentEvent,
  type AgentEventPayload,
  type FinishReason,
  type Usage,
  addUsage,
  normaliseUsage,
} from "../events/types";
import { AgentError, type SerializedError, serializeError } from "../errors";
import { withRequestFields } from "../providers/cache";
import { mapProviderError } from "../providers/errors";
import { explicitEffort, stampEffort } from "../providers/turn-effort";
import { messageOf, usageOwed, type SessionRecordInput } from "../session/format";
import type { Session } from "../session/session";
import type { Agent } from "./agent";
import type { Prompt } from "./attachments";
import { imagesForModel } from "./request-images";
import { applyCompaction, compactionSpend, type CompactionResult } from "./compact";
import { priceCall, routedProvider } from "./cost";
import type { Inbox, InboxRecord } from "./inbox";
import {
  hostMessage,
  toolResultMessage,
  unansweredCalls,
  userMessage,
  withoutResultsFor,
} from "./messages";
import { instructionsMessage, lastInstructions } from "./instructions";
import { lastOnDemandNotice, onDemandNotice } from "./on-demand";
import { drainAll, planGroups } from "./tool-groups";
import type { ToolCall, ToolOutcome } from "./tools";

/**
 * Our tool loop. Tools go to the model without an `execute` function, so the
 * SDK validates the arguments and hands each call back without running it;
 * this loop decides what runs.
 *
 * On abort, `fullStream` emits an `abort` part and ends instead of throwing,
 * while `response`, `toolCalls` and `usage` reject with AbortError. That is why
 * the abort check comes before anything is awaited.
 */

export interface RunInput {
  session: Session;
  /** Absent: the run starts from what is waiting in the inbox. */
  prompt?: Prompt;
}

export interface RunDeps {
  signal?: AbortSignal;
  /** Set by a sub-agent so its events can be told apart. */
  parentRunId?: string;
  /** Emptied before every model call. Absent: nothing enters from outside. */
  inbox?: Inbox;
}

/**
 * How a run ended. What it added to the session went out as `record` events,
 * and nothing here repeats it: a second copy is one a host can write twice.
 */
export interface RunResult {
  runId: string;
  /** The run's total, also of a run that ended without `run-finish`. */
  usage: Usage;
  reason: FinishReason;
}

/**
 * Each record leaves as a `record` event before the loop's next event, `run-start`
 * excepted, so a host that writes them as they come loses at most one event's worth.
 */
export async function* run(
  agent: Agent,
  input: RunInput,
  deps: RunDeps = {},
): AsyncGenerator<AgentEvent, RunResult> {
  // Ours, because only its owner may abort the host's signal, which may outlive this run.
  const stop = new AbortController();
  const signal = deps.signal === undefined ? stop.signal : AbortSignal.any([deps.signal, stop.signal]);
  const held: AgentEvent[] = [];
  const steps = loop(agent, input, { ...deps, signal }, (event) => held.push(event));
  let ended = false;
  try {
    let next = await steps.next();
    while (next.done !== true) {
      // Nothing goes before `run-start`: a script takes the session's id from the first line.
      if (next.value.type !== "run-start") yield* held.splice(0);
      yield next.value;
      next = await steps.next();
    }
    yield* held.splice(0);
    ended = true;
    return next.value;
  } finally {
    // A host that stops reading gets nothing more, so nothing goes on without it: the
    // model's request is aborted and the tools still running are told to stop.
    if (!ended) stop.abort();
    // Closed as `yield*` would close it, rather than left suspended mid-step.
    await steps.return(undefined as never);
  }
}

/**
 * `hold` takes the record events: `keep` is called from callbacks that cannot
 * yield, so `run()` sends them out at the loop's next yield.
 */
async function* loop(
  agent: Agent,
  input: RunInput,
  deps: RunDeps & { signal: AbortSignal },
  hold: (event: AgentEvent) => void,
): AsyncGenerator<AgentEvent, RunResult> {
  const runId = agent.newId("run");
  const parentRunId = deps.parentRunId ?? null;
  const { signal } = deps;
  const startedAt = agent.now();

  const event = (payload: AgentEventPayload): AgentEvent =>
    ({ runId, parentRunId, ts: agent.now(), ...payload }) as AgentEvent;

  let messages: ModelMessage[] = [...input.session.messages];

  // Dated when made, and the event carries the same reading, so a replay shows these times.
  const keep = <T extends SessionRecordInput>(record: T): T => {
    const dated = { ...record, ts: agent.now() };
    hold({ runId, parentRunId, ts: dated.ts, type: "record", record: dated });
    return dated;
  };

  // Which model wrote which turn, written only when it changes. A model change
  // is also when the prompt cache resets.
  const identity = modelIdentity(agent);
  const modelChanged = identityChanged(input.session.meta, identity);
  if (modelChanged) {
    keep({ type: "meta", meta: identity });
  }

  // Beside the identity, not in it: an identity change sends a fresh system
  // prompt, and an effort change there would break the cache. Null rather than
  // absent, for the key-by-key merge.
  const effort = explicitEffort(agent.model.settings.reasoning);
  if ((input.session.meta.reasoning ?? null) !== (effort ?? null)) {
    keep({ type: "meta", meta: { reasoning: effort ?? null } });
  }

  // Reuses the prompt this session was last sent with, not the one the host
  // just built: one character of difference loses the cache for the whole
  // history. A fresh one enters only where the cache is lost anyway: another
  // model, or a compaction.
  let system =
    modelChanged || input.session.system === undefined ? agent.system : input.session.system;
  const useSystem = (next: string | undefined): void => {
    system = next;
    if (next !== undefined) keep({ type: "system", text: next });
  };
  if (system !== input.session.system) useSystem(system);

  let usage: Usage = {};
  const addUsageRecord = (delta: Usage): void => {
    usage = addUsage(usage, delta);
    keep({ type: "usage", usage: delta });
  };

  // Kept at once, so what was taken survives every way out of the run.
  const takeInbox = async (): Promise<AgentEvent[]> => {
    let taken: InboxRecord[] = [];
    try {
      taken = (await deps.inbox?.take()) ?? [];
    } catch (error) {
      // Thrown out of run(), this would lose every record of the turn.
      agent.logger.warn("inbox failed, continuing without it", { error: String(error) });
    }

    const delivered: AgentEvent[] = [];
    for (const record of taken) {
      // The type forbids it; a host written in JavaScript can still send one.
      if (record.type === "message" && (record.message as ModelMessage).role !== "user") {
        agent.logger.warn("inbox message skipped: only a user message may enter");
        continue;
      }
      const message = messageOf(record);
      if (message !== undefined) messages = [...messages, message];
      delivered.push(event({ type: "delivery", record: keep(record) }));
      // A task that ran models of its own, as an agent does, is billed where its ending is heard.
      for (const owed of usageOwed([record])) addUsageRecord(owed.usage);
    }
    return delivered;
  };

  // Compared with the history, not with a variable: after `/model`, a resume or
  // a compaction, the history is what the model was last told.
  const announceOnDemand = async (): Promise<AgentEvent[]> => {
    if (agent.tools.onDemandTools === undefined) return [];
    let names: readonly string[];
    try {
      names = await agent.tools.onDemandTools();
    } catch (error) {
      agent.logger.warn("on-demand tools could not be listed", { error: String(error) });
      return [];
    }
    const notice = onDemandNotice(names);
    const last = lastOnDemandNotice(messages);
    if (last === undefined ? names.length === 0 : last === notice) return [];

    const record: InboxRecord = { type: "message", message: hostMessage(notice) };
    messages = [...messages, record.message];
    return [event({ type: "delivery", record: keep(record) })];
  };

  // Compared with the history, like the notice above: a compaction that drops
  // them sends them again, and a changed file sends the new text.
  const announceInstructions = (): AgentEvent[] => {
    if (agent.instructions === undefined || agent.instructions === "") return [];
    const last = lastInstructions(messages);
    if (last === agent.instructions) return [];
    const record: InboxRecord = {
      type: "message",
      message: instructionsMessage(agent.instructions, last !== undefined),
    };
    messages = [...messages, record.message];
    return [event({ type: "delivery", record: keep(record) })];
  };

  // A run that stopped between a step and its tools left calls without results,
  // and every provider rejects that history. They are answered before anything new enters.
  const unanswered = unansweredCalls(messages);
  if (unanswered.length > 0) {
    agent.logger.warn("answering tool calls an earlier run left without results", {
      calls: unanswered.length,
    });
    const answers = toolResultMessage(unanswered.map(interrupted));
    messages = [...messages, answers];
    keep({ type: "message", message: answers });
  }

  // Before the prompt, so the model reads them first, as context for what it is asked.
  const instructed = announceInstructions();
  if (input.prompt !== undefined) {
    const prompt = userMessage(input.prompt);
    messages = [...messages, prompt];
    keep({ type: "message", message: prompt });
  }
  // What waits takes the prompt's place. Having neither is the host's mistake,
  // raised before any event, so nothing reaches a log.
  const opening = input.prompt === undefined ? await takeInbox() : [];
  if (input.prompt === undefined && opening.length === 0) {
    throw new AgentError(
      "run/nothing-to-run",
      "A run needs a prompt or something waiting in its inbox.",
    );
  }

  let lastInputTokens: number | undefined;
  let lastRoutedProvider = typeof input.session.meta.routedProvider === "string"
    ? input.session.meta.routedProvider
    : undefined;
  let text = "";

  // Recorded so a resumed conversation can end each turn the way the live one did.
  const finish = (
    reason: FinishReason,
    error?: SerializedError,
    durationMs = agent.now() - startedAt,
  ): RunResult => {
    keep({ type: "finish", reason, durationMs, ...(error === undefined ? {} : { error }) });
    return { runId, usage, reason };
  };

  // One reading of the clock for the event and the record, so the live line and a replay agree.
  // The record goes before the event, so a host that stops reading at `run-finish` has it.
  const close = function* (reason: FinishReason): Generator<AgentEvent, RunResult> {
    const durationMs = agent.now() - startedAt;
    const result = finish(reason, undefined, durationMs);
    yield event({ type: "run-finish", reason, usage, text, durationMs });
    return result;
  };

  yield event({
    type: "run-start",
    sessionId: input.session.id,
    model: agent.model.modelId,
    provider: agent.model.providerName,
    // Only when known: a front end without it draws no context meter at all,
    // rather than a bar against a window somebody guessed.
    ...(agent.model.contextLimit === undefined ? {} : { contextLimit: agent.model.contextLimit }),
  });
  yield* instructed;
  yield* opening;

  // A compactor that cannot tell when the conversation is full never runs; said
  // once a run, or the conversation grows until the provider refuses it.
  const window = agent.model.contextLimit;
  if (agent.compactor !== undefined && window === undefined) {
    const unknown = new AgentError(
      "compaction/unknown-window",
      `The context window of ${agent.model.ref ?? agent.model.modelId} is unknown, so nothing is compacted; ` +
        "give it as .model(id, { contextLimit }).",
    );
    agent.logger.warn(unknown.message);
    yield event({ type: "compaction-failed", error: serializeError(unknown) });
  }

  for (let step = 0; step < agent.maxSteps; step += 1) {
    yield event({ type: "step-start", step });
    // `run-finish` carries the last answer alone, not every step's text glued together.
    text = "";

    // Before the request, never after a context-length error: recovering from
    // one costs a wasted round trip at the least convenient moment.
    if (agent.compactor !== undefined && window !== undefined) {
      let markStarted = (): void => {};
      const started = new Promise<"started">((resolve) => {
        markStarted = () => resolve("started");
      });
      const compacting = agent.compactor.maybeCompact({
        messages,
        ...(lastInputTokens === undefined ? {} : { lastInputTokens }),
        signal,
        onStart: markStarted,
        cacheKey: input.session.id,
        model: agent.model,
      });

      // A generator cannot yield while it awaits, so the start races the result;
      // nearly every step ends with a null and no event at all.
      const first = await Promise.race([started, compacting.then(() => "done", () => "done")]);
      const announced = first === "started";
      if (announced) yield event({ type: "compaction-start" });

      let compacted: CompactionResult | null = null;
      let failure: SerializedError | undefined;
      try {
        compacted = await compacting;
      } catch (error) {
        // Thrown out of run(), this lost every record of the turn, including
        // tool calls that had already changed files.
        if (signal.aborted) {
          const cancelled = serializeError(new AgentError("run/aborted", "The run was cancelled."));
          yield event({ type: "compaction-failed", error: cancelled });
          yield event({ type: "error", error: cancelled });
          return finish("aborted", cancelled);
        }
        agent.logger.warn("compaction failed, continuing without it", { error: String(error) });
        failure = serializeError(error);
        // A summary that was written and refused was still paid for.
        const spent = compactionSpend(error);
        if (spent !== undefined) addUsageRecord(spent);
      }

      // Every start gets an end, so a front end's "compacting…" always goes away.
      if (failure === undefined && announced && compacted === null) {
        failure = serializeError(new Error("The summary came back empty."));
      }
      if (failure !== undefined) yield event({ type: "compaction-failed", error: failure });

      if (compacted !== null) {
        // Rebuilt here rather than taken from the compactor, so the live
        // history and the one a reload projects are the same by construction.
        messages = applyCompaction(messages, compacted);
        keep({
          type: "compaction",
          summary: compacted.summary,
          keptMessages: compacted.keptMessages,
          droppedMessages: compacted.droppedMessages,
          tokensBefore: compacted.tokensBefore,
          tokensAfter: compacted.tokensAfter,
        });
        addUsageRecord(compacted.usage);
        if (compacted.fellBack !== undefined) agent.logger.warn(`compaction: ${compacted.fellBack}`);
        // The history was just rewritten, so the cache is lost either way and a
        // frozen prompt has nothing left to protect.
        if (agent.system !== undefined && agent.system !== system) useSystem(agent.system);
        yield event({
          type: "compaction",
          summary: compacted.summary,
          droppedMessages: compacted.droppedMessages,
          tokensBefore: compacted.tokensBefore,
          tokensAfter: compacted.tokensAfter,
          ...(compacted.fellBack === undefined ? {} : { fellBack: compacted.fellBack }),
        });
      }
    }

    // Here and nowhere else: every tool call has its result by now, and a
    // compaction has already counted the messages it replaced.
    yield* await takeInbox();
    yield* announceInstructions();
    yield* await announceOnDemand();

    // The SDK's overloads are keyed on the shape of `tools`, so the options are
    // built once and cast here, leaving the rest of the file free of SDK type
    // workarounds.
    const callOptions = {
      model: agent.model.languageModel,
      ...(system === undefined ? {} : { system }),
      // Only the request: the log keeps one form whatever the vendor, so a switch of model breaks nothing.
      messages: imagesForModel(messages, agent.model),
      tools: agent.tools.modelTools,
      abortSignal: signal,
      // The error is read off the stream below; the SDK's default prints it.
      onError: () => {},
      // The session is the routing key, so one agent can serve many sessions.
      ...withRequestFields(agent.model.settings, agent.model.requestFields(input.session.id)),
    } as Parameters<typeof streamText>[0];

    const result = streamText(callOptions);

    let aborted = false;
    let streamError: unknown;
    /**
     * The one part carrying both tokens and provider bookkeeping, so the bill
     * is read here. It replaces `await result.usage` rather than joining it:
     * two sources for one number agree until the stream is interrupted.
     */
    let stepUsage: Usage = {};
    let stepMetadata: unknown;
    /**
     * The vendor's own usage block, kept beside the normalised counters. Only
     * here does `is_byok` survive; without that flag, OpenRouter's
     * `upstream_inference_cost` cannot be told apart from the same money
     * reported twice.
     */
    let stepProviderUsage: unknown;

    // The SDK's ids name a part only within one request; outside the loop a part is (step, index).
    let nextPart = 0;
    const texts = new Map<string, { index: number; text: string }>();
    const reasonings = new Map<string, { index: number; text: string }>();

    try {
      for await (const part of result.fullStream) {
        switch (part.type) {
          // The SDK sends it with the first chunk after the stream opens, not with the headers.
          case "start-step":
            yield event({ type: "response-start", step });
            break;
          case "finish-step":
            stepUsage = normaliseUsage(part.usage);
            stepProviderUsage = (part.usage as { raw?: unknown }).raw;
            stepMetadata = part.providerMetadata;
            break;
          case "text-start": {
            const index = nextPart++;
            texts.set(part.id, { index, text: "" });
            yield event({ type: "text-start", step, index });
            break;
          }
          case "text-delta": {
            const open = texts.get(part.id);
            // The SDK answers a delta with no start with an error part, which ends the run.
            if (open === undefined) break;
            open.text += part.text;
            text += part.text;
            yield event({ type: "text-delta", step, index: open.index, text: part.text });
            break;
          }
          case "text-end": {
            const open = texts.get(part.id);
            if (open === undefined) break;
            texts.delete(part.id);
            yield event({ type: "text-end", step, index: open.index, text: open.text });
            break;
          }
          case "reasoning-start": {
            const index = nextPart++;
            reasonings.set(part.id, { index, text: "" });
            yield event({ type: "reasoning-start", step, index });
            break;
          }
          case "reasoning-delta": {
            const open = reasonings.get(part.id);
            if (open === undefined) break;
            open.text += part.text;
            yield event({ type: "reasoning-delta", step, index: open.index, text: part.text });
            break;
          }
          case "reasoning-end": {
            const open = reasonings.get(part.id);
            if (open === undefined) break;
            reasonings.delete(part.id);
            yield event({ type: "reasoning-end", step, index: open.index, text: open.text });
            break;
          }
          case "tool-input-start":
            yield event({ type: "tool-input-start", toolCallId: part.id, toolName: part.toolName });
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

    // Every start gets its end, also when the stream broke off inside a part.
    for (const open of texts.values()) {
      yield event({ type: "text-end", step, index: open.index, text: open.text });
    }
    for (const open of reasonings.values()) {
      yield event({ type: "reasoning-end", step, index: open.index, text: open.text });
    }

    if (aborted) {
      const error = serializeError(new AgentError("run/aborted", "The run was cancelled."));
      yield event({ type: "error", error });
      return finish("aborted", error);
    }

    if (streamError !== undefined) {
      const mapped = mapProviderError(streamError, {
        providerName: agent.model.providerName,
        modelId: agent.model.modelId,
      });
      const error = serializeError(mapped);
      yield event({ type: "error", error });
      return finish("error", error);
    }

    const priced = priceCall(stepUsage, agent.model.pricing, {
      providerUsage: stepProviderUsage,
      metadata: stepMetadata,
    });
    lastInputTokens = priced.inputTokens;
    addUsageRecord(priced);

    // Which upstream OpenRouter routed to, recorded only when it changes, as
    // the model is. Sticky routing can send a turn to an upstream without the
    // prefix, which a bare `cacheReadTokens: 0` does not show.
    const routed = routedProvider(stepMetadata);
    if (routed !== undefined && routed !== lastRoutedProvider) {
      lastRoutedProvider = routed;
      keep({ type: "meta", meta: { routedProvider: routed } });
    }

    // The SDK's tool-call object carries provider bookkeeping we do not want
    // crossing into the ToolRunner port, so it is narrowed to our own shape.
    const calls: ToolCall[] = (await result.toolCalls).map((call) => ({
      toolCallId: call.toolCallId,
      toolName: call.toolName,
      input: call.input,
    }));

    // Each answer carries the effort it was produced at, so a factory can place
    // later changes without touching the prefix.
    const responseMessages = withoutResultsFor(
      (await result.response).messages,
      new Set(calls.map((call) => call.toolCallId)),
    ).map((message) => stampEffort(message, effort));
    messages = [...messages, ...responseMessages];
    for (const message of responseMessages) keep({ type: "message", message });
    // `usage` stays the running total: consumers already read it, and its
    // meaning must not change quietly. `stepUsage` is the per-step figure, so
    // no front end derives it from two totals, where front ends could disagree.
    yield event({ type: "step-finish", step, usage, stepUsage: priced });

    if (calls.length === 0) {
      return yield* close(toFinishReason(await result.finishReason));
    }

    /**
     * Records an approval in the session. A verdict that reaches only the
     * stream dies with the process, leaving the call without its decision, so
     * both routes out of the runner come through here, and the record is
     * written once whichever one a runner uses.
     */
    const noteApproval = (call: ToolCall, payload: AgentEventPayload): void => {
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
      keep(record);

      // A classifier answers on a model of its own, outside this loop, so this
      // is the only door its tokens have into the session's bill. Compaction's
      // spending comes through the same door.
      if (payload.usage !== undefined) addUsageRecord(payload.usage);
    };

    // Allowed reads run side by side; anything else runs alone as a barrier.
    const outcomes: ToolOutcome[] = [];
    for (const group of planGroups(calls, agent.tools)) {
      const settled = yield* drainAll(group, {
        start: (call, emit) =>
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
        note: noteApproval,
        signal,
      });
      outcomes.push(...settled);
    }

    // Beside the result, never in it: the model gets `output` alone.
    for (const outcome of outcomes) {
      if (outcome.change !== undefined) {
        keep({ type: "change", toolCallId: outcome.toolCallId, change: outcome.change });
      }
      // What a call spent on models of its own, when it ended before it became a task.
      if (outcome.usage !== undefined) addUsageRecord(outcome.usage);
    }

    const resultMessage = toolResultMessage(outcomes);
    messages = [...messages, resultMessage];
    keep({ type: "message", message: resultMessage });

    const state = {
      step: step + 1,
      toolCalls: calls.map((call) => call.toolName),
      usage,
    };
    if (agent.stopWhen?.(state) === true) return yield* close("stop");
  }

  return yield* close("max-steps");
}

/**
 * The same three fields `run-start` carries, in the shape the log stores.
 *
 * `profile` is written as null rather than omitted: a projection merges meta
 * records key by key, so a missing key would leave the previous run's profile
 * next to the new model.
 */
function modelIdentity(agent: Agent): Record<string, unknown> {
  return {
    model: agent.model.modelId,
    provider: agent.model.providerName,
    profile: agent.model.ref ?? null,
  };
}

function identityChanged(meta: Record<string, unknown>, identity: Record<string, unknown>): boolean {
  return (
    meta.model !== identity.model ||
    meta.provider !== identity.provider ||
    meta.profile !== identity.profile
  );
}

/** Whether it ran is unknown, so the model is told to look before doing it again. */
function interrupted(call: { toolCallId: string; toolName: string }): ToolOutcome {
  return {
    toolCallId: call.toolCallId,
    toolName: call.toolName,
    error: serializeError(
      new AgentError(
        "run/aborted",
        `${call.toolName} was interrupted: the run ended before it returned, so it may or may not have taken effect. Check before repeating it.`,
        { details: { toolName: call.toolName } },
      ),
    ),
  };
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
