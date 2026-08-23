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
 */
export type ApprovalHandler = (request: ApprovalRequest) => Promise<ApprovalDecision>;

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
