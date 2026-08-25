import type { SerializedError } from "../errors";
import type { AgentEventPayload } from "../events/types";

/**
 * The seam between the loop and tool execution.
 *
 * The loop owns *when* a tool runs; this owns *what* running it means —
 * lookup, permission policy, approval, timeouts. Swapping the implementation
 * (M3's registry, a stub in tests, an MCP-backed one later) never touches the
 * loop.
 *
 * `modelTools` is what goes to the provider: schemas without `execute`, so the
 * SDK validates the arguments and hands the call back to us instead of running
 * anything itself.
 */

export interface ToolCall {
  toolCallId: string;
  toolName: string;
  input: unknown;
}

/** What the run can tell a tool about itself. Not the tool's own context. */
export interface ToolRunContext {
  signal: AbortSignal;
  sessionId: string;
  runId: string;
  /**
   * Publishes an event while the call is still in flight (§5.4.1).
   *
   * An approval request has to reach an observer *before* the answer does, or a
   * remote handler — the HTTP server holding its promise open until somebody
   * clicks — announces the question at the same moment it stops mattering.
   * Optional so an existing implementation of this port keeps compiling.
   */
  emit?: (payload: AgentEventPayload) => void;
}

export interface ToolOutcome {
  toolCallId: string;
  toolName: string;
  /** Present on success. */
  output?: unknown;
  /** Present on failure; the model is told, the run continues. */
  error?: SerializedError;
  /**
   * What happened on the way, for runners that do not call `emit`.
   *
   * Kept so an implementation written against the older contract still has its
   * approvals recorded: the loop emits these after the call settles, which is
   * where they used to appear. A runner that calls `emit` leaves this empty.
   */
  events?: readonly AgentEventPayload[];
}

export interface ToolRunner {
  /** Tool definitions handed to the model, never carrying an execute function. */
  readonly modelTools: Record<string, unknown>;
  execute(call: ToolCall, context: ToolRunContext): Promise<ToolOutcome>;
}

/** A model with no tools available. */
export const emptyToolRunner: ToolRunner = {
  modelTools: {},
  execute: async (call) => ({
    toolCallId: call.toolCallId,
    toolName: call.toolName,
    error: {
      code: "tool/not-found",
      message: `No tool named "${call.toolName}" is available.`,
      details: { toolName: call.toolName },
    },
  }),
};
