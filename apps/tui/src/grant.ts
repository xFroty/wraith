import {
  analyzeCommand,
  hostOf,
  type ApprovalRequest,
  type PermissionRule,
} from "@wraith-ai/core";

/**
 * What "stop asking me about this" would mean for the call on the card, shown
 * before anything is written. Three shapes: a rule for a shell line,
 * `permissions.workspaceWrites` for a write inside the workspace, or a rule for
 * the host of a call that leaves the machine.
 *
 * No grant, so no row, for a compound line (a grant would cover one half only),
 * for a line with `concerns` (`sudo`, `xargs`, shell variables), because the
 * policy caps a rule-derived `allow` at `ask` and the row would promise
 * something the next call would not honour, and for a write with no declared
 * path.
 */

export interface StandingGrant {
  /** The card row's label. */
  label: string;
  /** Written into the transcript when it is granted. */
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
  if (command === undefined) return networkGrant(request);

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
 * A call that leaves the machine: a rule for the host it names, or for the whole
 * tool when it names none — a search has no address to narrow the grant to.
 *
 * The host, never the address: a grant for one page would ask again at the
 * next, and one for a prefix of the text would cover `docs.rs@evil.com`.
 */
function networkGrant(request: ApprovalRequest): StandingGrant | undefined {
  if (request.danger !== "network") return undefined;

  const url = request.claim.url;
  if (url === undefined) {
    return {
      label: `always allow \`${request.toolName}\``,
      description: `${request.toolName} no longer asks`,
      rule: { tool: request.toolName, decision: "allow" },
    };
  }

  // An address nobody can read a host out of gets no offer; the tool refuses it anyway.
  const host = hostOf(url);
  if (host === undefined) return undefined;

  return {
    label: `always allow fetching from \`${host}\``,
    description: `${request.toolName} from ${host} no longer asks`,
    rule: { tool: request.toolName, domain: host, decision: "allow" },
  };
}

/**
 * The pattern for a command: its program, plus the subcommand when that is a
 * plain token. Without the subcommand, a grant for `git status` would cover
 * `git push --force` too. A pattern matches one segment: `*` runs to the end
 * of that segment and no further.
 */
function patternFor(segment: string): string | undefined {
  const tokens = segment.split(/\s+/).filter((token) => token !== "");
  const program = tokens[0];
  if (program === undefined || !PLAIN_TOKEN.test(program)) return undefined;

  const second = tokens[1];
  const subcommand = second !== undefined && PLAIN_TOKEN.test(second) ? ` ${second}` : "";
  return `${program}${subcommand}*`;
}
