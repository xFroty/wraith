import { Buffer } from "node:buffer";
import { open, type FileHandle } from "node:fs/promises";
import { StringDecoder } from "node:string_decoder";
import { z } from "zod";
import { AgentError } from "../../errors";
import { defineTool } from "../define";
import { resolveInWorkspace, workspaceRelative } from "../../paths";

/**
 * Reading is where a coding agent spends most of its calls, so the limits are
 * part of the contract rather than an afterthought: a 40 MB log must not become
 * a 40 MB prompt, and the model has to be *told* when it got a slice, otherwise
 * it will happily reason about a file it only half saw.
 *
 * The window follows `offset` rather than sitting at the start of the file. It
 * used to read the first 512 KB and slice lines out of that, so `offset` past
 * the byte cap answered with nothing at all — no error, no line count, and the
 * description promising you could page through a longer file.
 */

/** Cap on what one call returns, not on how far into a file it may look (§7.3). */
const MAX_BYTES = 50 * 1024;
/** Up to this size the scan goes on to the end, so `totalLines` is exact. */
const COUNT_TO_END_BYTES = 512 * 1024;
const MAX_LINES = 2_000;
const MAX_LINE_LENGTH = 2_000;
const BINARY_PROBE_BYTES = 8_192;
const CHUNK_BYTES = 64 * 1024;

export const readFileTool = defineTool({
  name: "read_file",
  description:
    `Read a UTF-8 text file from the workspace. Returns at most ${String(MAX_LINES)} lines ` +
    `or ${String(MAX_BYTES / 1024)} KB, each line prefixed with its number and a tab; ` +
    "the prefix is not part of the file. If you know which part you need (grep gives " +
    "line numbers), read only that part with `offset` (1-based line number) and `limit`. " +
    "When more of the file is left, `notice` says which `offset` continues it.",
  danger: "read",
  inputSchema: z.object({
    path: z.string().min(1).describe("Path to the file, relative to the workspace root."),
    offset: z.number().int().min(1).optional().describe("First line to return, 1-based."),
    limit: z.number().int().min(1).max(MAX_LINES).optional().describe("How many lines to return."),
  }),
  resources: (input) => ({ paths: [input.path] }),
  describe: (input) => {
    if (input.limit === undefined) {
      return input.offset === undefined ? input.path : `${input.path}, from line ${String(input.offset)}`;
    }
    const from = input.offset ?? 1;
    return `${input.path}, lines ${String(from)}-${String(from + input.limit - 1)}`;
  },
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

      const probe = Buffer.alloc(Math.min(stat.size, BINARY_PROBE_BYTES));
      await handle.read(probe, 0, probe.length, 0);
      if (probe.includes(0)) {
        // A NUL byte early in the file is the same signal `grep` and `git` use.
        throw new AgentError("tool/binary-file", `"${input.path}" is a binary file.`, {
          details: { path: input.path, bytes: stat.size },
        });
      }

      const startLine = input.offset ?? 1;
      const limit = input.limit ?? MAX_LINES;
      const slice = await readSlice(handle, {
        startLine,
        limit,
        // Counting on to the end costs a scan, so only a file small enough for
        // that to be cheap gets one. Bigger ones answer `null`, which is what
        // "we did not look that far" has always meant here.
        countToEnd: stat.size <= COUNT_TO_END_BYTES,
      });

      // The first line of a window always fits the byte cap, so an empty slice
      // past line 1 means the file ended before it — and the scan counted it all.
      if (slice.lines.length === 0 && startLine > 1) {
        throw new AgentError(
          "tool/failed",
          `Offset ${String(startLine)} is beyond the end of "${input.path}" (${String(slice.totalLines)} lines).`,
          { details: { path: input.path, totalLines: slice.totalLines } },
        );
      }

      const end = startLine + slice.lines.length - 1;
      const of = slice.totalLines === null ? "" : ` of ${String(slice.totalLines)}`;
      const notice = slice.truncated
        ? `Showing lines ${String(startLine)}-${String(end)}${of}. Use offset=${String(end + 1)} to continue.`
        : undefined;

      return {
        path: workspaceRelative(context.cwd, absolute),
        content: slice.lines.map((line, index) => `${String(startLine + index)}\t${line}`).join("\n"),
        startLine,
        lineCount: slice.lines.length,
        totalLines: slice.totalLines,
        truncated: slice.truncated,
        notice,
      };
    } finally {
      await handle.close();
    }
  },
  // Not "truncated": a window the model asked for is not a cut, and the screen
  // read it as one.
  describeResult: (output) =>
    output.totalLines === null || output.totalLines === output.lineCount
      ? `${String(output.lineCount)} ${output.lineCount === 1 ? "line" : "lines"}`
      : `${String(output.lineCount)} of ${String(output.totalLines)} lines`,
});

interface SliceRequest {
  startLine: number;
  limit: number;
  /** Keep counting lines after the slice is full, for an exact `totalLines`. */
  countToEnd: boolean;
}

interface Slice {
  lines: string[];
  /** Known only when the scan reached the end of the file. */
  totalLines: number | null;
  truncated: boolean;
}

/**
 * Walks the file counting newlines, keeps the lines that fall in the window.
 *
 * Chunked so a 40 MB file costs 64 KB of memory, and decoded through
 * `StringDecoder` because a chunk boundary lands in the middle of a multi-byte
 * character often enough to matter.
 */
async function readSlice(handle: FileHandle, request: SliceRequest): Promise<Slice> {
  const decoder = new StringDecoder("utf8");
  const chunk = Buffer.alloc(CHUNK_BYTES);
  const lines: string[] = [];

  let position = 0;
  let lineNumber = 0;
  let bytes = 0;
  let current = "";
  let cut = false;
  let full = false;

  // An over-long line is clamped as it arrives rather than after: a minified
  // bundle is one line, and holding it whole would undo the chunking.
  const keep = (text: string): void => {
    if (text === "") return;
    const room = MAX_LINE_LENGTH - current.length;
    if (room <= 0) {
      cut = true;
      return;
    }
    current += text.slice(0, room);
    if (text.length > room) cut = true;
  };

  const endLine = (): void => {
    lineNumber += 1;
    const line = cut ? `${current}… [line truncated]` : current;
    current = "";
    cut = false;

    if (full || lineNumber < request.startLine) return;
    if (lines.length >= request.limit || bytes + line.length > MAX_BYTES) {
      full = true;
      return;
    }
    lines.push(line);
    bytes += line.length + 1;
  };

  for (;;) {
    const { bytesRead } = await handle.read(chunk, 0, CHUNK_BYTES, position);
    if (bytesRead === 0) break;
    position += bytesRead;

    const text = decoder.write(chunk.subarray(0, bytesRead));
    let from = 0;
    for (;;) {
      const newline = text.indexOf("\n", from);
      if (newline === -1) {
        keep(text.slice(from));
        break;
      }
      keep(text.slice(from, newline));
      endLine();
      if (full && !request.countToEnd) return { lines, totalLines: null, truncated: true };
      from = newline + 1;
    }
  }

  keep(decoder.end());
  // A file that does not end in a newline still has a last line; one that does
  // has a terminator, not an empty line after it.
  if (current !== "" || cut) endLine();

  return {
    lines,
    totalLines: lineNumber,
    truncated: request.startLine - 1 + lines.length < lineNumber,
  };
}

function reason(cause: unknown): string {
  return cause instanceof Error ? cause.message : String(cause);
}
