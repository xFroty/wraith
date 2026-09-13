import { analyzeCommand, type ApprovalRequest, type PermissionRule } from "@wraith-ai/core";

/**
 * "Stop asking me about this" — what it would mean for the call on the card.
 *
 * Two shapes, because the answer is not one thing. For a shell line it is a
 * rule; for a write inside the workspace it is `permissions.workspaceWrites`,
 * which exists precisely because writing that rule by hand is the setting
 * nobody changes (§5.6). Both are computed here so the card can show what it is
 * about to write *before* it writes it — a glob nobody read is a permission
 * nobody knows they granted.
 *
 * Deliberately absent rather than approximate:
 *
 *   - **compound lines.** `analyzeCommand` splits `a && b` into two commands and
 *     the policy judges each; a standing grant derived from the line would be a
 *     grant for whichever half the reader noticed. One segment, or no offer.
 *   - **anything the text does not settle.** A line using `sudo`, `xargs` or a
 *     shell variable comes back with `concerns`, and the policy caps a
 *     rule-derived `allow` at `ask` for exactly that reason — so the row would
 *     promise something the next call would not honour.
 *   - **writes with no declared path.** Where it lands is what has not been
 *     established, and that is the one case the setting must not cover.
 */

export interface StandingGrant {
  /** The card row's label. */
  label: string;
  /** Written into the transcript when it is granted, so the grant is legible. */
  description: string;
  /** Added to this session's rules, and to the config file. */
  rule?: PermissionRule;
  /** A settings path to flip instead, for writes inside the workspace. */
  setting?: { path: string; value: unknown };
}

/** Tools whose standing answer is the workspace-writes knob, not a rule. */
const WRITE_TOOLS = new Set(["write_file", "edit_file"]);

/** A token safe to put in a pattern: no glob syntax, no quoting to preserve. */
const PLAIN_TOKEN = /^[A-Za-z0-9][\w.@+-]*$/;

export function standingGrant(request: ApprovalRequest): StandingGrant | undefined {
  if (WRITE_TOOLS.has(request.toolName)) {
    if ((request.claim.paths ?? []).length === 0) return undefined;
    return {
      label: "always allow writing inside this workspace",
      description: "writes inside the workspace no longer ask",
      setting: { path: "permissions.workspaceWrites", value: "allow" },
    };
  }

  const command = request.claim.command;
  if (command === undefined) return undefined;

  const { segments, concerns } = analyzeCommand(command);
  if (segments.length !== 1 || concerns.length > 0) return undefined;

  const pattern = patternFor(segments[0] as string);
  if (pattern === undefined) return undefined;

  const rule: PermissionRule = { tool: request.toolName, command: pattern, decision: "allow" };
  return {
    label: `always allow \`${pattern}\``,
    description: `${request.toolName} commands matching \`${pattern}\` no longer ask`,
    rule,
  };
}

/**
 * The command's roots, as a pattern: the program, plus a subcommand when there
 * is a plain one.
 *
 * Keeping the subcommand is the difference between granting `git status` and
 * granting `git push --force`; dropping it is the mistake gemini-cli's
 * `getPolicyUpdateOptions` avoids by deriving from roots rather than from the
 * line. Patterns match a single segment and match flat, so `*` runs to the end
 * of that one command and no further.
 */
function patternFor(segment: string): string | undefined {
  const tokens = segment.split(/\s+/).filter((token) => token !== "");
  const program = tokens[0];
  if (program === undefined || !PLAIN_TOKEN.test(program)) return undefined;

  const second = tokens[1];
  const subcommand = second !== undefined && PLAIN_TOKEN.test(second) ? ` ${second}` : "";
  return `${program}${subcommand}*`;
}
