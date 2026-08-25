import type {
  PermissionDecision,
  PermissionMode,
  PermissionPolicyConfig,
  PermissionRule,
} from "../config/schema";
import type { DangerLevel, ResourceClaim } from "../tools/define";

/**
 * Three parties, one decision (§5.6):
 *   1. the tool declares what it does (`danger`) and what it touches (`resources`),
 *   2. the policy turns that into allow / ask / deny,
 *   3. the UI only asks the human, through `ApprovalHandler`.
 *
 * Rule shapes live in the config schema — everything configurable goes through
 * one zod schema (§1.6) — and are re-exported here so permission code does not
 * have to reach into `config/`.
 */

export type { PermissionDecision, PermissionMode, PermissionPolicyConfig, PermissionRule };

export type ApprovalDecision = "approved" | "denied";

/**
 * Who answered. The registry cannot tell a human at a terminal from the
 * classifier that arrives in M5.5, so the handler says which it is — otherwise
 * the log records "denied" without recording who decided it.
 */
export type ApprovalDecidedBy = "user" | "classifier" | "unattended";

export interface ApprovalResolution {
  decision: ApprovalDecision;
  /** Defaults to "user": a handler that answers without saying is a person. */
  decidedBy?: ApprovalDecidedBy;
  /** Shown and logged. A refusal the model cannot explain is one it repeats. */
  reason?: string;
}

export interface ApprovalRequest {
  approvalId: string;
  toolCallId: string;
  toolName: string;
  input: unknown;
  danger: DangerLevel;
  claim: ResourceClaim;
  /** One line describing the call, ready to show. */
  summary: string;
}

/**
 * Asynchronous on purpose: an HTTP server can leave the promise pending until
 * someone clicks in a browser, a TUI resolves it from a modal, a test returns a
 * constant. The core never learns which.
 *
 * Returning a bare decision stays valid — every human-facing handler does — and
 * the richer shape exists for handlers that can say why (M5.5).
 */
export type ApprovalHandler = (
  request: ApprovalRequest,
) => Promise<ApprovalDecision | ApprovalResolution>;

/** The settled answer, with the fields the event and the log both carry. */
export interface ApprovalOutcome {
  decision: ApprovalDecision;
  decidedBy: ApprovalDecidedBy;
  reason?: string;
}

/** Normalises either handler return shape into the one the log records. */
export function resolveApproval(
  answer: ApprovalDecision | ApprovalResolution,
  fallback: ApprovalDecidedBy = "user",
): ApprovalOutcome {
  if (typeof answer === "string") return { decision: answer, decidedBy: fallback };
  const outcome: ApprovalOutcome = {
    decision: answer.decision,
    decidedBy: answer.decidedBy ?? fallback,
  };
  if (answer.reason !== undefined) outcome.reason = answer.reason;
  return outcome;
}

export interface PermissionQuery {
  toolName: string;
  danger: DangerLevel;
  claim: ResourceClaim;
}

export interface PermissionVerdict {
  decision: PermissionDecision;
  /** The rule that decided, when one did. */
  rule?: PermissionRule;
  /** Why, in a form a person can read. */
  reason: string;
}

export interface PermissionPolicy {
  decide(query: PermissionQuery): PermissionVerdict;
}
