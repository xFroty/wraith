import {
  type LogStats,
  type SessionRecord,
  type SessionRecordInput,
  emptyStats,
  headerOf,
  initialRecords,
  planAppend,
  project,
  summaryFrom,
} from "./format";
import {
  type CreateSessionInit,
  type Session,
  type SessionSummary,
  createSession,
} from "./session";
import type { SessionStore } from "./store";
import { AgentError } from "../errors";

/**
 * Sessions that live as long as the process, with no disk behind them.
 *
 * It keeps the same record log as the file store, so both answer the contract
 * suite for the same reasons.
 */

export interface MemorySessionStoreOptions {
  newId?: () => string;
  now?: () => number;
}

interface Entry {
  records: SessionRecord[];
  stats: LogStats;
}

/**
 * Records are cloned on the way in. Without this, a caller that mutates a
 * message it was handed would quietly rewrite history here, and the two stores
 * would stop behaving alike.
 */
function detach(records: readonly SessionRecord[]): SessionRecord[] {
  return structuredClone(records) as SessionRecord[];
}

export function createMemorySessionStore(options: MemorySessionStoreOptions = {}): SessionStore {
  const now = options.now ?? Date.now;
  let counter = 0;
  const newId = options.newId ?? (() => `session-${++counter}`);
  const sessions = new Map<string, Entry>();

  const entry = (id: string): Entry => {
    const found = sessions.get(id);
    if (found === undefined) {
      throw new AgentError("session/not-found", `No session with id "${id}".`, {
        details: { id },
      });
    }
    return found;
  };

  return {
    async create(init: CreateSessionInit = {}): Promise<Session> {
      const session = createSession(newId(), init, now());
      if (sessions.has(session.id)) {
        throw new AgentError("session/exists", `A session with id "${session.id}" already exists.`, {
          details: { id: session.id },
        });
      }
      const plan = planAppend(initialRecords(session), 0, session.createdAt, emptyStats);
      sessions.set(session.id, { records: detach(plan.records), stats: plan.stats });
      return project(plan.records);
    },

    async get(id: string): Promise<Session | null> {
      const found = sessions.get(id);
      return found === undefined ? null : project(detach(found.records));
    },

    async records(id: string): Promise<SessionRecord[] | null> {
      const found = sessions.get(id);
      return found === undefined ? null : detach(found.records);
    },

    async append(id: string, records: readonly SessionRecordInput[]): Promise<void> {
      const found = entry(id);
      const plan = planAppend(
        records,
        (found.records[found.records.length - 1]?.seq ?? 0) + 1,
        now(),
        found.stats,
      );
      found.records.push(...detach(plan.records));
      found.stats = plan.stats;
    },

    async list(limit?: number): Promise<SessionSummary[]> {
      // From the running totals, not a projection, as the file store does.
      // Two derivations agree until one of them gains a field.
      const all = [...sessions.values()]
        .map((found) =>
          summaryFrom(
            headerOf(found.records),
            found.records[found.records.length - 1]?.ts ?? 0,
            found.stats,
          ),
        )
        .sort((left, right) => right.updatedAt - left.updatedAt);
      return limit === undefined ? all : all.slice(0, limit);
    },

    async delete(id: string): Promise<boolean> {
      return sessions.delete(id);
    },
  };
}
