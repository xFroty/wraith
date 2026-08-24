import { open, mkdir, readdir, readFile, rm, truncate } from "node:fs/promises";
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
  statsOf,
} from "./format";
import { type CreateSessionInit, type Session, type SessionSummary, createSession } from "./session";
import type { SessionStore } from "./store";

/**
 * Sessions as append-only JSONL, one file per session (§5.7).
 *
 * The only module outside `tools/` and `config/` allowed to touch `node:fs`,
 * and nothing portable imports it — a host that cannot reach a filesystem
 * picks a different store and never pulls this file in (§4).
 *
 * Single writer per session is assumed. Two processes appending to one session
 * file would interleave records; that is a job for a real database, and the
 * port exists so someone can plug one in.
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
          : { messages: tail.lastCheckpoint.messages, usage: tail.lastCheckpoint.usage },
    };
    cursors.set(id, cursor);
    return cursor;
  };

  const write = async (path: string, records: SessionRecord[], create: boolean): Promise<void> => {
    const payload = `${records.map((record) => JSON.stringify(record)).join("\n")}\n`;
    const handle = await open(path, create ? "wx" : "a");
    try {
      await handle.write(payload);
    } finally {
      await handle.close();
    }
  };

  return {
    async create(init: CreateSessionInit = {}): Promise<Session> {
      await mkdir(options.dir, { recursive: true });
      const session = createSession(newId(), init, now());
      const plan = planAppend(initialRecords(session), 0, session.createdAt, emptyStats);

      try {
        await write(pathFor(session.id), plan.records, true);
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === "EEXIST") {
          throw new AgentError(
            "session/exists",
            `A session with id "${session.id}" already exists.`,
            { details: { id: session.id } },
          );
        }
        throw error;
      }

      cursors.set(session.id, {
        nextSeq: plan.records.length,
        stats: plan.stats,
      });
      return project(plan.records);
    },

    async get(id: string): Promise<Session | null> {
      const records = await readRecords(id);
      return records === null ? null : project(records);
    },

    async records(id: string): Promise<SessionRecord[] | null> {
      return readRecords(id);
    },

    async append(id: string, records: readonly SessionRecordInput[]): Promise<void> {
      const cursor = await cursorFor(id);
      const plan = planAppend(records, cursor.nextSeq, now(), cursor.stats);
      await write(pathFor(id), plan.records, false);
      cursors.set(id, { nextSeq: cursor.nextSeq + plan.records.length, stats: plan.stats });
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
      try {
        await rm(pathFor(id));
        cursors.delete(id);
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

  return {
    id: header.id,
    createdAt: header.createdAt,
    updatedAt: tail?.lastRecord?.ts ?? header.ts,
    messageCount: tail?.lastCheckpoint?.messages ?? 0,
  };
}
