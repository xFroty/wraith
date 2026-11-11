import { type SessionBackend, type SessionEnds, sessionExists, sessionNotFound } from "./backend";
import type { SessionRecord } from "./format";
import { type SessionStore, createSessionStore } from "./store";

/**
 * Sessions that live as long as the process, with no disk behind them.
 *
 * It goes through `createSessionStore` like the file store, so both answer the
 * contract suite for the same reasons.
 */

export interface MemorySessionStoreOptions {
  newId?: () => string;
  now?: () => number;
}

/**
 * Records are cloned on the way in and out. Without this, a caller that
 * mutates a message it was handed would quietly rewrite history here, and the
 * backends would stop behaving alike.
 */
function detach<T>(value: T): T {
  return structuredClone(value);
}

export function createMemorySessionBackend(): SessionBackend {
  const sessions = new Map<string, SessionRecord[]>();

  const endsOf = (records: SessionRecord[]): SessionEnds | null => {
    const first = records[0];
    const last = records[records.length - 1];
    return first === undefined || last === undefined ? null : detach({ first, last });
  };

  return {
    async create(id: string, records: readonly SessionRecord[]): Promise<void> {
      if (sessions.has(id)) throw sessionExists(id);
      sessions.set(id, detach([...records]));
    },

    async append(id: string, records: readonly SessionRecord[]): Promise<void> {
      const found = sessions.get(id);
      if (found === undefined) throw sessionNotFound(id);
      found.push(...detach([...records]));
    },

    async read(id: string): Promise<SessionRecord[] | null> {
      const found = sessions.get(id);
      return found === undefined ? null : detach(found);
    },

    async ends(id: string): Promise<SessionEnds | null> {
      const found = sessions.get(id);
      return found === undefined ? null : endsOf(found);
    },

    async list(): Promise<SessionEnds[]> {
      return [...sessions.values()].flatMap((records) => endsOf(records) ?? []);
    },

    async delete(id: string): Promise<boolean> {
      return sessions.delete(id);
    },
  };
}

export function createMemorySessionStore(options: MemorySessionStoreOptions = {}): SessionStore {
  let counter = 0;
  return createSessionStore(createMemorySessionBackend(), {
    newId: options.newId ?? (() => `session-${++counter}`),
    ...(options.now === undefined ? {} : { now: options.now }),
  });
}
