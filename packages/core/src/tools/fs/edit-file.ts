import { readFile, writeFile } from "node:fs/promises";
import { z } from "zod";
import { AgentError } from "../../errors";
import { defineTool } from "../define";
import { resolveInWorkspace, workspaceRelative } from "../../paths";
import { lineEndingOf, withLineEnding } from "./line-endings";

/**
 * Exact string replacement, and it refuses an ambiguous one on purpose.
 *
 * A model that asks to replace `return null;` in a file holding four of them
 * does not know which it meant — and neither do we. Failing with a count is a
 * result it can act on; guessing is a silent corruption it cannot see.
 */

export const editFileTool = defineTool({
  name: "edit_file",
  description:
    "Replace an exact string in a file. `old_string` must appear exactly once " +
    "unless `replace_all` is true — include surrounding lines to make it " +
    "unique. Read the file first; the match is literal, whitespace included. " +
    "read_file prefixes each line with its number and a tab; never copy that " +
    "prefix into `old_string` or `new_string`.",
  danger: "write",
  inputSchema: z.object({
    path: z.string().min(1).describe("Path to the file, relative to the workspace root."),
    old_string: z.string().min(1).describe("Text to find. Must match exactly."),
    new_string: z.string().describe("Text to put in its place. May be empty to delete."),
    replace_all: z.boolean().optional().describe("Replace every occurrence instead of failing."),
  }),
  resources: (input) => ({ paths: [input.path] }),
  describe: (input) => input.path,
  preview: async (input, context) => {
    if (input.old_string === input.new_string) return undefined;
    const absolute = resolveInWorkspace(context.cwd, input.path);
    const before = await readFile(absolute, "utf8");
    return {
      path: workspaceRelative(context.cwd, absolute),
      before,
      after: applyEdit(before, input).after,
    };
  },
  execute: async (input, context) => {
    const absolute = resolveInWorkspace(context.cwd, input.path);

    if (input.old_string === input.new_string) {
      throw new AgentError("tool/invalid-input", "old_string and new_string are identical.", {
        details: { path: input.path },
      });
    }

    const before = await readFile(absolute, "utf8").catch((cause: unknown) => {
      throw new AgentError("tool/failed", `Cannot read "${input.path}": ${reason(cause)}`, {
        cause,
        details: { path: input.path },
      });
    });

    const { after, replacements } = applyEdit(before, input);
    await writeFile(absolute, after, "utf8");

    const path = workspaceRelative(context.cwd, absolute);
    context.showChange({ path, before, after });
    return { path, replacements };
  },
  describeResult: (output) =>
    `${String(output.replacements)} ${output.replacements === 1 ? "replacement" : "replacements"}`,
});

interface EditInput {
  path: string;
  old_string: string;
  new_string: string;
  replace_all?: boolean | undefined;
}

/** Shared by `preview` and `execute`, so the card shows the edit that would run. */
function applyEdit(before: string, input: EditInput): { after: string; replacements: number } {
  // Both strings take the file's line ending, as opencode does it: converting
  // the strings rather than the file leaves every line outside the edit alone.
  const ending = lineEndingOf(before);
  let oldString = withLineEnding(input.old_string, ending);
  let newString = withLineEnding(input.new_string, ending);
  let occurrences = countOccurrences(before, oldString);

  // A mixed file is called CRLF, and the lines being edited may be LF ones.
  if (occurrences === 0 && ending === "\r\n") {
    oldString = withLineEnding(input.old_string, "\n");
    newString = withLineEnding(input.new_string, "\n");
    occurrences = countOccurrences(before, oldString);
  }

  if (occurrences === 0) {
    throw new AgentError("tool/failed", `old_string was not found in "${input.path}".`, {
      details: { path: input.path },
    });
  }
  if (occurrences > 1 && input.replace_all !== true) {
    throw new AgentError(
      "tool/failed",
      `old_string appears ${occurrences} times in "${input.path}". ` +
        "Include more surrounding text, or pass replace_all.",
      { details: { path: input.path, occurrences } },
    );
  }

  // Never String.replace here: it would read `$&` and friends in new_string
  // as replacement patterns, which is silent corruption in a code file.
  return input.replace_all === true
    ? { after: before.split(oldString).join(newString), replacements: occurrences }
    : { after: replaceFirst(before, oldString, newString), replacements: 1 };
}

function replaceFirst(haystack: string, needle: string, replacement: string): string {
  const index = haystack.indexOf(needle);
  return haystack.slice(0, index) + replacement + haystack.slice(index + needle.length);
}

function countOccurrences(haystack: string, needle: string): number {
  let count = 0;
  let index = haystack.indexOf(needle);
  while (index !== -1) {
    count += 1;
    index = haystack.indexOf(needle, index + needle.length);
  }
  return count;
}

function reason(cause: unknown): string {
  return cause instanceof Error ? cause.message : String(cause);
}
