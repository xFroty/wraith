import { readFile } from "node:fs/promises";
import { resolve } from "node:path";
import {
  approvalModes,
  createConversation,
  imageFromBytes,
  serializeError,
  stopRunningProcesses,
  toUserInput,
  type ApprovalDecision,
  type ApprovalHandler,
  type ApprovalResolution,
  type Attachment,
  type UserInput,
} from "@wraith-ai/core";
import { buildForSession, openSession, openWorkspace, sessionRuntime } from "../assemble";
import { refreshInBackground } from "../capabilities";
import { type CliIO, writeLine } from "../io";
import { sweepScratch } from "../roots";
import type { Scope } from "../trust";

/**
 * `wraith rpc` — one conversation driven by another program.
 *
 * Commands arrive on stdin as JSON lines. Events, and one `response` to each
 * command, leave on stdout as JSON lines. Closing stdin cancels the turn and ends
 * the process.
 */

export interface RpcOptions extends Scope {
  yolo: boolean;
  auto: boolean;
  model?: string;
  maxSteps?: number;
  continueSession: boolean;
  sessionId?: string;
}

/** A command the protocol refuses, as opposed to one core refused. */
class Refused extends Error {
  constructor(
    readonly code: string,
    message: string,
  ) {
    super(message);
  }
}

// A record over the type, so a decision added in core fails to compile here.
const DECISIONS: Record<ApprovalDecision, true> = { approved: true, denied: true };

interface Question {
  sessionId: string;
  answer(resolution: ApprovalResolution | undefined): void;
}

export async function rpcCommand(io: CliIO, options: RpcOptions): Promise<number> {
  const workspace = await openWorkspace({ cwd: options.cwd, project: options.project });
  for (const line of workspace.notices) writeLine(io.err, line);

  const opened = await openSession(workspace.store, {
    source: "rpc",
    place: workspace.paths,
    continueSession: options.continueSession,
    ...(options.sessionId === undefined ? {} : { sessionId: options.sessionId }),
  });
  const session = opened.session;
  const modes = approvalModes(workspace.config, {
    yolo: options.yolo,
    auto: options.auto,
    switchable: false,
  });
  const runtime = sessionRuntime(workspace, session);
  if (!opened.startedFresh) runtime.tasks.recover((await workspace.store.records(session.id)) ?? []);

  // The client answers by the id its `tool-approval-request` carried.
  const waiting = new Map<string, Question>();
  let closing = false;
  const human: ApprovalHandler = (request, context) =>
    closing
      ? Promise.resolve(undefined)
      : new Promise((answer) => waiting.set(request.approvalId, { sessionId: context.sessionId, answer }));
  const settle = (which: (question: Question) => boolean, resolution?: ApprovalResolution): void => {
    for (const [id, question] of waiting) {
      if (!which(question)) continue;
      waiting.delete(id);
      question.answer(resolution);
    }
  };

  const { built, notice } = await buildForSession(workspace, {
    session,
    tasks: runtime.tasks,
    subagents: runtime.subagents,
    mode: () => modes.initial,
    modes: modes.reachable,
    human,
    ...(options.model === undefined ? {} : { model: options.model }),
    ...(options.maxSteps === undefined ? {} : { maxSteps: options.maxSteps }),
  });
  if (notice !== undefined) writeLine(io.err, notice);

  const send = (message: object): void => writeLine(io.out, JSON.stringify(message));
  const chat = createConversation({
    agent: built.agent,
    session,
    store: workspace.store,
    inbox: runtime.inbox,
  });
  chat.subscribe(send);
  // As in `run --json`: the agents' events, never their records, which belong to their own logs.
  runtime.subagents.subscribe(({ event }) => {
    if (event.type === "turn-start" || event.type === "turn-end" || event.type === "turn-error") return;
    if (event.type !== "record") send(event);
  });

  const handle = async (command: Record<string, unknown>): Promise<object> => {
    switch (command.type) {
      case "prompt": {
        const input = await inputOf(command, options.cwd);
        const queued = chat.busy;
        void chat.send(input);
        return { queued };
      }
      case "steer": {
        const input = await inputOf(command, options.cwd);
        const started = !chat.busy;
        void chat.steer(input);
        return { started };
      }
      case "approval": {
        const { approvalId, decision, reason } = command;
        if (typeof approvalId !== "string") throw new Refused("rpc/invalid", '"approvalId" must be a string.');
        if (typeof decision !== "string" || !Object.hasOwn(DECISIONS, decision)) {
          throw new Refused("rpc/invalid", `"decision" must be one of ${Object.keys(DECISIONS).join(", ")}.`);
        }
        if (reason !== undefined && typeof reason !== "string") {
          throw new Refused("rpc/invalid", '"reason" must be a string.');
        }
        const question = waiting.get(approvalId);
        if (question === undefined) {
          throw new Refused(
            "rpc/unknown-approval",
            `Nothing is waiting for an answer to "${approvalId}"; it may have been decided already.`,
          );
        }
        waiting.delete(approvalId);
        question.answer({
          decision: decision as ApprovalDecision,
          ...(reason === undefined ? {} : { reason }),
        });
        return {};
      }
      case "abort": {
        const cancelled = chat.abort();
        // Only this conversation's questions: an agent at work goes on working.
        settle((question) => question.sessionId === chat.session.id, {
          decision: "denied",
          reason: "the turn was cancelled before this was answered",
        });
        return { cancelled };
      }
      default:
        throw new Refused("rpc/unknown-command", `Unknown command "${String(command.type)}".`);
    }
  };

  const reply = async (line: string): Promise<void> => {
    if (line.trim() === "") return;
    let command: unknown;
    try {
      command = JSON.parse(line);
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      send({ type: "response", ok: false, error: { code: "rpc/parse", message: `Not JSON: ${message}` } });
      return;
    }
    if (!isObject(command) || typeof command.type !== "string") {
      send({
        type: "response",
        ok: false,
        error: { code: "rpc/invalid", message: 'A command is a JSON object with a string "type".' },
      });
      return;
    }

    const id = command.id;
    const head = {
      type: "response",
      ...(typeof id === "string" || typeof id === "number" ? { id } : {}),
      command: command.type,
    };
    try {
      if (id !== undefined && typeof id !== "string" && typeof id !== "number") {
        throw new Refused("rpc/invalid", '"id" must be a string or a number.');
      }
      send({ ...head, ok: true, ...(await handle(command)) });
    } catch (error) {
      const failure =
        error instanceof Refused ? { code: error.code, message: error.message } : serializeError(error);
      send({ ...head, ok: false, error: failure });
    }
  };

  // The client learns the session before it sends anything, so it can come back to it.
  send({ type: "ready", sessionId: session.id, resumed: !opened.startedFresh });

  refreshInBackground(workspace.catalog);
  void sweepScratch();

  const signalled = onSignal();
  try {
    const consume = async (): Promise<"eof"> => {
      for await (const line of io.readLines()) await reply(line);
      return "eof";
    };
    const ended = await Promise.race([consume(), signalled.promise]);

    // Nobody is left to answer, so every open question and every later one goes unanswered.
    closing = true;
    chat.abort();
    settle(() => true);
    await runtime.subagents.close();
    runtime.tasks.close();
    await chat.close();
    return ended === "signal" ? 130 : 0;
  } finally {
    runtime.tasks.close();
    signalled.stop();
    await built.close();
    await workspace.mcp.close();
  }
}

