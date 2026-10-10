import { createPermissionPolicy, type PolicyOptions } from "./policy";
import type {
  PermissionPolicy,
  PermissionPolicyInput,
  PermissionRule,
  WorkspaceWrites,
} from "./types";

/**
 * Permissions a running session has changed, over what its config file says.
 *
 * `mode` is not here: it is read late, separately. The classifier is not here
 * either, since composing one needs the network, and this layer must stay
 * synchronous.
 */
export interface SessionPermissions {
  workspaceWrites?: WorkspaceWrites;
  /**
   * Added to the base's rules. Never a replacement for them.
   */
  rules?: readonly PermissionRule[];
}

/**
 * A policy that answers from the config file until the session overrides it.
 * Each composed policy is immutable; only which one answers can change. A
 * session changes its permissions in the middle of a turn, where the agent
 * cannot be rebuilt: a rebuild closes the tool registry the turn is using.
 *
 * - Rules are appended, never substituted: a session may not drop a `deny`
 *   from the base. `overrides.rules ?? base.rules` deletes them silently.
 * - `workspaceWrites` is overridden, not merged: it is one value.
 * - Empty overrides count as absent: the base policy answers, not a copy of it.
 * - Composed policies are memoised on the identity of what `overrides` returns.
 *
 * @param overrides Asked at the moment a call needs deciding, never captured.
 *   Must return a new object on any change: a mutated one keeps its identity,
 *   so the old policy keeps answering, silently.
 */
export function createLayeredPolicy(
  base: PermissionPolicyInput,
  overrides: () => SessionPermissions | undefined,
  options: PolicyOptions,
): PermissionPolicy {
  const fromBase = createPermissionPolicy(base, options);

  let lastOverrides: SessionPermissions | undefined;
  let lastPolicy = fromBase;

  const current = (): PermissionPolicy => {
    const session = overrides();
    if (session === undefined || isEmpty(session)) return fromBase;

    if (session !== lastOverrides) {
      lastOverrides = session;
      lastPolicy = createPermissionPolicy(
        {
          ...base,
          ...(session.workspaceWrites === undefined
            ? {}
            : { workspaceWrites: session.workspaceWrites }),
          rules: [...base.rules, ...(session.rules ?? [])],
        },
        options,
      );
    }

    return lastPolicy;
  };

  return { decide: (query) => current().decide(query) };
}

/** Nothing changed yet, which is what every session looks like at the start. */
function isEmpty(overrides: SessionPermissions): boolean {
  return overrides.workspaceWrites === undefined && (overrides.rules ?? []).length === 0;
}
