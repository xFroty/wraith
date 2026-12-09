import type { ModelMessage } from "../agent/messages";
import type { Config, ReasoningEffort } from "../config/schema";
import type { Usage } from "../events/types";
import { explicitEffort, type ExplicitEffort } from "../providers/turn-effort";

/**
 * A conversation and what it has cost so far.
 *
 * `messages` uses the SDK's message type, which means a major SDK release can
 * invalidate stored sessions. The log records the format version and the major
 * of `ai` that wrote it (`format.ts`).
 *
 * A projection of the stored log, never the storage itself. It holds the
 * history as the model should see it, with compaction applied; the log keeps
 * what actually happened.
 */

export interface Session {
  id: string;
  createdAt: number;
  updatedAt: number;
  messages: ModelMessage[];
  usage: Usage;
  meta: Record<string, unknown>;
  /**
   * The system prompt this session was last sent with. A resumed run sends
   * this rather than a fresh one, so the cached prefix still matches. Absent
   * for a new session and for logs older than format 5.
   */
  system?: string;
  /** The session whose agent started this one. Set at creation and never changed. */
  parent?: string;
}

export interface SessionSummary {
  id: string;
  createdAt: number;
  updatedAt: number;
  messageCount: number;
  /**
   * The first thing the user asked for, one line. Absent for sessions written
   * before format 3, and for one that has no user turn yet. Never invented.
   */
  title?: string;
  /** What the session is running now, from the last `meta` record. */
  model?: string;
  provider?: string;
  /** Micro-dollars spent so far. Absent means unpriced, never free. */
  costMicros?: number;
  /**
   * What started the session, copied from the header's `meta.source`. A free
   * string: the CLI writes "run" and "chat", and is the only thing that reads
   * them back. On the summary, so filtering by it never reads a log.
   */
  source?: string;
  /**
   * The git checkout the session started in, from the header's `meta.checkout`.
   * Worktrees share a session directory, so `--continue` filters on this.
   */
  checkout?: string;
}

export interface CreateSessionInit {
  id?: string;
  createdAt?: number;
  messages?: ModelMessage[];
  meta?: Record<string, unknown>;
  /**
   * The session whose agent starts this one. A store leaves it out of `list()`
   * and deletes it with that session, so a backend keeps it like any other.
   */
  parent?: string;
}

export function createSession(id: string, init: CreateSessionInit = {}, now = Date.now()): Session {
  return {
    id: init.id ?? id,
    createdAt: init.createdAt ?? now,
    updatedAt: init.createdAt ?? now,
    messages: init.messages ?? [],
    usage: {},
    meta: init.meta ?? {},
    ...(init.parent === undefined ? {} : { parent: init.parent }),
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
  const checkout = checkoutOf(session.meta);
  if (checkout !== undefined) summary.checkout = checkout;
  return summary;
}

/** Anything that is not a string is treated as absent rather than coerced. */
export function sourceOf(meta: Record<string, unknown>): string | undefined {
  return typeof meta.source === "string" ? meta.source : undefined;
}

export function checkoutOf(meta: Record<string, unknown>): string | undefined {
  return typeof meta.checkout === "string" ? meta.checkout : undefined;
}

export interface SessionModel {
  /** The reference the run was asked for — a profile name, or `provider:model`. */
  profile?: string;
  /** `provider:model`, which still names the model once a profile is gone. */
  model?: string;
  reasoning?: ExplicitEffort;
}

/**
 * What the session was last running, for a resume to carry on with.
 *
 * Read here rather than by each host: the loop writes these keys, and a second
 * reader could read them differently. Both references are given: a profile
 * renamed since would otherwise resolve as a bare model id and quietly pick the
 * wrong model. Empty for a session that has not run a turn.
 */
export function sessionModel(session: Session): SessionModel {
  const { profile, provider, model } = session.meta;
  const reasoning = explicitEffort(session.meta.reasoning);
  return {
    ...(typeof profile === "string" && profile !== "" ? { profile } : {}),
    ...(typeof provider === "string" && typeof model === "string" ? { model: `${provider}:${model}` } : {}),
    ...(reasoning === undefined ? {} : { reasoning }),
  };
}

export interface ResumedModel {
  /** A reference `resolve()` takes. */
  model?: string;
  /** `provider-default` when the session ran without one. */
  reasoning?: ReasoningEffort;
}

/**
 * The model and effort a resumed session carries on with, as a pair.
 *
 * A host that names a model itself should not call this: that model brings its
 * own profile's effort, and laying the session's over it mixes two choices.
 * The profile is used while the config still has it. Once it is gone, the
 * `provider:model` it stood for is used, since a bare name would resolve as a
 * model id on the only provider and quietly pick the wrong model.
 */
export function resumeModel(config: Pick<Config, "models">, session: Session): ResumedModel {
  const last = sessionModel(session);
  const model =
    last.profile !== undefined && (config.models[last.profile] !== undefined || last.profile.includes(":"))
      ? last.profile
      : last.model;
  if (model === undefined) return {};
  // No level in the log means it ran without one, so a default set since does not move it.
  return { model, reasoning: last.reasoning ?? "provider-default" };
}