/** A prompt from a command's `text` and `images`, read and checked before it is sent. */
async function inputOf(command: Record<string, unknown>, cwd: string): Promise<UserInput> {
  const { text, images } = command;
  if (typeof text !== "string" || text.trim() === "") {
    throw new Refused("rpc/invalid", '"text" must be a non-empty string.');
  }
  if (images !== undefined && (!Array.isArray(images) || !images.every((path) => typeof path === "string"))) {
    throw new Refused("rpc/invalid", '"images" must be a list of paths.');
  }
  const attachments: Attachment[] = [];
  for (const path of (images ?? []) as string[]) {
    let bytes: Uint8Array;
    try {
      bytes = await readFile(resolve(cwd, path));
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      throw new Refused("rpc/invalid", `Cannot read image ${path}: ${message}`);
    }
    attachments.push(imageFromBytes(bytes));
  }
  // Throws the `attachment/*` refusal core would give, while the client can still be told.
  return toUserInput({ text, attachments });
}

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/**
 * The first SIGINT or SIGTERM ends the session as closing stdin does. A second
 * means the first did not take, and the process exits at once.
 */
function onSignal(): { promise: Promise<"signal">; stop(): void } {
  let received = false;
  let fire: (value: "signal") => void = () => {};
  const promise = new Promise<"signal">((resolve) => {
    fire = resolve;
  });
  const handler = (): void => {
    if (received) {
      stopRunningProcesses();
      process.exit(130);
    }
    received = true;
    fire("signal");
  };
  process.on("SIGINT", handler);
  process.on("SIGTERM", handler);
  return {
    promise,
    stop: () => {
      process.off("SIGINT", handler);
      process.off("SIGTERM", handler);
    },
  };
}
