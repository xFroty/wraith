import { describeTools, run, stopRunningProcesses } from "@wraith-ai/core";
import { buildForSession, openSession, openWorkspace } from "../assemble";
import { approvalModes, terminalApproval } from "../approval";
import { refreshInBackground } from "../capabilities";
import { hintFor } from "../hints";
import { type CliIO, writeLine } from "../io";
import { createRenderer } from "../render";
import { sweepScratch } from "../roots";
import type { Scope } from "../trust";

/**
 * `wraith run` — one prompt, streamed, then the process ends.
 *
 * This is the command the whole of M5 exists for, and the shape every other
 * front end is a variation of: the loop yields events, something renders them,
 * the host writes the records to a store.
 *
 * What this file is *not* is the place where an agent gets put together. That
 * moved to `../assemble` in M7, because the TUI needs to do it twice in one
 * process and this command needs it once — and a function shaped around "once,
 * on the way to a renderer" has no second call to give (§8.3.1).
 */

export interface RunOptions extends Scope {
  prompt?: string;
  json: boolean;
  yolo: boolean;
  /** Put the classifier in front of the human for this run (§5.13). */
  auto: boolean;
  reasoning: boolean;
  verbose: boolean;
  model?: string;
  maxSteps?: number;
  /** Continue the newest `run` session of this project. */
  continueSession: boolean;
  /** Continue this session; it has to exist. */
  sessionId?: string;
}

export async function runCommand(io: CliIO, options: RunOptions): Promise<number> {
  const prompt = (options.prompt ?? (await io.readStdin())).trim();
  if (prompt === "") {
    writeLine(io.err, "Nothing to do: pass a prompt as an argument or pipe one in.");
    return 2;
  }

  const workspace = await openWorkspace({ cwd: options.cwd, project: options.project });
  for (const line of workspace.notices) writeLine(io.err, line);

  // Nobody at a terminal means nobody to ask. The core turns an "ask" verdict
  // with no handler into a refusal that says so, which is a better answer than
  // a prompt written into a pipe where no one will ever see it (§8.2.3).
  const terminal = io.interactive ? terminalApproval(io) : undefined;

  // A missing session leaves as `session/not-found`; main maps the code to an
  // exit status, so this command never decides one for itself.
  const opened = await openSession(workspace.store, {
    source: "run",
    place: workspace.paths,
    continueSession: options.continueSession,
    ...(options.sessionId === undefined ? {} : { sessionId: options.sessionId }),
  });
  const session = opened.session;

  // Fixed for the life of the process: this command has no keyboard to change
  // the mode with, so the thunk the builder asks for is a constant one and the
  // reachable set has exactly one member (§8.3.1, rule 6).
  const modes = approvalModes(workspace.config, {
    yolo: options.yolo,
    auto: options.auto,
    switchable: false,
  });

  // A resumed session carries on with its own model and effort unless
  // `--model` names another (§5.9.1).
  const { built, notice } = await buildForSession(workspace, {
    session,
    mode: () => modes.initial,
    modes: modes.reachable,
    ...(options.model === undefined ? {} : { model: options.model }),
    ...(options.maxSteps === undefined ? {} : { maxSteps: options.maxSteps }),
    ...(terminal === undefined ? {} : { human: terminal.handler }),
  });
  if (notice !== undefined) writeLine(io.err, notice);

  // The session id has to be discoverable from the first invocation or a script
  // cannot come back to it. In `--json` it rides on run-start; in text mode it
  // goes to stderr, so redirecting stdout still yields a clean document.
  if (!options.json) {
    const note = opened.startedFresh && options.continueSession ? " (nothing to continue)" : "";
    writeLine(io.err, `session ${session.id}${note}`);
  }

  const renderer = createRenderer(io, {
    json: options.json,
    reasoning: options.reasoning,
    verbose: options.verbose,
    // The prompt shows the question and the answer as they happen; rendering
    // the events too would say both a second time.
    approvalsPromptedElsewhere: terminal !== undefined,
    // What the tools say about themselves, so a call reads as `grep(TODO in
    // src)` rather than as its arguments (§8.1).
    tools: describeTools(built.tools.entries),
    hint: hintFor,
    progress: io.colour && !options.json,
    // A pipe has no width, and wrapping to a guess would put hard line breaks
    // into a file somebody is going to reflow anyway.
    ...(io.colour && typeof process.stdout.columns === "number"
      ? { width: Math.max(40, Math.min(process.stdout.columns - 1, 100)) }
      : {}),
  });

  const controller = new AbortController();
  const stopInterrupting = interruptOnce(controller, io);

  // Started once the run is committed, so a stale catalog costs nobody a wait.
  refreshInBackground(workspace.catalog);
  void sweepScratch();

  try {
    const stream = run(built.agent, { session, prompt }, { signal: controller.signal });

    let step = await stream.next();
    while (step.done !== true) {
      renderer.handle(step.value);
      step = await stream.next();
    }
    renderer.finish();

    // Written after the run rather than during it: the loop produces records
    // and stores nothing itself, so this is the only place the log grows (§5.7).
    await workspace.store.append(session.id, step.value.records);

    return step.value.reason === "aborted" ? 130 : 0;
  } finally {
    stopInterrupting();
    terminal?.close();
    await built.close();
  }
}

/**
 * First interrupt cancels the run, so the loop can finish its records and the
 * log closes properly. A second one means the first did not take, and then
 * leaving is more useful than being tidy.
 */
function interruptOnce(controller: AbortController, io: CliIO): () => void {
  const onSignal = (): void => {
    if (controller.signal.aborted) {
      stopRunningProcesses();
      process.exit(130);
    }
    writeLine(io.err, "\ninterrupted — finishing the current step, press Ctrl+C again to force");
    controller.abort();
  };

  process.on("SIGINT", onSignal);
  return () => void process.off("SIGINT", onSignal);
}
