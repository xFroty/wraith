import type { AgentTool } from "./define";

/**
 * Tools, as words on a screen.
 *
 * The split is in §8.1 and it is worth restating where it is implemented: the
 * tool writes the content, the front end paints it, and the host introduces
 * them. This file is the introduction — nothing here knows about terminals,
 * colours or widths, and nothing in `ui-kit` knows about tools.
 *
 * Everything is failure-tolerant on purpose. A line on a screen is never worth
 * failing a turn for, so a tool whose `describe` throws, or one that is not in
 * this set at all, answers nothing and the caller falls back to raw arguments.
 */

/** A tool under the name the model sees. `ToolRegistryEntry` satisfies this. */
export interface ToolDescription {
  name: string;
  tool: AgentTool;
}

/**
 * The shape of a call as one line: `name(args)`.
 *
 * Decided here so the approval prompt and the transcript cannot disagree about
 * it. A front end painting the two halves in different colours repeats the
 * parentheses rather than the rule — there is nowhere else for them to live once
 * the name is a different colour from the arguments.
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
 * `describe` re-validates its input, so a model that sent malformed arguments
 * throws here — and that is a call the reader especially wants to see. Hence
 * `undefined` rather than a message: the caller still has the raw arguments and
 * shows those.
 */
export function describeCall(tool: AgentTool, input: unknown): string | undefined {
  try {
    const described = tool.describe(input);
    return described === "" ? undefined : described;
  } catch {
    return undefined;
  }
}
