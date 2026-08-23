import { isInsideWorkspace, workspaceRelative } from "../paths";
import { describeRule, ruleMatches, type RuleTarget } from "./match";
import type {
  PermissionMode,
  PermissionPolicy,
  PermissionPolicyConfig,
  PermissionQuery,
  PermissionVerdict,
} from "./types";

/**
 * Rules first, in order, first match wins. When none matches, `mode` decides.
 *
 * `mode: "ask"` does not ask about everything: `safe` and `read` calls are
 * allowed, only `write`, `exec` and `network` stop for a human. An agent that
 * asks permission to read a file is an agent nobody runs twice. Anyone who
 * wants the stricter reading writes it as a rule, which is exactly what rules
 * are for.
 *
 * `--yolo`, read-only mode and a web approval queue are three configurations of
 * this one function, not three code paths.
 */

export interface PolicyOptions {
  /** Claimed paths are matched relative to this. */
  cwd: string;
}

export function createPermissionPolicy(
  config: PermissionPolicyConfig,
  options: PolicyOptions,
): PermissionPolicy {
  return {
    decide(query: PermissionQuery): PermissionVerdict {
      const target = toTarget(query, options.cwd);

      // Not overridable by a rule: rules are written relative to the workspace,
      // so `**` would otherwise reach the whole disk. The file tools refuse the
      // same paths — this is the second lock on the same door.
      const escaping = (query.claim.paths ?? []).find(
        (path) => !isInsideWorkspace(options.cwd, path),
      );
      if (escaping !== undefined) {
        return { decision: "deny", reason: `"${escaping}" is outside the workspace` };
      }

      for (const rule of config.rules) {
        if (!ruleMatches(rule, target)) continue;
        return { decision: rule.decision, rule, reason: `${describeRule(rule)} says ${rule.decision}` };
      }

      return defaultVerdict(config.mode, query);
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

function defaultVerdict(mode: PermissionMode, query: PermissionQuery): PermissionVerdict {
  if (mode === "auto") return { decision: "allow", reason: "permission mode is auto" };
  if (mode === "deny") return { decision: "deny", reason: "permission mode is deny" };

  if (query.danger === "safe" || query.danger === "read") {
    return { decision: "allow", reason: `${query.danger} calls do not need approval` };
  }
  return { decision: "ask", reason: `${query.danger} calls need approval` };
}
