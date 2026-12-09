import { type SessionBackend, type SessionEnds, sessionExists, sessionNotFound } from "./backend";
import {
  type LogStats,
  type SessionRecord,
  type SessionRecordInput,
  emptyStats,
  headerOf,
  initialRecords,
  migrate,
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

/**
 * A port: the loop never knows which store it talks to.
 *
 * Writing is `append` only. A `save(session)` beside it would be a second write
 * path, and the two would eventually disagree.
 *
 * `createSessionStore` is the implementation; what differs between a file, a
 * database and memory is the `SessionBackend` under it.
 */
export interface SessionStore {
  create(init?: CreateSessionInit): Promise<Session>;
  /** The session as the model should see it: compaction already applied. */
  get(id: string): Promise<Session | null>;
  /** The raw log, for tooling that shows what actually happened. */
  records(id: string): Promise<SessionRecord[] | null>;
  append(id: string, records: readonly SessionRecordInput[]): Promise<void>;
  /** Sessions with no `parent`: an agent's session is reached through its parent's id. */
  list(limit?: number): Promise<SessionSummary[]>;
  /** Also every session started under this one. */
  delete(id: string): Promise<boolean>;
}

export interface SessionStoreOptions {
  newId?: () => string;
  now?: () => number;
  /**
   * Keep a session in this instance until its first message, so one nobody
   * wrote in leaves nothing behind. Off, a session is kept from `create()`,
   * which a server that hands out an id before the first message needs.
   */
  deferUntilFirstMessage?: boolean;
}

/** Where the next record goes, and the totals its checkpoint continues from. */
interface Cursor {
  nextSeq: number;
  stats: LogStats;
}

/** What a deferred session has so far, before any of it reached the backend. */
interface Unwritten {
  records: SessionRecord[];
  stats: LogStats;
}

/**
 * Ids start with a UTC timestamp so a listing sorts chronologically and a
 * human can tell what they are looking at without opening anything.
 */
function timestampId(now: number, random: () => number): string {
  const iso = new Date(now).toISOString();
  const stamp = `${iso.slice(0, 10).replace(/-/g, "")}-${iso.slice(11, 19).replace(/:/g, "")}`;
  const suffix = Math.floor(random() * 36 ** 6)
    .toString(36)
    .padStart(6, "0");
  return `${stamp}-${suffix}`;
}

/**
 * Everything about a session log that does not depend on where it is kept:
 * the header, `seq`, the time of undated records, running totals, the closing
 * checkpoint, migrations and the projection.
 */
export function createSessionStore(
  backend: SessionBackend,
  options: SessionStoreOptions = {},
): SessionStore {
  const now = options.now ?? Date.now;
  const newId = options.newId ?? (() => timestampId(now(), Math.random));
  const defer = options.deferUntilFirstMessage === true;
  const cursors = new Map<string, Cursor>();
  // An id is here or in the backend, never both: the first message moves it across.
  const unwritten = new Map<string, Unwritten>();
  const queues = new Map<string, Promise<void>>();

  const stored = async (id: string): Promise<SessionRecord[] | null> => {
    const records = await backend.read(id);
    return records === null ? null : migrate(records, headerOf(records).formatVersion);
  };

  // A log cut off before its checkpoint has totals nobody wrote down; replay it.
  const statsAfter = async (id: string, last: SessionRecord): Promise<LogStats> =>
    last.type === "checkpoint" ? statsFromCheckpoint(last) : statsOf((await stored(id)) ?? []);

  const cursorFor = async (id: string): Promise<Cursor> => {
    const cached = cursors.get(id);
    if (cached !== undefined) return cached;

    const ends = await backend.ends(id);
    if (ends === null) throw sessionNotFound(id);
    const cursor = { nextSeq: ends.last.seq + 1, stats: await statsAfter(id, ends.last) };
    cursors.set(id, cursor);
    return cursor;
  };

  // Two appends at once would read one cursor and take the same `seq`.
  const inOrder = (id: string, task: () => Promise<void>): Promise<void> => {
    const next = (queues.get(id) ?? Promise.resolve()).then(task);
    // A failed write still frees the queue; its caller gets the error from `next`.
    const settled = next.then(
      () => undefined,
      () => undefined,
    );
    queues.set(id, settled);
    void settled.then(() => {
      if (queues.get(id) === settled) queues.delete(id);
    });
    return next;
  };

  const persist = async (id: string, records: SessionRecord[], stats: LogStats): Promise<void> => {
    await backend.create(id, records);
    unwritten.delete(id);
    cursors.set(id, { nextSeq: (records[records.length - 1]?.seq ?? -1) + 1, stats });
  };

  // Copied on the way out: a caller mutating what it was handed must not
  // rewrite what is still to be written.
  const pending = (id: string): SessionRecord[] | undefined => {
    const found = unwritten.get(id);
    return found === undefined ? undefined : (structuredClone(found.records) as SessionRecord[]);
  };

  return {
    async create(init: CreateSessionInit = {}): Promise<Session> {
      const session = createSession(newId(), init, now());
      if (unwritten.has(session.id)) throw sessionExists(session.id);

      const plan = planAppend(initialRecords(session), 0, session.createdAt, emptyStats);
      // A history handed in is a conversation already, so it is kept now.
      if (!defer || session.messages.length > 0) {
        await persist(session.id, plan.records, plan.stats);
        return project(plan.records);
      }

      // Checked now rather than at the first message, which would report a
      // taken id far from the call that chose it.
      if ((await backend.ends(session.id)) !== null) throw sessionExists(session.id);
      unwritten.set(session.id, { records: plan.records, stats: plan.stats });
      return project(plan.records);
    },

    async get(id: string): Promise<Session | null> {
      const records = pending(id) ?? (await stored(id));
      return records === null ? null : project(records);
    },

    async records(id: string): Promise<SessionRecord[] | null> {
      return pending(id) ?? stored(id);
    },

    append(id: string, records: readonly SessionRecordInput[]): Promise<void> {
      return inOrder(id, async () => {
        const waiting = unwritten.get(id);
        if (waiting !== undefined) {
          const nextSeq = (waiting.records[waiting.records.length - 1]?.seq ?? -1) + 1;
          const plan = planAppend(records, nextSeq, now(), waiting.stats);
          const all = [...waiting.records, ...plan.records];
          // A title or a model change is not a conversation; they wait with the
          // header for the first message.
          if (all.some((record) => record.type === "message")) {
            await persist(id, all, plan.stats);
          } else {
            unwritten.set(id, { records: all, stats: plan.stats });
          }
          return;
        }

        const cursor = await cursorFor(id);
        const plan = planAppend(records, cursor.nextSeq, now(), cursor.stats);
        try {
          await backend.append(id, plan.records);
        } catch (error) {
          // Whatever refused the write, the tail may not be what this cursor says.
          cursors.delete(id);
          throw error;
        }
        cursors.set(id, { nextSeq: cursor.nextSeq + plan.records.length, stats: plan.stats });
      });
    },

    async list(limit?: number): Promise<SessionSummary[]> {
      let ends = await backend.list(limit);
      // A backend that cut the list at `limit` may have filled it with agents' sessions.
      if (limit !== undefined && ends.length >= limit && ends.filter(isOwn).length < limit) {
        ends = await backend.list();
      }

      const summaries: SessionSummary[] = [];
      for (const { first, last } of ends.filter(isOwn)) {
        const header = headerOf([first]);
        summaries.push(summaryFrom(header, last.ts, await statsAfter(header.id, last)));
      }

      summaries.sort((left, right) => right.updatedAt - left.updatedAt);
      return limit === undefined ? summaries : summaries.slice(0, limit);
    },

    async delete(id: string): Promise<boolean> {
      // The agents' sessions first: a failure then leaves the parent, and deleting it again finds them.
      for (const child of (await descendants(id)).reverse()) await remove(child);
      return remove(id);
    },
  };

  async function remove(id: string): Promise<boolean> {
    if (unwritten.delete(id)) return true;
    cursors.delete(id);
    return backend.delete(id);
  }

  /** Every session started under this one, nearest first. Found by reading every header. */
  async function descendants(id: string): Promise<string[]> {
    const parents = new Map<string, string>();
    const note = (header: SessionHeader): void => {
      if (header.parent !== undefined) parents.set(header.id, header.parent);
    };
    for (const { first } of await backend.list()) note(headerOf([first]));
    for (const { records } of unwritten.values()) note(headerOf(records));

    const found: string[] = [];
    let generation = [id];
    while (generation.length > 0) {
      const next = [...parents.entries()]
        .filter(([child, parent]) => generation.includes(parent) && child !== id && !found.includes(child))
        .map(([child]) => child);
      found.push(...next);
      generation = next;
    }
    return found;
  }
}

type SessionHeader = ReturnType<typeof headerOf>;

const isOwn = ({ first }: SessionEnds): boolean => headerOf([first]).parent === undefined;
