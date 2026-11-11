import { AgentError } from "../errors";
import type { SessionRecord } from "./format";

/** A session's opening and closing record: all a listing or the next append needs. */
export interface SessionEnds {
  first: SessionRecord;
  last: SessionRecord;
}

/**
 * A place to keep sessions: it holds records in the order given and hands them
 * back unchanged. It never reads what a record says. Numbering, dating,
 * checkpoints and the projection belong to `createSessionStore`.
 */
export interface SessionBackend {
  /** A new session with its opening records. Throws `session/exists` when the id is taken. */
  create(id: string, records: readonly SessionRecord[]): Promise<void>;
  /**
   * All of `records` after everything already kept, or none of them. Throws
   * `session/not-found` for an unknown id, and may throw
   * `session/concurrent-write` when someone else wrote since its last look.
   */
  append(id: string, records: readonly SessionRecord[]): Promise<void>;
  /** Every record in the order it was written, or null for an unknown id. */
  read(id: string): Promise<SessionRecord[] | null>;
  ends(id: string): Promise<SessionEnds | null>;
  /**
   * The ends of every session. `limit` is a hint: a backend may return only
   * the sessions written to most recently, or ignore it.
   */
  list(limit?: number): Promise<SessionEnds[]>;
  /** True when there was something to remove. */
  delete(id: string): Promise<boolean>;
}

export function sessionExists(id: string): AgentError {
  return new AgentError("session/exists", `A session with id "${id}" already exists.`, {
    details: { id },
  });
}

export function sessionNotFound(id: string): AgentError {
  return new AgentError("session/not-found", `No session with id "${id}".`, { details: { id } });
}
