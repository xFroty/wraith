import { extraRootOf, isInsideWorkspace, workspaceRelative, type ExtraRoot } from "../paths";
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
  /**
   * Directories outside the workspace the host opened (§5.18). Path rules never
   * reach them; tool-wide rules and the mode still do.
   */
  roots?: readonly ExtraRoot[];
}

const STRICTNESS: Record<PermissionDecision, number> = { allow: 0, ask: 1, deny: 2 };

export function createPermissionPolicy(
  config: PermissionPolicyInput,
  options: PolicyOptions,
): PermissionPolicy {
  const decideOne = (target: PlacedTarget, query: PermissionQuery): PermissionVerdict => {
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

    return strictest ?? defaultVerdict(config, query, target);
  };

  return {
    decide(query: PermissionQuery): PermissionVerdict {
      // Not overridable by a rule: rules are written relative to the workspace,
      // so `**` would otherwise reach the whole disk. The file tools refuse the
      // same paths — this is the second lock on the same door.
      const inside: string[] = [];
      let inRoot = false;

      for (const path of query.claim.paths ?? []) {
        if (isInsideWorkspace(options.cwd, path)) {
          inside.push(path);
          continue;
        }
        const root = extraRootOf(options, path);
        if (root === undefined) {
          return { decision: "deny", reason: `"${path}" is outside the workspace` };
        }
        if (query.danger === "write" && root.access === "read") {
          return { decision: "deny", reason: `"${path}" is read-only` };
        }
        inRoot = true;
      }

      // Root paths are left out of the target, so no path rule can match them.
      const target = toTarget(query, inside, inRoot, options.cwd);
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

      const combined = strictest ?? defaultVerdict(config, query, target);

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

/** A rule target plus where the claimed paths fell, which only the default needs. */
interface PlacedTarget extends RuleTarget {
  /** Something was claimed in a root the host opened, and it may be written. */
  inRoot: boolean;
}

function toTarget(
  query: PermissionQuery,
  inside: readonly string[],
  inRoot: boolean,
  cwd: string,
): PlacedTarget {
  const target: PlacedTarget = {
    toolName: query.toolName,
    paths: inside.map((path) => workspaceRelative(cwd, path)),
    inRoot,
  };
  if (query.claim.command !== undefined) target.command = query.claim.command;
  if (query.claim.url !== undefined) target.url = query.claim.url;
  return target;
}

function defaultVerdict(
  config: PermissionPolicyInput,
  query: PermissionQuery,
  target: PlacedTarget,
): PermissionVerdict {
  if (config.mode === "yolo") return { decision: "allow", reason: "permission mode is yolo" };
  if (config.mode === "deny") return { decision: "deny", reason: "permission mode is deny" };

  if (query.danger === "safe" || query.danger === "read") {
    return { decision: "allow", reason: `${query.danger} calls do not need approval` };
  }

  if (query.danger === "write") {
    // A root that takes writes is ours — scratch space, never the project (§5.18).
    if (target.inRoot && target.paths.length === 0) {
      return { decision: "allow", reason: "writes to the scratch directory are allowed" };
    }

    // Reached only for paths already known to be inside the workspace — the
    // escape check above runs first, and this cannot override it. A write that
    // declares no path at all still asks: where it lands is exactly what has
    // not been established, and that is the one case this setting must not cover.
    if (config.workspaceWrites === "allow" && target.paths.length > 0) {
      return { decision: "allow", reason: "writes inside the workspace are allowed" };
    }
  }

  return { decision: "ask", reason: `${query.danger} calls need approval` };
}
