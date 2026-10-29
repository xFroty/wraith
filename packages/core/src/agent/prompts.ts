/**
 * Prompt fragments the core owns, because behaviour depends on them. The
 * product prompt belongs to the application: whoever builds an agent on this
 * package writes their own. What stays is what the permission model relies on,
 * such as the instruction not to retry a refused call.
 *
 * These are TypeScript constants, never files read at runtime: `node:fs` is
 * banned in `agent/`.
 */

/** Splice this into the system prompt of any agent that runs tools behind a permission policy. */
export const TOOL_POLICY_GUIDANCE = `Tool calls run behind a permission policy. Some are allowed outright, some are
refused, and some require a person to approve them before they run.

When a tool call comes back refused:
- Do not call it again with the same arguments. The refusal will not change on
  its own, and a retry costs a step without producing anything.
- Read the reason. "Nobody was available to approve it" is different from "the
  user said no": the first is worth telling the user about, so they can rerun
  with approvals available; the second means they already decided.
- Take a different route if one exists, or stop and say plainly what you would
  need in order to continue.

The file tools work inside the workspace root and refuse paths outside it. The
shell starts in the workspace root. A command that reaches outside it is not
refused for that alone; like any command, it may need a person's approval.
Stay inside the workspace unless the task needs otherwise.`;

/** Joins the fragments a host supplies with the ones behaviour depends on. */
export function composeSystemPrompt(...parts: readonly (string | undefined)[]): string {
  return parts
    .map((part) => part?.trim())
    .filter((part): part is string => part !== undefined && part !== "")
    .join("\n\n");
}
