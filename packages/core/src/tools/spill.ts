import { Buffer } from "node:buffer";
import { closeSync, mkdirSync, openSync, rmSync, writeSync } from "node:fs";
import { join } from "node:path";
import { toPosix } from "../paths";
import { formatBytes } from "../units";
import type { ToolContext } from "./define";

/**
 * A file for the part of a result that is too big to return.
 *
 * The tool calls this, not the registry: a result is an object here, and only
 * the tool knows which field outgrew it.
 */

/** `yes` for two minutes is gigabytes; past this the file stops growing. */
export const SPILL_LIMIT_BYTES = 32 * 1024 * 1024;

export interface SpilledFile {
  /** Absolute, forward slashes: the same string works in `read_file` and in bash. */
  path: string;
  bytes: number;
  /** The file itself was cut, at the limit. */
  capped: boolean;
}

export interface Spill {
  write(chunk: Uint8Array | string): void;
  /** What was kept. Nothing when nothing was written, or when the disk refused. */
  close(): SpilledFile | undefined;
}

export interface SpillOptions {
  limitBytes?: number;
  /** The unique part of the file name. Injected so a test can predict it. */
  newName?: () => string;
  /** Without the dot. Absent: `txt`. */
  extension?: string;
}

/** Absent when the host gave nowhere to keep results — the caller cuts in place. */
export function openSpill(
  context: Pick<ToolContext, "resultsDir">,
  tool: string,
  options: SpillOptions = {},
): Spill | undefined {
  const dir = context.resultsDir;
  if (dir === undefined) return undefined;

  const limit = options.limitBytes ?? SPILL_LIMIT_BYTES;
  // Our own name, never the call id: that one comes from the model's provider.
  const extension = (options.extension ?? "txt").replace(/[^a-zA-Z0-9]+/g, "");
  const name = `${tool.replace(/[^a-zA-Z0-9_-]+/g, "_")}-${(options.newName ?? uniqueName)()}.${extension}`;
  const file = join(dir, name);

  let descriptor: number | undefined;
  let opened = false;
  let bytes = 0;
  let capped = false;
  let failed = false;

  return {
    write(chunk) {
      if (failed) return;
      const data = typeof chunk === "string" ? Buffer.from(chunk, "utf8") : chunk;
      if (data.length === 0) return;

      const room = limit - bytes;
      if (room <= 0) {
        capped = true;
        return;
      }
      const part = data.length > room ? data.subarray(0, room) : data;
      if (part.length < data.length) capped = true;

      try {
        // Opened by the first byte, so a result that fit leaves no empty file.
        if (descriptor === undefined) {
          mkdirSync(dir, { recursive: true });
          descriptor = openSync(file, "w");
          opened = true;
        }
        writeSync(descriptor, part);
        bytes += part.length;
      } catch {
        // A full disk costs the saved copy, never the call.
        failed = true;
      }
    },

    close() {
      if (descriptor !== undefined) {
        try {
          closeSync(descriptor);
        } catch {
          failed = true;
        }
        descriptor = undefined;
      }

      if (failed) {
        // Only a file that was made: removing one behind a blocked directory throws on Linux.
        if (opened) rmSync(file, { force: true });
        return undefined;
      }
      return bytes === 0 ? undefined : { path: toPosix(file), bytes, capped };
    },
  };
}

/**
 * The start of a text, for a result whose beginning matters more than its end:
 * a page, a report. Cut on a line, so the saved file's line numbers carry on.
 */
export function headOf(text: string, limitBytes: number): { head: string; lines: number | undefined } {
  const cut = new TextDecoder().decode(Buffer.from(text, "utf8").subarray(0, limitBytes));
  const newline = cut.lastIndexOf("\n");
  // One endless line: there is no line to cut on, only a character.
  if (newline <= 0) return { head: cut.replace(/�+$/, ""), lines: undefined };
  const head = cut.slice(0, newline);
  return { head, lines: head.split("\n").length };
}

function uniqueName(): string {
  return `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`;
}

export { formatBytes };
