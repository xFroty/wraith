import { Buffer } from "node:buffer";
import { open } from "node:fs/promises";
import { z } from "zod";
import { AgentError } from "../../errors";
import { defineTool } from "../define";
import { resolveInWorkspace, workspaceRelative } from "../../paths";

/**
 * Reading is where a coding agent spends most of its calls, so the limits are
 * part of the contract rather than an afterthought: a 40 MB log must not become
 * a 40 MB prompt, and the model has to be *told* when it got a slice, otherwise
 * it will happily reason about a file it only half saw.
 */

const MAX_BYTES = 512 * 1024;
const MAX_LINES = 2_000;
const MAX_LINE_LENGTH = 2_000;
const BINARY_PROBE_BYTES = 8_192;

export const readFileTool = defineTool({
  name: "read_file",
  description:
    "Read a UTF-8 text file from the workspace. Returns at most 2000 lines; " +
    "use `offset` (1-based line number) and `limit` to page through a longer " +
    "file. When `truncated` is true the content is incomplete.",
  danger: "read",
  inputSchema: z.object({
    path: z.string().min(1).describe("Path to the file, relative to the workspace root."),
    offset: z.number().int().min(1).optional().describe("First line to return, 1-based."),
    limit: z.number().int().min(1).max(MAX_LINES).optional().describe("How many lines to return."),
  }),
  resources: (input) => ({ paths: [input.path] }),
  // No `describe`: the path is already declared to the permission policy, and
  // the default line is built from that. Deliberately left as the one built-in
  // proving that fallback works (§5.4).
  execute: async (input, context) => {
    const absolute = resolveInWorkspace(context.cwd, input.path);
    const handle = await open(absolute, "r").catch((cause: unknown) => {
      throw new AgentError("tool/failed", `Cannot read "${input.path}": ${reason(cause)}`, {
        cause,
        details: { path: input.path },
      });
    });

    try {
      const stat = await handle.stat();
      if (stat.isDirectory()) {
        throw new AgentError("tool/failed", `"${input.path}" is a directory, not a file.`, {
          details: { path: input.path },
        });
      }

      const wanted = Math.min(stat.size, MAX_BYTES);
      const buffer = Buffer.alloc(wanted);
      await handle.read(buffer, 0, wanted, 0);

      if (looksBinary(buffer)) {
        throw new AgentError("tool/binary-file", `"${input.path}" is a binary file.`, {
          details: { path: input.path, bytes: stat.size },
        });
      }

      const bytesTruncated = stat.size > wanted;
      const lines = buffer.toString("utf8").split("\n");
      if (bytesTruncated) {
        // A cut in the middle of a line would look like real content otherwise.
        lines.pop();
      } else if (lines.length > 1 && lines.at(-1) === "") {
        // A trailing newline is a terminator, not an empty last line: counting
        // it would tell the model a one-line file has two lines.
        lines.pop();
      }

      const startLine = input.offset ?? 1;
      const limit = input.limit ?? MAX_LINES;
      const slice = lines.slice(startLine - 1, startLine - 1 + limit);

      return {
        path: workspaceRelative(context.cwd, absolute),
        content: slice.map(clampLine).join("\n"),
        startLine,
        lineCount: slice.length,
        totalLines: bytesTruncated ? null : lines.length,
        truncated: bytesTruncated || startLine - 1 + slice.length < lines.length,
      };
    } finally {
      await handle.close();
    }
  },
  describeResult: (output) =>
    `${String(output.lineCount)} lines${output.truncated ? ", truncated" : ""}`,
});

function clampLine(line: string): string {
  return line.length <= MAX_LINE_LENGTH ? line : `${line.slice(0, MAX_LINE_LENGTH)}… [line truncated]`;
}

/** A NUL byte early in the file is the same signal `grep` and `git` use. */
function looksBinary(buffer: Buffer): boolean {
  return buffer.subarray(0, BINARY_PROBE_BYTES).includes(0);
}

function reason(cause: unknown): string {
  return cause instanceof Error ? cause.message : String(cause);
}
