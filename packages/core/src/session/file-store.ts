import { open, mkdir, readdir, readFile, rm, stat, truncate } from "node:fs/promises";
import { join } from "node:path";
import { AgentError } from "../errors";
import {
  type LogStats,
  type SessionRecord,
  type SessionRecordInput,
  decodeLog,
  emptyStats,
  headerOf,
  initialRecords,
  migrate,
  parseRecord,
  planAppend,
  project,
  statsFromCheckpoint,
  statsOf,
  summaryFrom,
} from "./format";
import {
  type CreateSessionInit,
  type Session,
  type SessionSummary,
  createSession,
} from "./session";
import type { SessionStore } from "./store";

/**
 * Sessions as append-only JSONL, one file per session (§5.7).
 *
 * The only module outside `tools/` and `config/` allowed to touch `node:fs`,
 * and nothing portable imports it — a host that cannot reach a filesystem
 * picks a different store and never pulls this file in (§4).
 *
 * Single writer per session is assumed, and the assumption is checked rather
 * than trusted: `append` refuses once the file has grown behind this process's
 * back. Preventing the collision needs a lock — that is a job for a real
 * database, and the port exists so someone can plug one in — but a silent
 * interleave of two conversations is the one outcome worth ruling out.
 *
 * A file opens with the session's first message, not with `create()`: a chat
 * started and left without a word would otherwise leave a log with nothing in
 * it, and `--continue` would pick that over the last real conversation. Until
 * then the records wait in memory, visible to `get` and `records` in this
 * instance and to nothing else (§5.7).
 */

export interface FileSessionStoreOptions {
  /** Directory holding this project's session files; created on first write. */
  dir: string;
  newId?: () => string;
  now?: () => number;
}

const SUFFIX = ".jsonl";

/** Enough to hold the closing checkpoint of any sane append. */
const TAIL_WINDOW = 64 * 1024;

interface Cursor {
  nextSeq: number;
  stats: LogStats;
  /** File size as of the last write this process made or the scan that built it. */
  bytes: number;
}

/** What a session created here has so far, before any of it is on disk. */
interface Unwritten {
  records: SessionRecord[];
  stats: LogStats;
}

function sessionExists(id: string): AgentError {
  return new AgentError("session/exists", `A session with id "${id}" already exists.`, {
    details: { id },
  });
}

/**
 * Ids start with a UTC timestamp so a directory listing sorts chronologically
 * and a human can tell what they are looking at without opening anything.
 */
function timestampId(now: number, random: () => number): string {
  const iso = new Date(now).toISOString();
  const stamp = `${iso.slice(0, 10).replace(/-/g, "")}-${iso.slice(11, 19).replace(/:/g, "")}`;
  const suffix = Math.floor(random() * 36 ** 6)
    .toString(36)
    .padStart(6, "0");
  return `${stamp}-${suffix}`;
}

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
 * Where a session keeps files beside its log — saved tool results, for one
 * (§5.18). One function, so a host and `delete` cannot disagree about it.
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
  lastCheckpoint: Extract<SessionRecord, { type: "checkpoint" }> | null;
}

