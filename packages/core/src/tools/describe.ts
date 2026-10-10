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

/**
 * One call in words, or nothing.
 *
 * `describe` re-validates its input, so malformed arguments from the model
 * throw here. The result is `undefined`, not a message: the caller still has
 * the raw arguments and shows those.
 */
export function describeCall(tool: AgentTool, input: unknown): string | undefined {
  try {
    const described = tool.describe(input);
    return described === "" ? undefined : described;
  } catch {
    return undefined;
  }
}
