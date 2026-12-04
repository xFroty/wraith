import { readFile } from "node:fs/promises";
import { resolve } from "node:path";
import {
  approvalModes,
  createConversation,
  describeTools,
  imageFromBytes,
  imagesNote,
  stopRunningProcesses,
  type Attachment,
  type Conversation,
  type RunResult,
  type SerializedError,
} from "@wraith-ai/core";
import { buildForSession, openSession, openWorkspace, sessionRuntime } from "../assemble";
import { terminalApproval } from "../approval";
import { refreshInBackground } from "../capabilities";
import { hintFor } from "../hints";
import { type CliIO, writeLine } from "../io";
import { createRenderer } from "../render";
import { sweepScratch } from "../roots";
import type { Scope } from "../trust";

/**
 * `wraith run` — one prompt, streamed, then the process ends.
 *
 * The loop yields events, something renders them, and the host writes the
 * records to a store. Agent assembly lives in `../assemble`.
 */

export interface RunOptions extends Scope {
  prompt?: string;
  json: boolean;
  yolo: boolean;
  /** Put the classifier in front of the human for this run. */
  auto: boolean;
  reasoning: boolean;
  verbose: boolean;
  model?: string;
  maxSteps?: number;
  /** Continue the newest `run` session of this project. */
  continueSession: boolean;
  /** Continue this session; it has to exist. */
  sessionId?: string;
  /** Image files to attach to the prompt, relative to `cwd`. */
  images: readonly string[];
}

