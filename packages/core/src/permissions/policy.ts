import { isInsideWorkspace, workspaceRelative } from "../paths";
import { analyzeCommand } from "./command";
import { describeRule, ruleMatches, type RuleTarget } from "./match";
import type {
  PermissionDecision,
  PermissionPolicy,
  PermissionPolicyInput,
  PermissionQuery,
  PermissionVerdict,
} from "./types";

/**
 * Every rule is consulted, and the strictest verdict wins: deny beats ask beats
 * allow. Order does not matter and specificity does not matter — a deny rule
 * cannot carry an allowlist exception, which is the same trade every shipped
 * agent permission system makes, because the alternative is a rule that quietly
 * loses to one written above it.
 *
 * `mode: "ask"` does not ask about everything: `safe` and `read` calls are
 * allowed, only `write`, `exec` and `network` stop for a human. An agent that
 * asks permission to read a file is an agent nobody runs twice. Anyone who
 * wants the stricter reading writes it as a rule, which is exactly what rules
 * are for.
 *
 * `workspaceWrites: "allow"` moves `write` into that first group for paths
 * inside the workspace. It is the same knob as a rule, promoted because it is
 * the setting everyone reaches for once the classifier is on — "stop asking
 * about my own files, keep judging the shell" — and one that has to be cheap to
 * find. It cannot reach outside the workspace: that check runs before this one.
 *
 * The three modes are named for what they do, not for how they feel: `ask`
 * defers to a human, `deny` refuses, `yolo` waves everything through. `yolo` is
 * deliberately not called `auto`, because "auto mode" in other agents means a
 * model vets the call — the opposite of skipping the check. That mechanism
 * lives one floor up, in `ApprovalHandler`.
 *
 * Skipping every prompt, read-only mode and a web approval queue are three
 * configurations of this one function, not three code paths.
 */

export interface PolicyOptions {
  /** Claimed paths are matched relative to this. */
  cwd: string;
}

const STRICTNESS: Record<PermissionDecision, number> = { allow: 0, ask: 1, deny: 2 };

export function createPermissionPolicy(
  config: PermissionPolicyInput,
  options: PolicyOptions,
): PermissionPolicy {
  const decideOne = (target: RuleTarget, query: PermissionQuery): PermissionVerdict => {
    let strictest: PermissionVerdict | undefined;

    for (const rule of config.rules) {
      if (!ruleMatches(rule, target)) continue;
      const verdict: PermissionVerdict = {
        decision: rule.decision,
        rule,
        reason: `${describeRule(rule)} says ${rule.decision}`,
      };
      if (strictest === undefined || STRICTNESS[verdict.decision] > STRICTNESS[strictest.decision]) {
        strictest = verdict;
      }
    }

    return strictest ?? defaultVerdict(config, query);
  };

  return {
    decide(query: PermissionQuery): PermissionVerdict {
      // Not overridable by a rule: rules are written relative to the workspace,
      // so `**` would otherwise reach the whole disk. The file tools refuse the
      // same paths — this is the second lock on the same door.
      const escaping = (query.claim.paths ?? []).find(
        (path) => !isInsideWorkspace(options.cwd, path),
      );
      if (escaping !== undefined) {
        return { decision: "deny", reason: `"${escaping}" is outside the workspace` };
      }

      const target = toTarget(query, options.cwd);
      if (query.claim.command === undefined) return decideOne(target, query);

      // A shell line is several commands wearing one coat. Judge each of them.
      const { segments, concerns } = analyzeCommand(query.claim.command);
      let strictest: PermissionVerdict | undefined;

      for (const segment of segments) {
        const verdict = decideOne({ ...target, command: segment }, query);
        if (strictest === undefined || STRICTNESS[verdict.decision] > STRICTNESS[strictest.decision]) {
          strictest = verdict;
        }
      }

      const combined = strictest ?? defaultVerdict(config, query);

      // What the text does not reveal, a rule may not approve. This never
      // hardens a mode the user chose on purpose: with no rule matched, `yolo`
      // still means yolo.
      if (combined.decision === "allow" && combined.rule !== undefined && concerns.length > 0) {
        return {
          decision: "ask",
          rule: combined.rule,
          reason: `${combined.reason}, but the command uses ${concerns.join(", ")}`,
        };
      }

      return combined;
    },
  };
}

function toTarget(query: PermissionQuery, cwd: string): RuleTarget {
  const target: RuleTarget = {
    toolName: query.toolName,
    paths: (query.claim.paths ?? []).map((path) => workspaceRelative(cwd, path)),
  };
  if (query.claim.command !== undefined) target.command = query.claim.command;
  if (query.claim.url !== undefined) target.url = query.claim.url;
  return target;
}

function defaultVerdict(
  config: PermissionPolicyInput,
  query: PermissionQuery,
): PermissionVerdict {
  if (config.mode === "yolo") return { decision: "allow", reason: "permission mode is yolo" };
  if (config.mode === "deny") return { decision: "deny", reason: "permission mode is deny" };

  if (query.danger === "safe" || query.danger === "read") {
    return { decision: "allow", reason: `${query.danger} calls do not need approval` };
  }

  // Reached only for paths already known to be inside the workspace — the
  // escape check above runs first, and this cannot override it. A write that
  // declares no path at all still asks: where it lands is exactly what has not
  // been established, and that is the one case this setting must not cover.
  if (
    query.danger === "write" &&
    config.workspaceWrites === "allow" &&
    (query.claim.paths ?? []).length > 0
  ) {
    return { decision: "allow", reason: "writes inside the workspace are allowed" };
  }

  return { decision: "ask", reason: `${query.danger} calls need approval` };
}
