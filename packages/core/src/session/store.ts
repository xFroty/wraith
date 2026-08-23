import type { CreateSessionInit, Session, SessionSummary } from "./session";

/**
 * A port. The CLI writes JSONL to disk, a web app writes rows to Postgres,
 * tests keep a Map — the loop never knows which.
 *
 * Every implementation is checked against the same contract suite (M4), so a
 * new backend proves itself rather than being trusted.
 */
export interface SessionStore {
  create(init?: CreateSessionInit): Promise<Session>;
  get(id: string): Promise<Session | null>;
  save(session: Session): Promise<void>;
  list(limit?: number): Promise<SessionSummary[]>;
  delete(id: string): Promise<boolean>;
}
