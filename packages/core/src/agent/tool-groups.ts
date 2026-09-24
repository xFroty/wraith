import { AgentError, serializeError } from "../errors";
import type { AgentEvent, AgentEventPayload } from "../events/types";
import type { Preflight, ToolCall, ToolOutcome, ToolRunner } from "./tools";

// How one step's tool calls run: in groups, the way Claude Code partitions them (§5.4.2).

/** Claude Code's default; a model rarely sends more than six at once. */
export const MAX_PARALLEL_TOOLS = 10;

/** Consecutive "parallel" calls share a group; any other call stands alone and is a barrier. */
export function planGroups(calls: readonly ToolCall[], runner: ToolRunner): ToolCall[][] {
  const groups: ToolCall[][] = [];
  let open: ToolCall[] | undefined;

  for (const call of calls) {
    if (schedule(runner, call) === "parallel") {
      if (open === undefined) {
        open = [];
        groups.push(open);
      }
      open.push(call);
    } else {
      open = undefined;
      groups.push([call]);
    }
  }
  return groups;
}

// Anything but a clear "parallel" runs alone, so a runner without preflight keeps the old loop.
function schedule(runner: ToolRunner, call: ToolCall): Preflight {
  if (runner.preflight === undefined) return "serial";
  try {
    return runner.preflight(call) === "parallel" ? "parallel" : "serial";
  } catch {
    return "serial";
  }
}

export interface GroupHooks {
  /** Starts one call. `emit` publishes while it runs (§5.4.1). */
  start: (call: ToolCall, emit: (payload: AgentEventPayload) => void) => Promise<ToolOutcome>;
  event: (payload: AgentEventPayload) => AgentEvent;
  /** Sees every payload with the call it came from; the loop records approvals here. */
  note: (call: ToolCall, payload: AgentEventPayload) => void;
  signal: AbortSignal;
  limit?: number;
}

/**
 * Runs a group, yielding what its calls publish while they run (§5.4.1).
 * Outcomes come back by position, never by completion: the log must say what was asked, in order.
 */
export async function* drainAll(
  group: readonly ToolCall[],
  hooks: GroupHooks,
): AsyncGenerator<AgentEvent, ToolOutcome[]> {
  const limit = hooks.limit ?? MAX_PARALLEL_TOOLS;
  const outcomes: (ToolOutcome | undefined)[] = group.map(() => undefined);
  const queue: { index: number; payload: AgentEventPayload }[] = [];
  const settled: number[] = [];

  let wake: (() => void) | undefined;
  const rouse = (): void => {
    wake?.();
    wake = undefined;
  };

  let next = 0;
  let running = 0;
  let failure: { error: unknown } | undefined;

  const launch = (index: number, call: ToolCall): void => {
    running += 1;
    queue.push({
      index,
      payload: { type: "tool-start", toolCallId: call.toolCallId, toolName: call.toolName },
    });

    let work: Promise<ToolOutcome>;
    try {
      work = hooks.start(call, (payload) => {
        queue.push({ index, payload });
        rouse();
      });
    } catch (error) {
      work = Promise.reject(error);
    }

    work.then(
      (outcome) => {
        outcomes[index] = outcome;
        settled.push(index);
        running -= 1;
        rouse();
      },
      (error: unknown) => {
        failure ??= { error };
        running -= 1;
        rouse();
      },
    );
  };

  for (;;) {
    // After a runner throws, nothing new starts; what runs is still awaited so no promise outlives us.
    while (failure === undefined && running < limit && next < group.length) {
      const index = next;
      next += 1;
      const call = group[index] as ToolCall;

      // Nothing starts after Esc, but every call still gets a result or the provider rejects the history.
      if (hooks.signal.aborted) {
        outcomes[index] = cancelled(call);
        settled.push(index);
        continue;
      }
      launch(index, call);
    }

    // The queue empties before any result goes out, so a call's approval never lands after its answer.
    for (;;) {
      const item = queue.shift();
      if (item !== undefined) {
        const call = group[item.index] as ToolCall;
        hooks.note(call, item.payload);
        yield hooks.event(item.payload);
        continue;
      }

      const index = settled.shift();
      if (index === undefined) break;
      const call = group[index] as ToolCall;
      const outcome = outcomes[index] as ToolOutcome;

      // For a runner that predates `emit` and hands its events over with the outcome.
      for (const payload of outcome.events ?? []) {
        hooks.note(call, payload);
        yield hooks.event(payload);
      }

      yield hooks.event(
        outcome.error === undefined
          ? {
              type: "tool-result",
              toolCallId: outcome.toolCallId,
              toolName: outcome.toolName,
              output: outcome.output,
              ...(outcome.change === undefined ? {} : { change: outcome.change }),
            }
          : {
              type: "tool-error",
              toolCallId: outcome.toolCallId,
              toolName: outcome.toolName,
              error: outcome.error,
            },
      );
    }

    const nothingLeftToStart = next >= group.length || failure !== undefined;
    if (running === 0 && nothingLeftToStart) break;
    if (running === 0) continue;

    // Nothing runs between the last look at both queues and here, so no publication slips past.
    await new Promise<void>((resolve) => {
      wake = resolve;
    });
  }

  if (failure !== undefined) throw failure.error;
  return outcomes as ToolOutcome[];
}

function cancelled(call: ToolCall): ToolOutcome {
  return {
    toolCallId: call.toolCallId,
    toolName: call.toolName,
    error: serializeError(
      new AgentError("run/aborted", `${call.toolName} was cancelled.`, {
        details: { toolName: call.toolName },
      }),
    ),
  };
}
