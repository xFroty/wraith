import { mkdir, readFile, stat, writeFile } from "node:fs/promises";
import { dirname } from "node:path";
import { z } from "zod";
import { AgentError } from "../../errors";
import { defineTool } from "../define";
import { resolveInWorkspace, workspaceRelative } from "../../paths";

/** Above this the old file is not read just to draw a diff of it. */
const DIFF_SOURCE_LIMIT = 1024 * 1024;

export const writeFileTool = defineTool({
  name: "write_file",
  description:
    "Write a UTF-8 text file, replacing it if it exists and creating parent " +
    "directories as needed. To change part of an existing file prefer " +
    "edit_file, which cannot lose content you have not read.",
  danger: "write",
  inputSchema: z.object({
    path: z.string().min(1).describe("Path to the file, relative to the workspace root."),
    content: z.string().describe("Full contents of the file."),
  }),
  resources: (input) => ({ paths: [input.path] }),
  // The path, never the content: this line reaches the screen and the event
  // stream, and a tool that puts a file body there puts it in both (§5.4).
  describe: (input) => input.path,
  preview: async (input, context) => {
    const absolute = resolveInWorkspace(context.cwd, input.path);
    const previous = await previousOf(absolute);
    if (previous.text === undefined) return undefined;
    return {
      path: workspaceRelative(context.cwd, absolute),
      before: previous.text,
      after: input.content,
    };
  },
  execute: async (input, context) => {
    const absolute = resolveInWorkspace(context.cwd, input.path);
    const previous = await previousOf(absolute);

    await mkdir(dirname(absolute), { recursive: true });
    await writeFile(absolute, input.content, "utf8").catch((cause: unknown) => {
      throw new AgentError("tool/failed", `Cannot write "${input.path}": ${reason(cause)}`, {
        cause,
        details: { path: input.path },
      });
    });

    const path = workspaceRelative(context.cwd, absolute);
    if (previous.text !== undefined) {
      context.showChange({ path, before: previous.text, after: input.content });
    }
    return { path, lines: countLines(input.content), created: !previous.existed };
  },
  describeResult: (output) => {
    // Logs written before lines were counted carry `bytes`, and reading a field
    // that is not there would print "undefined lines".
    const size =
      "lines" in output
        ? `${String(output.lines)} ${output.lines === 1 ? "line" : "lines"}`
        : `${String((output as { bytes?: unknown }).bytes)} bytes`;
    return `${output.created ? "created" : "written"}, ${size}`;
  },
});

/** The file as it was: absent, too big to be worth a diff, or its text. */
async function previousOf(path: string): Promise<{ existed: boolean; text?: string }> {
  try {
    const info = await stat(path);
    if (!info.isFile() || info.size > DIFF_SOURCE_LIMIT) return { existed: true };
    return { existed: true, text: await readFile(path, "utf8") };
  } catch {
    return { existed: false, text: "" };
  }
}

/** The rule `read_file` counts by: a trailing newline ends a line, it does not start one. */
function countLines(text: string): number {
  if (text === "") return 0;
  const lines = text.split("\n").length;
  return text.endsWith("\n") ? lines - 1 : lines;
}

function reason(cause: unknown): string {
  return cause instanceof Error ? cause.message : String(cause);
}
