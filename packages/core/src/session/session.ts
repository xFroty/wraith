import type { ModelMessage } from "../agent/messages";
import type { Usage } from "../events/types";

/**
 * A conversation and what it has cost so far.
 *
 * `messages` uses the SDK's message type. Re-inventing that format would be
 * worse than the coupling, but it does mean a major SDK release can invalidate
 * stored sessions — which is why persistence carries a format version (M4).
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
  return {
    id: session.id,
    createdAt: session.createdAt,
    updatedAt: session.updatedAt,
    messageCount: session.messages.length,
  };
}
