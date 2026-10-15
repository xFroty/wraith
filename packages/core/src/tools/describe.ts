import type { AgentTool } from "./define";

/**
 * Tools, as words on a screen.
 *
 * The tool writes the content, the front end paints it, and the host
 * introduces them. This file is the introduction: it knows no terminals,
 * colours or widths, and nothing in `ui-kit` knows about tools.
 *
 * Failures answer `undefined`: a tool whose `describe` throws, or one not in
 * this set, gives nothing, and the caller falls back to the raw arguments.
 */

/** A tool under the name the model sees. `ToolRegistryEntry` satisfies this. */
export interface ToolDescription {
  name: string;
  tool: AgentTool;
}

/**
 * The shape of a call as one line: `name(args)`.
 *
 * Decided here, so the approval prompt and the transcript cannot disagree.
 */
export function callLine(name: string, args: string): string {
  return `${name}(${args})`;
}

/** What a host hands a front end. `ui-kit` declares this shape for itself. */
export interface ToolDescriber {
  call(toolName: string, input: unknown): string | undefined;
  result(toolName: string, output: unknown): string | undefined;
}

export function describeTools(entries: readonly ToolDescription[]): ToolDescriber {
  const byName = new Map(entries.map((entry) => [entry.name, entry.tool]));

  return {
    call(toolName, input) {
      const tool = byName.get(toolName);
      return tool === undefined ? undefined : describeCall(tool, input);
    },
    result(toolName, output) {
      // Before the tool's own words: it describes what it returns, not this.
      if (isRunningResult(output)) return `running in the background as ${output.taskId}`;
      const tool = byName.get(toolName);
      if (tool === undefined) return undefined;
      try {
        return tool.describeResult(output);
      } catch {
        return undefined;
      }
    },
  };
}

/** What the registry answers with for a call that went to the background. */
export function isRunningResult(output: unknown): output is { status: "running"; taskId: string } {
  return (
    typeof output === "object" &&
    output !== null &&
    (output as { status?: unknown }).status === "running" &&
    typeof (output as { taskId?: unknown }).taskId === "string"
  );
}

/** The parameter the registry adds to a tool that may run in the background. */
export const BACKGROUND_FLAG = "run_in_background";

/**
 * One call in words, or nothing.
 *
 * `describe` re-validates its input, so malformed arguments from the model
 * throw here. The result is `undefined`, not a message: the caller still has
 * the raw arguments and shows those.
 *
 * The background flag is the registry's and the tool never sees it, so it is
 * said here: whoever approves the call should know it will outlive the turn.
 */
export function describeCall(tool: AgentTool, input: unknown): string | undefined {
  try {
    // Only for a tool that may be deferred: another may have a field of that name.
    const flagged =
      tool.background !== undefined && typeof input === "object" && input !== null && BACKGROUND_FLAG in input;
    // Off before the tool sees it, whatever its value: a strict schema would refuse the field.
    const own = flagged
      ? Object.fromEntries(Object.entries(input).filter(([key]) => key !== BACKGROUND_FLAG))
      : input;
    const described = tool.describe(own);
    if (described === "") return undefined;
    const background = flagged && (input as Record<string, unknown>)[BACKGROUND_FLAG] === true;
    return background ? `${described}, in the background` : described;
  } catch {
    return undefined;
  }
}
