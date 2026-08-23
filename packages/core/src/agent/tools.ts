import type { SerializedError } from "../errors";

/**
 * The seam between the loop and tool execution.
 *
 * The loop owns *when* a tool runs; this owns *what* running it means. M3
 * plugs the real registry in here, together with the permission policy —
 * until then the loop is complete and testable with a stub.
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

export interface ToolOutcome {
  toolCallId: string;
  toolName: string;
  /** Present on success. */
  output?: unknown;
  /** Present on failure; the model is told, the run continues. */
  error?: SerializedError;
}

export interface ToolRunner {
  /** Tool definitions handed to the model, never carrying an execute function. */
  readonly modelTools: Record<string, unknown>;
  execute(call: ToolCall, signal: AbortSignal): Promise<ToolOutcome>;
}

/** A model with no tools available. The default until M3. */
export const emptyToolRunner: ToolRunner = {
  modelTools: {},
  execute: async (call) => ({
    toolCallId: call.toolCallId,
    toolName: call.toolName,
    error: {
      code: "unknown",
      message: `No tool named "${call.toolName}" is available.`,
      details: { toolName: call.toolName },
    },
  }),
};
