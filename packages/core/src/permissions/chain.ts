import type { ApprovalHandler } from "./types";

/**
 * Several approval handlers, asked in order until one answers.
 *
 * The rule is one line: **an answer ends the chain, silence travels on.** A
 * decision — approved or denied — settles the question and no later handler is
 * consulted; only `undefined`, which means "I could not decide", reaches the
 * next one. When nobody answers, the chain answers nothing, and the registry
 * reads that the way it reads a missing handler: refused, recorded as
 * `unattended`, never as the user's refusal.
 *
 * That direction is the whole design of automatic approval (§5.13). A refusal
 * is an answer because it goes back to the model as a tool result and the model
 * takes another route — waking a person for each one would make `--auto` add
 * prompts instead of removing them, and would leave the classifier's escalation
 * counter with nothing to count. A handler that could not reach its model, on
 * the other hand, has decided nothing, and pretending otherwise is what leaves
 * an agent refusing everything for as long as a provider is down.
 *
 * It lives in the core rather than in the CLI because every host would
 * otherwise write this same loop, and some of them would get that distinction
 * backwards. What stays the host's decision is the *order* — which handler is
 * cheap, which one is a person, whether there is a person at all.
 */
/**
 * Chaining handlers you definitely have gives a handler you definitely have.
 * The `undefined` slots exist for the common host shape — "a person, if there
 * is a terminal" — and only that form can answer with no handler at all.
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
