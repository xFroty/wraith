import type { SessionRecord, SessionRecordInput } from "./format";
import type { CreateSessionInit, Session, SessionSummary } from "./session";

/**
 * A port: the loop never knows which store it talks to.
 *
 * Writing is `append` only. A `save(session)` beside it would be a second write
 * path, and the two would eventually disagree.
 *
 * Every implementation is checked against the same contract suite.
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
