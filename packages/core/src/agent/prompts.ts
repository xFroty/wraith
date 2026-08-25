/**
 * Prompt fragments the core owns because behaviour depends on them.
 *
 * The product prompt belongs to the application, not here: whoever builds an
 * agent on this package writes their own, and a default in the core would be a
 * personality nobody asked for (§8.2.1). What stays is the part the permission
 * model relies on — a refused call the model retries costs a whole step, and
 * §5.6 makes "do not retry" a documented requirement rather than a nicety.
 *
 * These are TypeScript constants, never files read at runtime: `node:fs` is
 * banned in `agent/`, and the binary's file-attribute import hands back a path
 * that still has to be read. Hosts embed the text; the core carries it.
 */

/**
 * Splice this into the system prompt of any agent that runs tools behind a
 * permission policy. `USING-WRAITH.md` points at it by name.
 */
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

Everything you touch is relative to the workspace root. Paths outside it are
refused by both the tools and the policy, so do not try to reach around them.`;

/** Joins the fragments a host supplies with the ones behaviour depends on. */
export function composeSystemPrompt(...parts: readonly (string | undefined)[]): string {
  return parts
    .map((part) => part?.trim())
    .filter((part): part is string => part !== undefined && part !== "")
    .join("\n\n");
}
