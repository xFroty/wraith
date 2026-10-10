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
 * The tool declares what it does (`danger`) and what it touches (`resources`);
 * the policy turns that into allow, ask or deny; the UI only asks the human,
 * through `ApprovalHandler`.
 *
 * Rule shapes live in the zod config schema and are re-exported here, so
 * permission code does not import from `config/`.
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
 * classifier, so the handler says which it is; otherwise the log records
 * "denied" without recording who decided it.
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
  /** What the call would change on disk, when the tool can say before it runs. */
  change?: FileChange;
  /**
   * The rule the question comes from, when one matched. An `ask` somebody wrote
   * down means a person answers, so a handler that is not one stays out.
   */
  rule?: PermissionRule;
}

/**
 * What the handler can learn about the conversation it is answering for. The
 * classifier needs it and nothing else does: a single command is not decidable
 * on its own. The session log does not hold the turn in progress; it is written
 * only when the turn ends.
 */
export interface ApprovalContext {
  sessionId: string;
  runId: string;
  /** Conversation so far, including the turn in progress. */
  messages: readonly ModelMessage[];
}

/**
 * The promise may stay pending until a person answers.
 *
 * A bare decision stays valid; `ApprovalResolution` is for handlers that can
 * say why. `undefined` means "I am not answering", which is not refusing: the
 * registry treats it as no handler, so the refusal is recorded as `unattended`,
 * never as the user's. Composing several handlers, and what silence means among
 * them, is the host's.
 *
 * `context` is added to the signature, not substituted: one-argument handlers
 * still compile, since TypeScript allows fewer parameters.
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
 * What building a policy needs, narrower than the parsed config.
 *
 * `classifier` is absent: it belongs to the approval layer, and a policy that
 * could see it could obey it. `workspaceWrites` is optional, so callers written
 * before it still compile.
 */
export interface PermissionPolicyInput {
  mode: PermissionMode;
  workspaceWrites?: WorkspaceWrites;
  rules: readonly PermissionRule[];
}