/**
 * Reads the end of the log instead of all of it.
 *
 * `list()` calls this once per session: parsing four megabytes of history to
 * print a date and a message count is exactly the cost the append-only format
 * exists to avoid.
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
    let lastCheckpoint: Extract<SessionRecord, { type: "checkpoint" }> | null = null;

    for (const line of usable.split("\n")) {
      const lineBytes = Buffer.byteLength(line, "utf8");
      const terminated = completeBytes + lineBytes < size;
      if (!terminated) break;
      completeBytes += lineBytes + 1;

      if (line.trim() === "") continue;
      const record = parseRecord(JSON.parse(line), "in the log tail");
      lastRecord = record;
      if (record.type === "checkpoint") lastCheckpoint = record;
    }

    return { size, completeBytes, lastRecord, lastCheckpoint };
  } finally {
    await handle.close();
  }
}

export function createFileSessionStore(options: FileSessionStoreOptions): SessionStore {
  const now = options.now ?? Date.now;
  const newId = options.newId ?? (() => timestampId(now(), Math.random));
  const cursors = new Map<string, Cursor>();
  // Created here and waiting for a first message. An id is in this map or in
  // `cursors`, never both: the first write moves it across.
  const unwritten = new Map<string, Unwritten>();

  const pathFor = (id: string): string => {
    assertSafeId(id);
    return join(options.dir, `${id}${SUFFIX}`);
  };

  const readRecords = async (id: string): Promise<SessionRecord[] | null> => {
    let text: string;
    try {
      text = await readFile(pathFor(id), "utf8");
    } catch (error) {
      if (isMissing(error)) return null;
      throw error;
    }

    const { records } = decodeLog(text);
    const header = headerOf(records);
    return migrate(records, header.formatVersion);
  };

  /**
   * Where the next record goes, and what the running totals are.
   *
   * Also the repair step: a process killed mid-append leaves a partial line,
   * and appending after it would bury the damage in the middle of the log
   * where nothing tolerates it. Truncating to the last complete line first
   * costs one syscall and keeps every later read simple.
   */
  const cursorFor = async (id: string): Promise<Cursor> => {
    const cached = cursors.get(id);
    if (cached !== undefined) return cached;

    const path = pathFor(id);
    const tail = await scanTail(path);
    if (tail === null || tail.lastRecord === null) {
      throw new AgentError("session/not-found", `No session with id "${id}".`, { details: { id } });
    }

    if (tail.completeBytes < tail.size) await truncate(path, tail.completeBytes);

    const cursor: Cursor = {
      nextSeq: tail.lastRecord.seq + 1,
      stats:
        tail.lastCheckpoint === null
          ? statsOf((await readRecords(id)) ?? [])
          : statsFromCheckpoint(tail.lastCheckpoint),
      // After the repair above, the complete prefix is the whole file.
      bytes: tail.completeBytes,
    };
    cursors.set(id, cursor);
    return cursor;
  };

  /** Returns the bytes written, so the cursor can tell our own growth apart. */
  const write = async (
    path: string,
    records: SessionRecord[],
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
   * The log assumes a single writer, and `--session <id>` makes it easy to break
   * that from a shell. This does not prevent the collision — that needs a lock,
   * and the port exists so a real database can take over — but it turns a silent
   * interleave of two conversations into a loud error the moment this process
   * notices the file grew behind its back.
   */
  const assertSoleWriter = async (id: string, cursor: Cursor): Promise<void> => {
    let size: number;
    try {
      size = (await stat(pathFor(id))).size;
    } catch (error) {
      if (isMissing(error)) return;
      throw error;
    }
    if (size === cursor.bytes) return;

    cursors.delete(id);
    throw new AgentError(
      "session/concurrent-write",
      `Session "${id}" was written by another process. Appending now would interleave two conversations; re-read the session and retry.`,
      { details: { id, expectedBytes: cursor.bytes, actualBytes: size } },
    );
  };

  /** A session's first write: everything it has so far, as a file that must not exist yet. */
  const materialize = async (id: string, records: SessionRecord[], stats: LogStats): Promise<void> => {
    await mkdir(options.dir, { recursive: true });
    let bytes: number;
    try {
      bytes = await write(pathFor(id), records, true);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "EEXIST") throw sessionExists(id);
      throw error;
    }
    unwritten.delete(id);
    cursors.set(id, { nextSeq: (records[records.length - 1]?.seq ?? -1) + 1, stats, bytes });
  };

  // Copied on the way out, the way a read from disk is a fresh parse: a caller
  // mutating what it was handed must not rewrite what is still to be written.
  const pending = (id: string): SessionRecord[] | undefined => {
    const found = unwritten.get(id);
    return found === undefined ? undefined : (structuredClone(found.records) as SessionRecord[]);
  };

  return {
    async create(init: CreateSessionInit = {}): Promise<Session> {
      const session = createSession(newId(), init, now());
      const path = pathFor(session.id);
      // Checked now rather than at the first message, which would report a
      // taken id far from the call that chose it.
      if (unwritten.has(session.id) || (await stat(path).then(() => true, () => false))) {
        throw sessionExists(session.id);
      }

      const plan = planAppend(initialRecords(session), 0, session.createdAt, emptyStats);
      // A history handed in is a conversation already, so it is written now.
      if (session.messages.length > 0) {
        await materialize(session.id, plan.records, plan.stats);
      } else {
        unwritten.set(session.id, { records: plan.records, stats: plan.stats });
      }
      return project(plan.records);
    },

    async get(id: string): Promise<Session | null> {
      const records = pending(id) ?? (await readRecords(id));
      return records === null ? null : project(records);
    },

    async records(id: string): Promise<SessionRecord[] | null> {
      return pending(id) ?? readRecords(id);
    },

    async append(id: string, records: readonly SessionRecordInput[]): Promise<void> {
      const waiting = unwritten.get(id);
      if (waiting !== undefined) {
        const nextSeq = (waiting.records[waiting.records.length - 1]?.seq ?? -1) + 1;
        const plan = planAppend(records, nextSeq, now(), waiting.stats);
        const all = [...waiting.records, ...plan.records];
        // A title or a model change is not a conversation; they wait with the
        // header for the first message, as pi's session file does.
        if (all.some((record) => record.type === "message")) {
          await materialize(id, all, plan.stats);
        } else {
          unwritten.set(id, { records: all, stats: plan.stats });
        }
        return;
      }

      const cursor = await cursorFor(id);
      await assertSoleWriter(id, cursor);
      const plan = planAppend(records, cursor.nextSeq, now(), cursor.stats);
      const bytes = await write(pathFor(id), plan.records, false);
      cursors.set(id, {
        nextSeq: cursor.nextSeq + plan.records.length,
        stats: plan.stats,
        bytes: cursor.bytes + bytes,
      });
    },

    async list(limit?: number): Promise<SessionSummary[]> {
      let names: string[];
      try {
        names = await readdir(options.dir);
      } catch (error) {
        if (isMissing(error)) return [];
        throw error;
      }

      const summaries: SessionSummary[] = [];
      for (const name of names) {
        if (!name.endsWith(SUFFIX)) continue;
        const id = name.slice(0, -SUFFIX.length);
        const summary = await summarizeFile(pathFor(id));
        if (summary !== null) summaries.push(summary);
      }

      summaries.sort((left, right) => right.updatedAt - left.updatedAt);
      return limit === undefined ? summaries : summaries.slice(0, limit);
    },

    async delete(id: string): Promise<boolean> {
      if (unwritten.delete(id)) return true;
      try {
        await rm(pathFor(id));
        cursors.delete(id);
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

/** Header from the front of the file, totals from the checkpoint at the back. */
async function summarizeFile(path: string): Promise<SessionSummary | null> {
  let handle;
  try {
    handle = await open(path, "r");
  } catch (error) {
    if (isMissing(error)) return null;
    throw error;
  }

  let head: string;
  try {
    const buffer = Buffer.alloc(Math.min((await handle.stat()).size, TAIL_WINDOW));
    if (buffer.length > 0) await handle.read(buffer, 0, buffer.length, 0);
    head = buffer.toString("utf8");
  } finally {
    await handle.close();
  }

  const firstLine = head.split("\n")[0] ?? "";
  if (firstLine.trim() === "") return null;

  const header = headerOf([parseRecord(JSON.parse(firstLine), "in the log header")]);
  const tail = await scanTail(path);

  // The checkpoint is a `LogStats` written down, so the summary is built from
  // it by the same function the memory store uses (§5.7).
  return summaryFrom(
    header,
    tail?.lastRecord?.ts ?? header.ts,
    statsFromCheckpoint(tail?.lastCheckpoint),
  );
}
