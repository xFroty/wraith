import { matchGlob, type GlobMode } from "../glob";
import type { PermissionRule } from "./types";

/**
 * Matching a rule against one call.
 *
 * Two things here are worth knowing before changing them:
 *
 * 1. A leading `!` negates a pattern, so `{ path: "!.git/**", decision: "allow" }`
 *    reads as "allow anywhere outside .git".
 * 2. A permissive rule must cover **every** claimed path; a restrictive one
 *    needs only **one**. Otherwise a call touching `src/a.ts` and `.git/config`
 *    would be allowed outright by a rule about `src/**`.
 * 3. Command patterns are matched flat, so `rm *` covers `rm -rf /`. Under path
 *    semantics `*` stops at a slash, which is exactly wrong for a command.
 * 4. A `domain` is compared with the host an address names, and only a call
 *    that claims an address can match one.
 */

export interface RuleTarget {
  toolName: string;
  /** Workspace-relative, posix separators. */
  paths: readonly string[];
  command?: string;
  url?: string;
}

export function matchPattern(pattern: string, value: string, mode: GlobMode = "path"): boolean {
  if (pattern.startsWith("!")) return !matchGlob(pattern.slice(1), value, mode);
  return matchGlob(pattern, value, mode);
}

/** The host an address names, as a rule compares it: lower case, no trailing dot. */
export function hostOf(url: string): string | undefined {
  try {
    const host = new URL(url).hostname.toLowerCase().replace(/\.$/, "");
    return host === "" ? undefined : host;
  } catch {
    return undefined;
  }
}

function hostMatches(pattern: string, host: string): boolean {
  const wanted = pattern.toLowerCase().replace(/\.$/, "");
  if (wanted === "*") return true;
  // Subdomains at any depth, and not the name itself.
  if (wanted.startsWith("*.")) return host.endsWith(wanted.slice(1));
  return host === wanted;
}

export function ruleMatches(rule: PermissionRule, target: RuleTarget): boolean {
  if (rule.tool !== undefined && !matchPattern(rule.tool, target.toolName)) return false;

  if (rule.domain !== undefined) {
    // The host, never the text: `https://docs.rs@evil.com/` reads as docs.rs.
    const host = target.url === undefined ? undefined : hostOf(target.url);
    if (host === undefined || !hostMatches(rule.domain, host)) return false;
  }

  if (rule.path !== undefined) {
    if (target.paths.length === 0) return false;
    const matches = target.paths.filter((path) => matchPattern(rule.path as string, path));
    const needsAll = rule.decision === "allow";
    if (needsAll ? matches.length !== target.paths.length : matches.length === 0) return false;
  }

  if (rule.command !== undefined) {
    if (target.command === undefined) return false;
    if (!matchPattern(rule.command, target.command, "flat")) return false;
  }

  return true;
}

/** How the matched rule is explained to the user and to the model. */
export function describeRule(rule: PermissionRule): string {
  const parts: string[] = [];
  if (rule.tool !== undefined) parts.push(`tool ${rule.tool}`);
  if (rule.path !== undefined) parts.push(`path ${rule.path}`);
  if (rule.command !== undefined) parts.push(`command ${rule.command}`);
  if (rule.domain !== undefined) parts.push(`domain ${rule.domain}`);
  return parts.length === 0 ? "the catch-all rule" : `rule ${parts.join(" + ")}`;
}
