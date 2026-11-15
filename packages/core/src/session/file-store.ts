import { open, mkdir, readdir, readFile, rm, stat, truncate } from "node:fs/promises";
import { join } from "node:path";
import { AgentError } from "../errors";
import { type SessionBackend, type SessionEnds, sessionExists, sessionNotFound } from "./backend";
import { type SessionRecord, decodeLog, parseRecord } from "./format";
import { type SessionStore, createSessionStore } from "./store";

/**
 * Sessions as append-only JSONL, one file per session. Only this module outside
 * `tools/` and `config/` may use `node:fs`; portable code must not import it.
 *
 * `append` throws `session/concurrent-write` when the file grew behind this
 * process's back. No lock: a second writer is detected, not prevented.
 */

export interface FileSessionBackendOptions {
  /** Directory holding this project's session files; created on first write. */
  dir: string;
}

export interface FileSessionStoreOptions extends FileSessionBackendOptions {
  newId?: () => string;
  now?: () => number;
}

const SUFFIX = ".jsonl";

/** Enough to hold the closing checkpoint of any sane append. */
const TAIL_WINDOW = 64 * 1024;

function isMissing(error: unknown): boolean {
  return (error as NodeJS.ErrnoException | undefined)?.code === "ENOENT";
}

/** Ids become file names, so anything that could climb the tree is refused. */
function assertSafeId(id: string): void {
  if (id === "" || /[\\/]/.test(id) || id === "." || id === "..") {
    throw new AgentError("session/not-found", `"${id}" is not a usable session id.`, {
      details: { id },
    });
  }
}

/**
 * Where a session keeps files beside its log, such as saved tool results. A
 * host and `delete` both use this path, so they cannot disagree about it.
 */
export function sessionSideDir(dir: string, id: string): string {
  assertSafeId(id);
  return join(dir, id);
}

interface TailScan {
  size: number;
  /** Byte offset just past the last complete line. */
  completeBytes: number;
  lastRecord: SessionRecord | null;
}

/**
 * Reads the end of the log instead of all of it. A listing calls this once per
 * session, so it does not parse whole logs.
 */
async function scanTail(path: string): Promise<TailScan | null> {
  let handle;
  try {
    handle = await open(path, "r");
  } catch (error) {
    if (isMissing(error)) return null;
    throw error;
  }

  try {
    const { size } = await handle.stat();
    const start = Math.max(0, size - TAIL_WINDOW);
    const buffer = Buffer.alloc(size - start);
    if (buffer.length > 0) await handle.read(buffer, 0, buffer.length, start);

    // A window that does not start at the file start opens mid-record; the
    // first newline is where usable data begins.
    const text = buffer.toString("utf8");
    const usable = start === 0 ? text : text.slice(text.indexOf("\n") + 1);
    const usableStart = size - Buffer.byteLength(usable, "utf8");

    let completeBytes = usableStart;
    let lastRecord: SessionRecord | null = null;

    for (const line of usable.split("\n")) {
      const lineBytes = Buffer.byteLength(line, "utf8");
      const terminated = completeBytes + lineBytes < size;
      if (!terminated) break;
      completeBytes += lineBytes + 1;

      if (line.trim() === "") continue;
      lastRecord = parseRecord(JSON.parse(line), "in the log tail");
    }

    return { size, completeBytes, lastRecord };
  } finally {
    await handle.close();
  }
}

/** The header from the front of the file, the last complete record from the back. */
async function readEnds(path: string): Promise<SessionEnds | null> {
  const tail = await scanTail(path);
  // No complete line at all: a file cut off inside its header holds no session.
  if (tail === null || tail.lastRecord === null) return null;

  const handle = await open(path, "r");
  let head: string;
  try {
    const buffer = Buffer.alloc(Math.min(tail.size, TAIL_WINDOW));
    if (buffer.length > 0) await handle.read(buffer, 0, buffer.length, 0);
    head = buffer.toString("utf8");
  } finally {
    await handle.close();
  }

  const firstLine = head.split("\n")[0] ?? "";
  if (firstLine.trim() === "") return null;
  return { first: parseRecord(JSON.parse(firstLine), "in the log header"), last: tail.lastRecord };
}

