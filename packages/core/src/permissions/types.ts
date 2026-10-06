import type { ModelMessage } from "../agent/messages";
import type { Usage } from "../events/types";
import type {
  PermissionDecision,
  PermissionMode,
  PermissionPolicyConfig,
  PermissionRule,
  WorkspaceWrites,
} from "../config/schema";
import type { FileChange } from "../tools/change";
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

export type {
  PermissionDecision,
  PermissionMode,
  PermissionPolicyConfig,
  PermissionRule,
  WorkspaceWrites,
};

/**
 * The values, not just the types: the session log reads these back from disk
 * and has to reject an author it does not know rather than guess one. A second
 * hand-written list in the reader is how "denied" ends up attributed to a user
 * who was never asked.
 */
export const APPROVAL_DECISIONS = ["approved", "denied"] as const;

export type ApprovalDecision = (typeof APPROVAL_DECISIONS)[number];

/**
 * Who answered. The registry cannot tell a human at a terminal from the
 * classifier that arrives in M5.5, so the handler says which it is — otherwise
 * the log records "denied" without recording who decided it.
 */
export const APPROVAL_DECIDED_BY = ["user", "classifier", "unattended"] as const;

export type ApprovalDecidedBy = (typeof APPROVAL_DECIDED_BY)[number];

export interface ApprovalResolution {
  decision: ApprovalDecision;
  /** Defaults to "user": a handler that answers without saying is a person. */
  decidedBy?: ApprovalDecidedBy;
  /** Shown and logged. A refusal the model cannot explain is one it repeats. */
  reason?: string;
  /** What answering cost, for handlers that call a model to answer. */
  usage?: Usage;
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
  /** What the call would change on disk, when the tool can say before it runs (§8.1). */
  change?: FileChange;
  /**
   * The rule the question comes from, when one matched. An `ask` somebody wrote
   * down means a person answers, so a handler that is not one stays out (§5.13).
   */
  rule?: PermissionRule;
}

/**
 * What the handler can learn about the conversation it is answering for.
 *
 * The classifier needs it and nothing else does: a single command is not
 * decidable on its own — `curl -X POST https://x -d @file` is either
 * exfiltration or exactly what the user asked for three messages ago (§5.13).
 * The stored session log will not do, because the turn in progress is not
 * written until the turn ends (§5.7).
 */
export interface ApprovalContext {
  sessionId: string;
  runId: string;
  /** Conversation so far, including the turn in progress. */
  messages: readonly ModelMessage[];
}

/**
 * Asynchronous on purpose: an HTTP server can leave the promise pending until
 * someone clicks in a browser, a TUI resolves it from a modal, a test returns a
 * constant. The core never learns which.
 *
 * Returning a bare decision stays valid — every human-facing handler does — and
 * the richer shape exists for handlers that can say why (M5.5).
 *
 * `undefined` means "I am not answering", which is not the same as refusing: a
 * handler that cannot reach its model passes the question on instead of denying
 * on its own behalf. The registry sees one handler and knows nothing about
 * chains, so to it silence reads the same as no handler at all — a refusal
 * recorded as `unattended`, never as the user's. Composing several handlers,
 * and deciding what silence means among them, belongs to the host (§8.2.3).
 *
 * The second argument is added, not substituted: a one-argument function
 * satisfies a two-argument type in TypeScript, so every handler written before
 * this still compiles.
 */
export type ApprovalHandler = (
  request: ApprovalRequest,
  context: ApprovalContext,
) => Promise<ApprovalDecision | ApprovalResolution | undefined>;

/** The settled answer, with the fields the event and the log both carry. */
export interface ApprovalOutcome {
  decision: ApprovalDecision;
  decidedBy: ApprovalDecidedBy;
  reason?: string;
  usage?: Usage;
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
  if (answer.usage !== undefined) outcome.usage = answer.usage;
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

/**
 * What building a policy actually needs — narrower than the parsed config.
 *
 * `classifier` is deliberately absent: it belongs to the approval layer, and a
 * policy that could see it would be one step from a policy that obeys it
 * (§5.13). `workspaceWrites` is optional so every caller written before it —
 * `--yolo`, tests, hosts assembling a policy by hand — still compiles.
 */
export interface PermissionPolicyInput {
  mode: PermissionMode;
  workspaceWrites?: WorkspaceWrites;
  rules: readonly PermissionRule[];
}
