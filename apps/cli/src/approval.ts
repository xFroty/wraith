import { createInterface, type Interface } from "node:readline/promises";
import type { ApprovalHandler, ApprovalRequest, ApprovalResolution } from "@wraith-ai/core";
import { oneLine, themeFor } from "@wraith-ai/ui-kit";
import { type CliIO, writeLine } from "./io";

/**
 * The person at the terminal, as an `ApprovalHandler`.
 *
 * Chosen here rather than wired into the run, because M5.5 puts a classifier in
 * front of this one and the composition has to be a decision made in one place
 * (§8.2.3). A handler is installed only when somebody could actually answer:
 * with no terminal there is nobody to ask, and the core already turns that into
 * a refusal that says so instead of blaming the user.
 *
 * The prompt goes to stderr on purpose. stdout carries the run's output and may
 * be redirected to a file; a question written there would be invisible to the
 * person expected to answer it.
 */

export interface TerminalApproval {
  handler: ApprovalHandler;
  close(): void;
}

export interface TerminalApprovalOptions {
  /**
   * Asks the question and returns the answer. Injectable because the default
   * needs a real terminal, and "anything that is not a yes is a no" is a rule
   * that must not be allowed to drift untested.
   */
  question?: (prompt: string) => Promise<string>;
}

const ALWAYS = "a";
const YES = new Set(["y", "yes"]);

export function terminalApproval(
  io: CliIO,
  options: TerminalApprovalOptions = {},
): TerminalApproval {
  const theme = themeFor({ colour: io.colour });
  let readline: Interface | undefined;
  let approveEverything = false;

  const askQuestion = async (prompt: string): Promise<string> => {
    if (options.question !== undefined) return options.question(prompt);
    readline ??= createInterface({ input: process.stdin, output: process.stderr });
    return readline.question(prompt);
  };

  const ask = async (request: ApprovalRequest): Promise<ApprovalResolution> => {
    if (approveEverything) {
      return { decision: "approved", reason: "approved for the rest of this run" };
    }

    writeLine(io.err);
    writeLine(io.err, theme.warning(`${request.toolName} wants to run:`));
    writeLine(io.err, `  ${request.summary}`);
    const input = oneLine(request.input, 200);
    if (input !== "") writeLine(io.err, theme.dim(`  ${input}`));

    const answer = (await askQuestion(`allow? [y/N/${ALWAYS}=always] `)).trim().toLowerCase();

    if (answer === ALWAYS) {
      approveEverything = true;
      return { decision: "approved", reason: "approved for the rest of this run" };
    }
    // Anything that is not clearly a yes is a no. A permission prompt that
    // treats a stray keypress as consent is worse than no prompt at all.
    return YES.has(answer)
      ? { decision: "approved" }
      : { decision: "denied", reason: "the user declined at the prompt" };
  };

  return {
    handler: ask,
    close: () => {
      readline?.close();
      readline = undefined;
    },
  };
}

/**
 * Composing handlers is `chainApproval` from the core — every host needs the
 * same loop, and the rule inside it ("an answer ends the chain, silence travels
 * on") is too easy to get backwards to leave in each of them. What stays here
 * is the only part that is this application's decision: who is in the chain,
 * and in what order (see `commands/run.ts`).
 */
