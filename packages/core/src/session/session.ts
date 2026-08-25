import type { ModelMessage } from "../agent/messages";
import type { Usage } from "../events/types";

/**
 * A conversation and what it has cost so far.
 *
 * `messages` uses the SDK's message type. Re-inventing that format would be
 * worse than the coupling, but it does mean a major SDK release can invalidate
 * stored sessions — which is why the log carries a format version and the major
 * of `ai` that wrote it (`format.ts`).
 *
 * This object is a projection of the stored log, never the storage itself: it
 * holds the history as the model should see it, with compaction already
 * applied. What actually happened stays in the log.
 */

export interface Session {
  id: string;
  createdAt: number;
  updatedAt: number;
  messages: ModelMessage[];
  usage: Usage;
  meta: Record<string, unknown>;
}

export interface SessionSummary {
  id: string;
  createdAt: number;
  updatedAt: number;
  messageCount: number;
  /**
   * What started the session, copied from the header's `meta.source`. Kept as a
   * free string because the core has no opinion on which front ends exist: the
   * CLI writes "run" and "chat" and is the only thing that reads them back.
   *
   * It rides on the summary so picking the newest session of one kind stays a
   * listing, not a pass over every log on disk.
   */
  source?: string;
}

export interface CreateSessionInit {
  id?: string;
  createdAt?: number;
  messages?: ModelMessage[];
  meta?: Record<string, unknown>;
}

export function createSession(id: string, init: CreateSessionInit = {}, now = Date.now()): Session {
  return {
    id: init.id ?? id,
    createdAt: init.createdAt ?? now,
    updatedAt: init.createdAt ?? now,
    messages: init.messages ?? [],
    usage: {},
    meta: init.meta ?? {},
  };
}

export function summarize(session: Session): SessionSummary {
  const summary: SessionSummary = {
    id: session.id,
    createdAt: session.createdAt,
    updatedAt: session.updatedAt,
    messageCount: session.messages.length,
  };
  const source = sourceOf(session.meta);
  if (source !== undefined) summary.source = source;
  return summary;
}

/** Anything that is not a string is treated as absent rather than coerced. */
export function sourceOf(meta: Record<string, unknown>): string | undefined {
  return typeof meta.source === "string" ? meta.source : undefined;
}
