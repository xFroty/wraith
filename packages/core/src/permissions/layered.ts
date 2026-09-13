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
 * The two a front end can offer honestly. `mode` is not here — it has its own
 * late-read question, because a mode is one value and needs no merging — and
 * the classifier is not here either, since composing one needs the network and
 * this layer must stay synchronous (§5.13).
 */
export interface SessionPermissions {
  workspaceWrites?: WorkspaceWrites;
  /**
   * Added to the base's rules. Never a replacement for them — see the module
   * comment for why that distinction is the reason this function exists.
   */
  rules?: readonly PermissionRule[];
}

/**
 * A policy that answers out of the config file until the session says otherwise
 * (§8.2.3).
 *
 * The problem it solves: a policy is composed when the agent is built and is
 * deliberately immutable, because that is what makes a verdict reproducible
 * from the journal. But a session changes its own permissions — "allow this
 * command from now on" is answered *on the approval card, in the middle of a
 * turn* — and rebuilding the agent there is impossible: a rebuild closes the
 * tool registry the running turn is using. A grant that waited for the next
 * build would let the very next call of the command just permitted ask again.
 *
 * So what is late here is the **choice between immutable policies**, exactly as
 * it already is for the mode. Each composed policy still describes itself the
 * same way forever; only which one answers can change.
 *
 * Four rules travel with it, and each is here rather than in a host because
 * each one is reversible in silence:
 *
 *   1. **Rules are appended, never substituted.** A session may widen what it
 *      is asked about; it may not drop a `deny` somebody wrote down. Write
 *      `overrides.rules ?? base.rules` instead and the first grant from a card
 *      deletes every rule in the team's config — it compiles, it passes, and
 *      the only trace is a refusal that stops happening.
 *   2. **`workspaceWrites` is overridden**, because it is one value, not a
 *      list, and merging a single setting means taking the newer one.
 *   3. **Empty counts as absent.** A front end always holds an overrides
 *      object, empty until somebody changes something — so without this the
 *      base policy would be composed and then never consulted, replaced at the
 *      first call by a copy of itself.
 *   4. **The composed policy is memoised on the overrides object's identity**,
 *      because `decide` runs on every tool call and composing per call is work
 *      done to reach the same answer. The cost of that choice is the contract
 *      below: replace the object, never mutate it.
 *
 * @param overrides Asked at the moment a call needs deciding, never captured.
 *   **Must return a new object when anything changes** — a mutated one keeps
 *   its identity, and this function would go on answering from the policy it
 *   composed before the change, with nothing to show that it had.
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
