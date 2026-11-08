import { Buffer } from "node:buffer";
import { closeSync, mkdirSync, openSync, rmSync, writeSync } from "node:fs";
import { join } from "node:path";
import { z } from "zod";
import type { InboxQueue } from "../agent/inbox";
import { AgentError, serializeError } from "../errors";
import { toPosix } from "../paths";
import {
  type SessionRecord,
  type SessionRecordInput,
  type TaskStopper,
  unfinishedTasks,
} from "../session/format";
import { defineTool, type AgentTool, type ToolTask } from "./define";
import { SPILL_LIMIT_BYTES } from "./spill";

/**
 * Calls that outlive their turn. The tool registry opens one for every call
 * that may be deferred; it becomes a task only when the registry stops waiting.
 * From then on the conversation hears about it through the inbox.
 */

/** How much of a task's output its notice carries; the rest is in the log. */
export const TASK_TAIL_BYTES = 4 * 1024;

/** How many ended tasks a listing still shows. */
const ENDED_SHOWN = 25;

export interface TaskRegistryOptions {
  /** Live logs, one file per task. */
  dir: string;
  /** Where tasks announce themselves. */
  inbox: Pick<InboxQueue, "push">;
  /** How long a call asked into the background is given to end by itself. */
  graceMs?: number;
  newId?: (prefix: string) => string;
  now?: () => number;
}

export interface TaskSnapshot {
  id: string;
  label: string;
  toolName: string;
  startedAt: number;
  /** Absent while it runs. */
  endedAt?: number;
  status: "running" | "finished" | "failed" | "stopped";
  outputPath?: string;
}

export interface TaskRegistry {
  readonly graceMs: number;
  /** For the tool registry: a call that may outlive its turn. */
  open(spec: { toolName: string; toolCallId: string; label: string; log: boolean }): OpenTask;
  /** What a person should see: tasks in the background, and the last few that ended. */
  list(): TaskSnapshot[];
  stop(id: string, by: "user" | "model"): boolean;
  /** Called when the list changes. */
  subscribe(listener: () => void): () => void;
  /**
   * Tasks a session's log started and never ended, which this registry did not
   * run: the process that ran them is gone. Each goes to the inbox as `lost`,
   * once and without waking, and is returned. A task this registry ran is never
   * lost here, so a host that keeps tasks across conversations calls it safely.
   */
  recover(records: readonly (SessionRecord | SessionRecordInput)[]): { id: string; label: string }[];
  /** Stops what is left. Their records go to the inbox at once. */
  close(): void;
}

export interface OpenTask {
  readonly id: string;
  readonly signal: AbortSignal;
  readonly outputPath?: string;
  /** What the tool sees as `context.task`. */
  readonly context: ToolTask;
  /** What it has written so far, capped. */
  output(): string;
  /** From here on the conversation hears about it. */
  background(done: Promise<unknown>): void;
  /** The call ended in the foreground: forget it and delete its log. */
  discard(): void;
  stop(by: TaskStopper): void;
}

interface Log {
  path: string;
  descriptor: number | undefined;
  bytes: number;
  failed: boolean;
}

interface Entry {
  id: string;
  label: string;
  toolName: string;
  toolCallId: string;
  startedAt: number;
  controller: AbortController;
  log: Log | undefined;
  /** The last bytes written, and whether anything came before them. */
  tail: Buffer;
  cut: boolean;
  /** `open`: still an ordinary call. `discarded`: it ended as one. */
  status: "open" | "discarded" | TaskSnapshot["status"];
}

/** Where the log ended up, as the closing record says it. */
interface LogEnd {
  tail?: string;
  bytes?: number;
  outputPath?: string;
}

