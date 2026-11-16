import type { SerializedError } from "../errors";
import type { AgentEventPayload, Usage } from "../events/types";
import type { FileChange } from "../tools/change";
import type { Attachment } from "./attachments";
import type { ModelMessage } from "./messages";

/**
 * The seam between the loop and tool execution.
 *
 * The loop owns *when* a tool runs; a `ToolRunner` owns *what* running means:
 * lookup, permission policy, approval, timeouts. Swapping the implementation
 * never touches the loop.
 *
 * `modelTools` goes to the provider as schemas without `execute`, so the SDK
 * validates the arguments and hands each call back instead of running it.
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
   * Publishes an event while the call is still in flight.
   *
   * An approval request has to reach an observer *before* the answer does, or a
   * remote handler announces the question only after it is answered.
   * Optional so an existing implementation of this port keeps compiling.
   */
  emit?: (payload: AgentEventPayload) => void;
  /**
   * The conversation so far, for approval handlers that judge intent rather
   * than syntax. Optional: an older implementation of this port keeps
   * compiling and gets an empty transcript.
   *
   * Includes the turn in progress, so the assistant message carrying the call
   * being approved is already in it.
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
  /** What a write did, for the screen and the log — not for the model. */
  change?: FileChange;
  /** Images the call returns to the model beside `output`. */
  attachments?: readonly Attachment[];
  /**
   * What the call spent on models of its own, as a tool that runs an agent
   * does. The loop writes it to the session's bill; the model never sees it.
   */
  usage?: Usage;
  /**
   * What happened on the way, for runners that do not call `emit`.
   *
   * Kept so an implementation written against the older contract still has its
   * approvals recorded: the loop emits these after the call settles. A runner
   * that calls `emit` leaves this empty.
   */
  events?: readonly AgentEventPayload[];
}

/** Whether a call may run beside others in its step. */
export type Preflight = "parallel" | "serial";

export interface ToolRunner {
  /** Tool definitions handed to the model, never carrying an execute function. */
  readonly modelTools: Record<string, unknown>;
  execute(call: ToolCall, context: ToolRunContext): Promise<ToolOutcome>;
  /**
   * A scheduling hint, never a permission: `execute` still asks the policy
   * itself. Must not ask, run or emit. Absent means every call runs alone.
   */
  preflight?(call: ToolCall): Preflight;
  /**
   * Names of the tools the model reaches only through `call_tool`, sorted.
   * Asked before every model call, so the model hears of a tool that appeared
   * mid-turn at its next step. Absent: there are none.
   */
  onDemandTools?(): Promise<readonly string[]>;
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
