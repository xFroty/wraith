import type { SerializedError } from "../errors";
import type { AgentEventPayload } from "../events/types";
import type { FileChange } from "../tools/change";
import type { ModelMessage } from "./messages";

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
  /**
   * The conversation so far, for approval handlers that judge intent rather
   * than syntax (§5.13). Optional for the same reason `emit` is: an older
   * implementation of this port keeps compiling, and gets an empty transcript.
   *
   * Includes the turn in progress — the assistant message carrying the very
   * call being approved is already in here, which is the whole point.
   */
  messages?: readonly ModelMessage[];
}

export interface ToolOutcome {
  toolCallId: string;
  toolName: string;
  /** Present on success. */
  output?: unknown;
  /** Present on failure; the model is told, the run continues. */
  error?: SerializedError;
  /** What a write did, for the screen and the log — not for the model (§8.1). */
  change?: FileChange;
  /**
   * What happened on the way, for runners that do not call `emit`.
   *
   * Kept so an implementation written against the older contract still has its
   * approvals recorded: the loop emits these after the call settles, which is
   * where they used to appear. A runner that calls `emit` leaves this empty.
   */
  events?: readonly AgentEventPayload[];
}

/** Whether a call may run beside others in its step (§5.4.2). */
export type Preflight = "parallel" | "serial";

export interface ToolRunner {
  /** Tool definitions handed to the model, never carrying an execute function. */
  readonly modelTools: Record<string, unknown>;
  execute(call: ToolCall, context: ToolRunContext): Promise<ToolOutcome>;
  /**
   * A scheduling hint, never a permission — `execute` still asks the policy itself.
   * Must not ask, run or emit; absent means every call runs alone (§5.4.2).
   */
  preflight?(call: ToolCall): Preflight;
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