export async function runCommand(io: CliIO, options: RunOptions): Promise<number> {
  const prompt = (options.prompt ?? (await io.readStdin())).trim();
  if (prompt === "") {
    writeLine(io.err, "Nothing to do: pass a prompt as an argument or pipe one in.");
    return 2;
  }

  // Read before anything starts, so a wrong path costs no session and no call.
  const attachments: Attachment[] = [];
  for (const path of options.images) {
    let bytes: Uint8Array;
    try {
      bytes = await readFile(resolve(options.cwd, path));
    } catch (error) {
      writeLine(io.err, `Cannot read --image ${path}: ${error instanceof Error ? error.message : String(error)}`);
      return 2;
    }
    attachments.push(imageFromBytes(bytes));
  }

  const workspace = await openWorkspace({ cwd: options.cwd, project: options.project });
  for (const line of workspace.notices) writeLine(io.err, line);

  // Nobody at a terminal means nobody to ask. With no handler, the core turns
  // an "ask" verdict into a refusal that says so.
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

  // Fixed for the life of the process: no keyboard can change the mode, so
  // the thunk is constant and the reachable set has exactly one member.
  const modes = approvalModes(workspace.config, {
    yolo: options.yolo,
    auto: options.auto,
    switchable: false,
  });

  // One inbox for the tasks and for the run: with two, a task would end and
  // nobody would hear.
  const runtime = sessionRuntime(workspace, session);
  // What the last process left running is gone; the model hears so with this prompt.
  if (!opened.startedFresh) runtime.tasks.recover((await workspace.store.records(session.id)) ?? []);

  // A resumed session carries on with its own model and effort unless
  // `--model` names another.
  const { built, notice } = await buildForSession(workspace, {
    session,
    tasks: runtime.tasks,
    subagents: runtime.subagents,
    mode: () => modes.initial,
    modes: modes.reachable,
    ...(options.model === undefined ? {} : { model: options.model }),
    ...(options.maxSteps === undefined ? {} : { maxSteps: options.maxSteps }),
    ...(terminal === undefined ? {} : { human: terminal.handler }),
  });
  if (notice !== undefined) writeLine(io.err, notice);
  const imageNote = attachments.length === 0 ? undefined : imagesNote(built.agent.model);
  if (imageNote !== undefined) writeLine(io.err, imageNote);

  // The session id has to be discoverable from the first invocation or a script
  // cannot come back to it. `--json` carries it on run-start; text mode writes
  // it to stderr, so a redirected stdout stays a clean document.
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
    // src)` rather than as its arguments.
    tools: describeTools(built.tools.entries),
    hint: hintFor,
    progress: io.colour && !options.json,
    // A pipe has no width, and wrapping to a guess would put hard line breaks
    // into a file somebody is going to reflow anyway.
    ...(io.colour && typeof process.stdout.columns === "number"
      ? { width: Math.max(40, Math.min(process.stdout.columns - 1, 100)) }
      : {}),
  });

  // The same inbox as the tasks': with two, a task would end and nobody would hear.
  const chat = createConversation({
    agent: built.agent,
    session,
    store: workspace.store,
    inbox: runtime.inbox,
    // One prompt, one answer: a task that ends afterwards waits for the next run.
    // Agents are the exception, and this command wakes the model for them itself.
    wake: false,
  });
  let ended: RunResult | undefined;
  let failed: SerializedError | undefined;
  chat.subscribe((event) => {
    if (event.type === "turn-end") ended = event.result;
    else if (event.type === "turn-error") failed = event.error;
    else if (event.type !== "turn-start") renderer.handle(event);
  });
  // A script reading `--json` gets what the agents do as well, each event marked
  // with the run that asked for it. Never their records: those belong to their
  // own sessions, and a script that stores every `record` would store them here.
  if (options.json) {
    runtime.subagents.subscribe(({ event }) => {
      if (event.type === "turn-start" || event.type === "turn-end" || event.type === "turn-error") return;
      if (event.type !== "record") renderer.handle(event);
    });
  }
  const interrupted = new AbortController();
  const stopInterrupting = interruptOnce(() => {
    interrupted.abort();
    chat.abort();
  }, io);

  // Started once the run is committed, so a stale catalog costs nobody a wait.
  refreshInBackground(workspace.catalog);
  void sweepScratch();

  try {
    await chat.send({ text: prompt, attachments });

    // An agent's report is the rest of the answer, so the run is not over while
    // one works: ended here, the agents would be stopped and their work lost.
    const over = (): boolean =>
      interrupted.signal.aborted ||
      failed !== undefined ||
      ended?.reason === "aborted" ||
      ended?.reason === "error";
    while (!over()) {
      if (runtime.inbox.wakes()) {
        await wokenTurn(chat);
        continue;
      }
      if (!runtime.subagents.list().some((agent) => agent.working)) break;
      await runtime.tasks.wait({ timeoutMs: AGENT_WAIT_MS, signal: interrupted.signal });
    }
    renderer.finish();

    // What is still running is stopped, and the log says so for whoever
    // continues the session.
    await runtime.subagents.close();
    runtime.tasks.close();
    await chat.close();

    if (failed !== undefined) {
      writeLine(io.err, `${failed.code}: ${failed.message}`);
      return 1;
    }
    // A script has only the exit status to tell a refused turn from an answer.
    const reason = ended?.reason;
    return reason === "aborted" ? 130 : reason === "error" ? 1 : 0;
  } finally {
    runtime.tasks.close();
    stopInterrupting();
    terminal?.close();
    await built.close();
    await workspace.mcp.close();
  }
}

/** How long one look at the agents may take; the loop looks again while any works. */
const AGENT_WAIT_MS = 60_000;

/** Starts a run for what waits in the inbox, and settles when that run is over. */
function wokenTurn(chat: Conversation): Promise<void> {
  return new Promise((resolve) => {
    const off = chat.subscribe((event) => {
      if (event.type !== "turn-end" && event.type !== "turn-error") return;
      off();
      resolve();
    });
    chat.wake();
  });
}

/**
 * First interrupt cancels the run, so the loop can finish its records and the
 * log closes properly. A second one means the first did not take: the process
 * exits at once, without tidying up.
 */
function interruptOnce(cancel: () => void, io: CliIO): () => void {
  let cancelled = false;
  const onSignal = (): void => {
    if (cancelled) {
      stopRunningProcesses();
      process.exit(130);
    }
    cancelled = true;
    writeLine(io.err, "\ninterrupted — finishing the current step, press Ctrl+C again to force");
    cancel();
  };

  process.on("SIGINT", onSignal);
  return () => void process.off("SIGINT", onSignal);
}