export function createTaskRegistry(options: TaskRegistryOptions): TaskRegistry {
  const now = options.now ?? Date.now;
  const entries = new Map<string, Entry>();
  const ended: TaskSnapshot[] = [];
  const listeners = new Set<() => void>();
  // Every task this registry opened, ended ones too: one whose end is still on its
  // way to the log is not lost. And every loss already said, so it is said once.
  const ran = new Set<string>();
  const announced = new Set<string>();

  const changed = (): void => {
    for (const listener of listeners) listener();
  };

  // Random, not counted: a counter restarts with the process and would land on
  // the log file of a task from the run before.
  const freshId = (): string => {
    for (;;) {
      const id = options.newId?.("task") ?? Math.random().toString(36).slice(2, 8).padEnd(6, "0");
      if (!entries.has(id)) return id;
    }
  };

  const openLog = (log: Log): void => {
    if (log.descriptor !== undefined || log.failed) return;
    try {
      mkdirSync(options.dir, { recursive: true });
      log.descriptor = openSync(log.path, "w");
    } catch {
      // A full disk costs the log, never the task.
      log.failed = true;
    }
  };

  const closeLog = (log: Log): void => {
    if (log.descriptor === undefined) return;
    try {
      closeSync(log.descriptor);
    } catch {
      log.failed = true;
    }
    log.descriptor = undefined;
  };

  const write = (entry: Entry, chunk: string | Uint8Array): void => {
    const log = entry.log;
    if (log === undefined || (entry.status !== "open" && entry.status !== "running")) return;
    const data = typeof chunk === "string" ? Buffer.from(chunk, "utf8") : Buffer.from(chunk);
    if (data.length === 0) return;

    const joined = Buffer.concat([entry.tail, data]);
    if (joined.length > TASK_TAIL_BYTES) entry.cut = true;
    entry.tail = joined.subarray(Math.max(0, joined.length - TASK_TAIL_BYTES));

    const room = SPILL_LIMIT_BYTES - log.bytes;
    if (room <= 0) return;
    openLog(log);
    if (log.descriptor === undefined) return;
    const part = data.length > room ? data.subarray(0, room) : data;
    try {
      writeSync(log.descriptor, part);
      log.bytes += part.length;
    } catch {
      log.failed = true;
    }
  };

  /** Closes the log and leaves it where the model was told it is; the host's sweep of temp takes it. */
  const settle = (entry: Entry): LogEnd => {
    const log = entry.log;
    if (log === undefined) return {};
    closeLog(log);
    if (log.failed || log.bytes === 0) return {};
    return { tail: tailText(entry.tail, entry.cut), bytes: log.bytes, outputPath: toPosix(log.path) };
  };

  const snapshot = (entry: Entry, status: TaskSnapshot["status"], outputPath?: string): TaskSnapshot => ({
    id: entry.id,
    label: entry.label,
    toolName: entry.toolName,
    startedAt: entry.startedAt,
    status,
    ...(outputPath === undefined ? {} : { outputPath }),
  });

  /** One way out of the background, so a late settlement after a stop finds nothing to do. */
  const end = (
    entry: Entry,
    how:
      | { state: "finished"; output: unknown }
      | { state: "failed"; error: unknown }
      | { state: "stopped"; by: TaskStopper },
  ): void => {
    if (entry.status !== "running") return;
    entry.status = how.state;
    const endedAt = now();
    const { tail, bytes, outputPath } = settle(entry);
    const base = {
      type: "task" as const,
      id: entry.id,
      label: entry.label,
      durationMs: endedAt - entry.startedAt,
      ...(tail === undefined ? {} : { tail }),
      ...(bytes === undefined ? {} : { bytes }),
      ...(outputPath === undefined ? {} : { outputPath }),
    };

    entries.delete(entry.id);
    ended.push({ ...snapshot(entry, how.state, outputPath), endedAt });
    if (ended.length > ENDED_SHOWN) ended.shift();

    if (how.state === "stopped") {
      options.inbox.push({ ...base, state: "stopped", by: how.by });
    } else {
      options.inbox.push(
        how.state === "finished"
          ? { ...base, state: "finished", output: how.output }
          : { ...base, state: "failed", error: serializeError(how.error) },
        { wake: true },
      );
    }
    changed();
  };

  return {
    graceMs: options.graceMs ?? 1_000,

    open(spec) {
      const id = freshId();
      const entry: Entry = {
        id,
        label: spec.label,
        toolName: spec.toolName,
        toolCallId: spec.toolCallId,
        startedAt: now(),
        controller: new AbortController(),
        log: spec.log
          ? { path: join(options.dir, `${id}.log`), descriptor: undefined, bytes: 0, failed: false }
          : undefined,
        tail: Buffer.alloc(0),
        cut: false,
        status: "open",
      };
      entries.set(id, entry);
      ran.add(id);
      const outputPath = entry.log === undefined ? undefined : toPosix(entry.log.path);

      return {
        id,
        signal: entry.controller.signal,
        ...(outputPath === undefined ? {} : { outputPath }),
        context: {
          id,
          get background() {
            return entry.status !== "open" && entry.status !== "discarded";
          },
          write: (chunk) => write(entry, chunk),
        },
        output: () => tailText(entry.tail, entry.cut),

        background(done) {
          if (entry.status !== "open") return;
          entry.status = "running";
          // The path is in the tool's result, so it has to exist before anything is written.
          if (entry.log !== undefined) openLog(entry.log);
          options.inbox.push({
            type: "task",
            id,
            state: "started",
            label: entry.label,
            toolName: entry.toolName,
            toolCallId: entry.toolCallId,
            ...(outputPath === undefined ? {} : { outputPath }),
          });
          changed();
          done.then(
            (output) => end(entry, { state: "finished", output }),
            (error: unknown) => end(entry, { state: "failed", error }),
          );
        },

        discard() {
          if (entry.status !== "open") return;
          entry.status = "discarded";
          entries.delete(id);
          if (entry.log !== undefined) {
            closeLog(entry.log);
            rmSync(entry.log.path, { force: true });
          }
        },

        stop(by) {
          entry.controller.abort();
          // Still an ordinary call: its own error tells the model.
          end(entry, { state: "stopped", by });
        },
      };
    },

    list: () => [
      ...[...entries.values()]
        .filter((entry) => entry.status === "running")
        .map((entry) =>
          snapshot(entry, "running", entry.log === undefined ? undefined : toPosix(entry.log.path)),
        ),
      ...ended,
    ],

    stop(id, by) {
      const entry = entries.get(id);
      if (entry === undefined || entry.status !== "running") return false;
      entry.controller.abort();
      end(entry, { state: "stopped", by });
      return true;
    },

    subscribe(listener) {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },

    recover(records) {
      const lost = unfinishedTasks(records).filter((task) => !ran.has(task.id) && !announced.has(task.id));
      for (const task of lost) {
        announced.add(task.id);
        options.inbox.push({ type: "task", id: task.id, state: "lost", label: task.label });
      }
      return lost;
    },

    close() {
      for (const entry of [...entries.values()]) {
        entry.controller.abort();
        end(entry, { state: "stopped", by: "host" });
      }
    },
  };
}

/** The end of the output as text; a cut never lands inside a character or a short line. */
function tailText(tail: Buffer, cut: boolean): string {
  if (!cut) return tail.toString("utf8");
  let start = 0;
  while (start < tail.length && ((tail[start] ?? 0) & 0xc0) === 0x80) start += 1;
  const newline = tail.indexOf(0x0a, start);
  if (newline !== -1 && newline + 1 < tail.length) start = newline + 1;
  return tail.subarray(start).toString("utf8");
}

/** The id the tool registry lists this tool under. */
export const TASKS_SOURCE_ID = "tasks";

/** `safe`: it stops only what the agent started itself. */
export function taskStopTool(tasks: Pick<TaskRegistry, "stop">): AgentTool {
  return defineTool({
    name: "task_stop",
    description:
      "Stop a background task. Takes the taskId a tool returned when it went to the background.",
    danger: "safe",
    inputSchema: z.object({ task_id: z.string() }),
    describe: (input) => input.task_id,
    execute: async (input) => {
      if (!tasks.stop(input.task_id, "model")) {
        throw new AgentError("tool/unknown-task", `No running task ${input.task_id}.`, {
          details: { taskId: input.task_id },
        });
      }
      return { taskId: input.task_id, stopped: true };
    },
  });
}
