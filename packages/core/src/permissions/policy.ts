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
 * Every matching rule is consulted and the strictest verdict wins: deny beats
 * ask beats allow. Order and specificity do not matter, so a deny rule cannot
 * carry an allowlist exception.
 *
 * `mode: "ask"` allows `safe` and `read` calls and stops `write`, `exec` and
 * `network` for a human. `workspaceWrites: "allow"` lets `write` through inside
 * the workspace. It cannot reach outside the workspace: the path check runs
 * before this one. `yolo` allows any call that no rule matches.
 */

export interface PolicyOptions {
  /** Claimed paths are matched relative to this. */
  cwd: string;
  /**
   * Directories outside the workspace the host opened. Path rules never reach
   * them; tool-wide rules and the mode still do.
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
      // Not overridable by a rule: rules are relative to the workspace, so `**`
      // would otherwise reach the whole disk.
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

      // A rule may not approve what the text does not reveal. Concerns never
      // harden the mode: with no rule matched, `yolo` still allows.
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
    // A root that takes writes is scratch space, never the project.
    if (target.inRoot && target.paths.length === 0) {
      return { decision: "allow", reason: "writes to the scratch directory are allowed" };
    }

    // Reached only for paths already known to be inside the workspace, after
    // the escape check above, which this cannot override. A write that declares
    // no path still asks: where it lands has not been established.
    if (config.workspaceWrites === "allow" && target.paths.length > 0) {
      return { decision: "allow", reason: "writes inside the workspace are allowed" };
    }
  }

  return { decision: "ask", reason: `${query.danger} calls need approval` };
}
