import { createInterface, type Interface } from "node:readline/promises";
import type {
  ApprovalHandler,
  ApprovalRequest,
  ApprovalResolution,
  Config,
} from "@wraith-ai/core";
import { formatChange, oneLine, themeFor } from "@wraith-ai/ui-kit";
import { type CliIO, writeLine } from "./io";

/**
 * The person at the terminal, as an `ApprovalHandler`.
 *
 * The handler is installed only when somebody could answer: with no terminal
 * there is nobody to ask, and the core turns that into a refusal that says so.
 *
 * The prompt goes to stderr: stdout may be redirected to a file, and a question
 * written there would be invisible to the person answering.
 */

export interface TerminalApproval {
  handler: ApprovalHandler;
  close(): void;
}

export interface TerminalApprovalOptions {
  /**
   * Asks the question and returns the answer. Injectable because the default
   * needs a real terminal.
   */
  question?: (prompt: string) => Promise<string>;
  /** The terminal to ask on; stdin and stderr when left out. */
  streams?: { input: NodeJS.ReadableStream; output: NodeJS.WritableStream };
  /** What Ctrl+C at the prompt does besides refusing; raises SIGINT when left out. */
  interrupt?: () => void;
}

const ALWAYS = "a";
const YES = new Set(["y", "yes"]);

export function terminalApproval(
  io: CliIO,
  options: TerminalApprovalOptions = {},
): TerminalApproval {
  const theme = themeFor({ colour: io.colour, depth: io.colourDepth });
  let readline: Interface | undefined;
  let approveEverything = false;

  // One interface per question: Ctrl+C closes it, and a closed one kept
  // around would fail every question after. No answer means Ctrl+C.
  const askQuestion = async (prompt: string): Promise<string | undefined> => {
    if (options.question !== undefined) return options.question(prompt);
    const asking = createInterface({
      input: options.streams?.input ?? process.stdin,
      output: options.streams?.output ?? process.stderr,
    });
    readline = asking;
    try {
      return await new Promise<string | undefined>((resolve, reject) => {
        asking.once("SIGINT", () => resolve(undefined));
        asking.question(prompt).then(resolve, reject);
      });
    } finally {
      asking.close();
      readline = undefined;
    }
  };

  const ask = async (request: ApprovalRequest): Promise<ApprovalResolution> => {
    if (approveEverything) {
      return { decision: "approved", reason: "approved for the rest of this run" };
    }

    writeLine(io.err);
    writeLine(io.err, theme.warning(`${request.toolName} wants to run:`));
    writeLine(io.err, `  ${request.summary}`);
    // What will change beats the raw arguments, which for a write are a file
    // body in JSON.
    if (request.change !== undefined) {
      for (const line of formatChange(request.change, { theme })) writeLine(io.err, `  ${line}`);
    } else {
      const input = oneLine(request.input, 200);
      if (input !== "") writeLine(io.err, theme.dim(`  ${input}`));
    }

    const typed = await askQuestion(`allow? [y/N/${ALWAYS}=always] `);
    if (typed === undefined) {
      // Raw mode kept Ctrl+C from becoming a signal, so it is passed on by hand.
      (options.interrupt ?? (() => process.emit("SIGINT")))();
      return { decision: "denied", reason: "interrupted at the prompt" };
    }
    const answer = typed.trim().toLowerCase();

    if (answer === ALWAYS) {
      approveEverything = true;
      return { decision: "approved", reason: "approved for the rest of this run" };
    }
    // Anything that is not clearly a yes is a no, so a stray keypress is not
    // consent.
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
 * Composing handlers is `chainApproval` from the core: an answer ends the
 * chain, and silence (no answer) passes to the next handler. Who is in the
 * chain, and in what order, is this application's decision (see
 * `commands/run.ts`).
 */

/**
 * Who answers a permission question, as the front ends name it. Not the core's
 * `PermissionMode`, which has a `deny` value.
 */
export type ApprovalMode = "ask" | "auto" | "yolo";

export interface ApprovalModes {
  /** Where this process starts. */
  initial: ApprovalMode;
  /**
   * Every mode this process can reach. Decided at launch and never widened:
   * `yolo` is in the set only when a flag or the config file put it there, so
   * no keystroke can reach it.
   */
  reachable: readonly ApprovalMode[];
}

export interface ApprovalModeOptions {
  yolo: boolean;
  auto: boolean;
  /** Whether the front end can switch at all. `run` cannot; the TUI can. */
  switchable: boolean;
}

/**
 * The launch-time half of the permission mode: where we start, and what the
 * keyboard may reach. `classifier.enabled` folds into the mode and is not read
 * again, so the mode is the single truth about who answers. Otherwise the
 * status bar could say `ask` while a model decides, and switching to `ask`
 * would turn nothing off.
 */
export function approvalModes(config: Config, options: ApprovalModeOptions): ApprovalModes {
  // A config file that already says yolo leaves nothing to switch to: `ask` and
  // `auto` would both run the configured policy, which passes everything.
  if (config.permissions.mode === "yolo") return { initial: "yolo", reachable: ["yolo"] };

  const initial: ApprovalMode = options.yolo
    ? "yolo"
    : options.auto || config.permissions.classifier.enabled
      ? "auto"
      : "ask";

  if (!options.switchable) return { initial, reachable: [initial] };
  return { initial, reachable: options.yolo ? ["ask", "auto", "yolo"] : ["ask", "auto"] };
}