export function createFileSessionBackend(options: FileSessionBackendOptions): SessionBackend {
  // File size as of the last write this process made or the scan before its first.
  const sizes = new Map<string, number>();

  const pathFor = (id: string): string => {
    assertSafeId(id);
    return join(options.dir, `${id}${SUFFIX}`);
  };

  /**
   * Truncates a partial last line, which a killed append leaves, before any
   * write: appending after it would bury the damage mid-log, where nothing
   * tolerates it.
   */
  const sizeFor = async (id: string): Promise<number> => {
    const cached = sizes.get(id);
    if (cached !== undefined) return cached;

    const path = pathFor(id);
    const tail = await scanTail(path);
    if (tail === null || tail.lastRecord === null) throw sessionNotFound(id);
    if (tail.completeBytes < tail.size) await truncate(path, tail.completeBytes);

    // After the repair above, the complete prefix is the whole file.
    sizes.set(id, tail.completeBytes);
    return tail.completeBytes;
  };

  /** Returns the bytes written, so the next append can tell our own growth apart. */
  const write = async (
    path: string,
    records: readonly SessionRecord[],
    create: boolean,
  ): Promise<number> => {
    const payload = `${records.map((record) => JSON.stringify(record)).join("\n")}\n`;
    const handle = await open(path, create ? "wx" : "a");
    try {
      await handle.write(payload);
      return Buffer.byteLength(payload, "utf8");
    } finally {
      await handle.close();
    }
  };

  /**
   * Throws `session/concurrent-write` when the file is not the size it had
   * after this process's last write or scan.
   */
  const assertSoleWriter = async (id: string, expected: number): Promise<void> => {
    let size: number;
    try {
      size = (await stat(pathFor(id))).size;
    } catch (error) {
      if (isMissing(error)) return;
      throw error;
    }
    if (size === expected) return;

    sizes.delete(id);
    throw new AgentError(
      "session/concurrent-write",
      `Session "${id}" was written by another process. Appending now would interleave two conversations; re-read the session and retry.`,
      { details: { id, expectedBytes: expected, actualBytes: size } },
    );
  };

  return {
    async create(id: string, records: readonly SessionRecord[]): Promise<void> {
      await mkdir(options.dir, { recursive: true });
      try {
        sizes.set(id, await write(pathFor(id), records, true));
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === "EEXIST") throw sessionExists(id);
        throw error;
      }
    },

    async append(id: string, records: readonly SessionRecord[]): Promise<void> {
      const expected = await sizeFor(id);
      await assertSoleWriter(id, expected);
      sizes.set(id, expected + (await write(pathFor(id), records, false)));
    },

    async read(id: string): Promise<SessionRecord[] | null> {
      let text: string;
      try {
        text = await readFile(pathFor(id), "utf8");
      } catch (error) {
        if (isMissing(error)) return null;
        throw error;
      }
      return decodeLog(text).records;
    },

    async ends(id: string): Promise<SessionEnds | null> {
      return readEnds(pathFor(id));
    },

    async list(): Promise<SessionEnds[]> {
      let names: string[];
      try {
        names = await readdir(options.dir);
      } catch (error) {
        if (isMissing(error)) return [];
        throw error;
      }

      const all: SessionEnds[] = [];
      for (const name of names) {
        if (!name.endsWith(SUFFIX)) continue;
        const ends = await readEnds(pathFor(name.slice(0, -SUFFIX.length)));
        if (ends !== null) all.push(ends);
      }
      return all;
    },

    async delete(id: string): Promise<boolean> {
      try {
        await rm(pathFor(id));
        sizes.delete(id);
        // What the log points at goes with it; left behind, nothing would ever find it.
        await rm(sessionSideDir(options.dir, id), { recursive: true, force: true });
        return true;
      } catch (error) {
        if (isMissing(error)) return false;
        throw error;
      }
    },
  };
}

/**
 * Where the agents a session started keep their own logs: a folder beside its
 * log. Listing a store reads only the top of its directory, so they never
 * appear among sessions, and deleting the session takes them along.
 */
export function subagentSessionStore(
  options: FileSessionStoreOptions & { parentId: string },
): SessionStore {
  const { parentId, ...rest } = options;
  return createFileSessionStore({ ...rest, dir: join(sessionSideDir(options.dir, parentId), "subagents") });
}

/**
 * A file is created with a session's first message, not by `create()`, so a
 * chat left without a word leaves no empty log for `--continue` to pick.
 */
export function createFileSessionStore(options: FileSessionStoreOptions): SessionStore {
  return createSessionStore(createFileSessionBackend({ dir: options.dir }), {
    ...(options.newId === undefined ? {} : { newId: options.newId }),
    ...(options.now === undefined ? {} : { now: options.now }),
    deferUntilFirstMessage: true,
  });
}
