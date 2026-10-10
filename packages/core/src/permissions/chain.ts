import type { ApprovalHandler } from "./types";

/**
 * Asks handlers in order until one answers. A decision, approved or denied,
 * ends the chain; only `undefined` ("I could not decide") moves on. If none
 * answers, the chain returns `undefined`, which the registry reads as a missing
 * handler: refused, recorded as `unattended`, never as the user's.
 *
 * A refusal is an answer: waking a person for each one would make `--auto` add
 * prompts instead of removing them, and the escalation counter would have
 * nothing to count. A handler that cannot reach its model returns `undefined`,
 * since it has decided nothing; pretending otherwise would leave an agent
 * refusing everything while a provider is down. The host chooses the order:
 * which handler is cheap, which is a person, and whether there is one at all.
 */
/**
 * Given only handlers that are present, the result is a handler. The
 * `undefined` slots are for a host with a person only if there is a terminal;
 * only this form can return no handler at all.
 */
export function chainApproval(
  first: ApprovalHandler,
  ...rest: readonly ApprovalHandler[]
): ApprovalHandler;
export function chainApproval(
  ...handlers: readonly (ApprovalHandler | undefined)[]
): ApprovalHandler | undefined;
export function chainApproval(
  ...handlers: readonly (ApprovalHandler | undefined)[]
): ApprovalHandler | undefined {
  const present = handlers.filter((handler): handler is ApprovalHandler => handler !== undefined);
  if (present.length === 0) return undefined;
  if (present.length === 1) return present[0];

  return async (request, context) => {
    for (const handler of present) {
      const answer = await handler(request, context);
      if (answer !== undefined) return answer;
    }
    return undefined;
  };
}
