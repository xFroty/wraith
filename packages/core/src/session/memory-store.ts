import { type CreateSessionInit, type Session, type SessionSummary, createSession, summarize } from "./session";
import type { SessionStore } from "./store";

/**
 * Sessions that live as long as the process.
 *
 * Not just a test double: a stateless web server that keeps history in its own
 * database wants exactly this — no disk, no cross-request state.
 */

export interface MemorySessionStoreOptions {
  newId?: () => string;
  now?: () => number;
}

export function createMemorySessionStore(options: MemorySessionStoreOptions = {}): SessionStore {
  const now = options.now ?? Date.now;
  let counter = 0;
  const newId = options.newId ?? (() => `session-${++counter}`);
  const sessions = new Map<string, Session>();

  /** Stored copies are detached, so a caller mutating one cannot corrupt the store. */
  const clone = (session: Session): Session => ({
    ...session,
    messages: [...session.messages],
    usage: { ...session.usage },
    meta: { ...session.meta },
  });

  return {
    async create(init: CreateSessionInit = {}): Promise<Session> {
      const session = createSession(newId(), init, now());
      sessions.set(session.id, clone(session));
      return session;
    },

    async get(id: string): Promise<Session | null> {
      const found = sessions.get(id);
      return found === undefined ? null : clone(found);
    },

    async save(session: Session): Promise<void> {
      sessions.set(session.id, clone({ ...session, updatedAt: now() }));
    },

    async list(limit?: number): Promise<SessionSummary[]> {
      const all = [...sessions.values()]
        .sort((left, right) => right.updatedAt - left.updatedAt)
        .map(summarize);
      return limit === undefined ? all : all.slice(0, limit);
    },

    async delete(id: string): Promise<boolean> {
      return sessions.delete(id);
    },
  };
}
