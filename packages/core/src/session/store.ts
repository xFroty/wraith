import type { SessionRecord, SessionRecordInput } from "./format";
import type { CreateSessionInit, Session, SessionSummary } from "./session";

/**
 * A port. The CLI appends JSONL to disk, a web app writes rows to Postgres,
 * tests keep a Map — the loop never knows which.
 *
 * Writing is `append` only. A `save(session)` alongside it would be a second
 * path to the same state, and two write paths that must agree eventually stop
 * agreeing (§5.7).
 *
 * Every implementation is checked against the same contract suite, so a new
 * backend proves itself rather than being trusted.
 */
export interface SessionStore {
  create(init?: CreateSessionInit): Promise<Session>;
  /** The session as the model should see it: compaction already applied. */
  get(id: string): Promise<Session | null>;
  /** The raw log, for tooling that shows what actually happened. */
  records(id: string): Promise<SessionRecord[] | null>;
  append(id: string, records: readonly SessionRecordInput[]): Promise<void>;
  list(limit?: number): Promise<SessionSummary[]>;
  delete(id: string): Promise<boolean>;
}
