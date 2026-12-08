import { Buffer } from "node:buffer";
import { closeSync, mkdirSync, openSync, rmSync, writeSync } from "node:fs";
import { join } from "node:path";
import { z } from "zod";
import type { InboxQueue } from "../agent/inbox";
import { AgentError, serializeError } from "../errors";
import { addUsage, type Usage } from "../events/types";
import { toPosix } from "../paths";
import {
  type SessionRecord,
  type SessionRecordInput,
  type TaskStopper,
  unfinishedTasks,
} from "../session/format";
import { formatDuration } from "../units";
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

/** What a task registry needs of an inbox: to announce, and to tell a waiter there is news. */
export type TaskInbox = Pick<InboxQueue, "push" | "wakes" | "subscribe">;

/** How a wait ended: something is waiting to be read, nothing is left to wait for, or neither. */
export type TaskWaitOutcome = "news" | "idle" | "timeout" | "cancelled";

export interface TaskRegistryOptions {
  /** Live logs, one file per task. */
  dir: string;
  /** Where tasks announce themselves. */
  inbox: TaskInbox;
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
  /** The task this one was started for, when it belongs to a registry made by `child`. */
  owner?: string;
}

export interface TaskSpec {
  toolName: string;
  toolCallId: string;
  label: string;
  log: boolean;
  /**
   * The id to run under, for work that goes on in rounds and keeps one name.
   * Absent: a fresh one. Refused with `tool/task-running` while that id runs.
   */
  id?: string;
}

export interface TaskRegistry {
  readonly graceMs: number;
  /** For the tool registry: a call that may outlive its turn. */
  open(spec: TaskSpec): OpenTask;
  /** What a person should see: tasks in the background, and the last few that ended. */
  list(): TaskSnapshot[];
  /** Stops a task, and with it every task of the registry `child` made under its id. */
  stop(id: string, by: "user" | "model"): boolean;
  /**
   * A registry for what one task starts itself, such as a sub-agent's own
   * commands: logs in a folder of this one's, endings to `inbox`. This one
   * lists them, stops them and closes them. One per id.
   */
  child(id: string, inbox: TaskInbox): TaskRegistry;
  /**
   * Settles when this registry's inbox holds something worth a run, when
   * nothing of its own is left running, or when the time is up. Tasks of a
   * `child` do not count: their endings go to another inbox.
   */
  wait(options: { timeoutMs: number; signal: AbortSignal }): Promise<TaskWaitOutcome>;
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
  /**
   * What the tool said it spent. For a call that ends in the foreground, whose
   * outcome carries it; one that ends in the background says it in its record.
   */
  spent(): Usage | undefined;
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
  /** What the call spent on models of its own, so far. */
  usage: Usage | undefined;
}

/** Where the log ended up, as the closing record says it. */
interface LogEnd {
  tail?: string;
  bytes?: number;
  outputPath?: string;
}

export function createTaskRegistry(options: TaskRegistryOptions): TaskRegistry {
  return makeTaskRegistry(options);
}

/** A registry as its parent holds it: stoppable on anybody's account, not only the host's. */
interface OwnedRegistry extends TaskRegistry {
  /** Stops everything, here and below. True when anything was running. */
  stopAll(by: TaskStopper): boolean;
}

function makeTaskRegistry(options: TaskRegistryOptions): OwnedRegistry {
  const now = options.now ?? Date.now;
  const entries = new Map<string, Entry>();
  const ended: TaskSnapshot[] = [];
  const listeners = new Set<() => void>();
  const children = new Map<string, { registry: OwnedRegistry; inbox: TaskInbox }>();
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
      // On every ending: a round that was stopped cost what it cost.
      ...(entry.usage === undefined ? {} : { usage: entry.usage }),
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

  const stopAll = (by: TaskStopper): boolean => {
    let stopped = false;
    for (const entry of [...entries.values()]) {
      if (entry.status !== "running") continue;
      entry.controller.abort();
      end(entry, { state: "stopped", by });
      stopped = true;
    }
    for (const child of children.values()) {
      if (child.registry.stopAll(by)) stopped = true;
    }
    return stopped;
  };

  const anythingRunning = (): boolean =>
    [...entries.values()].some((entry) => entry.status === "running");

  return {
    graceMs: options.graceMs ?? 1_000,

    open(spec) {
      const id = spec.id ?? freshId();
      // Two rounds of one task at once would end under one name, and nobody could tell which.
      if (entries.has(id)) {
        throw new AgentError("tool/task-running", `Task ${id} is still running.`, {
          details: { taskId: id },
        });
      }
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
        usage: undefined,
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
          spend: (usage) => {
            entry.usage = addUsage(entry.usage ?? {}, usage);
          },
        },
        output: () => tailText(entry.tail, entry.cut),
        spent: () => entry.usage,

        background(done) {
          if (entry.status !== "open") return;
          entry.status = "running";
          // An earlier round under this id is the same task to whoever reads the list.
          const earlier = ended.findIndex((snapshot) => snapshot.id === id);
          if (earlier !== -1) ended.splice(earlier, 1);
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
      ...[...children].flatMap(([owner, child]) =>
        // The nearest owner: a list is read by a person, who started the outer task.
        child.registry.list().map((task) => ({ ...task, owner: task.owner ?? owner })),
      ),
      ...ended,
    ],

    stop(id, by) {
      let stopped = false;
      const entry = entries.get(id);
      if (entry !== undefined && entry.status === "running") {
        entry.controller.abort();
        end(entry, { state: "stopped", by });
        stopped = true;
      }
      // What a task started goes with it, also between its rounds, when it is not running itself.
      if (children.get(id)?.registry.stopAll(by) === true) stopped = true;
      if (stopped) return true;
      for (const child of children.values()) {
        if (child.registry.stop(id, by)) return true;
      }
      return false;
    },

    stopAll,

    child(id, inbox) {
      const made = children.get(id);
      if (made !== undefined) {
        if (made.inbox === inbox) return made.registry;
        throw new AgentError(
          "config/invalid",
          `Task ${id} already has a registry for its own tasks, announcing to another inbox.`,
          { details: { taskId: id } },
        );
      }
      const registry = makeTaskRegistry({
        dir: join(options.dir, id),
        inbox,
        graceMs: options.graceMs ?? 1_000,
        ...(options.newId === undefined ? {} : { newId: options.newId }),
        now,
      });
      children.set(id, { registry, inbox });
      registry.subscribe(changed);
      return registry;
    },

    wait({ timeoutMs, signal }) {
      const verdict = (): TaskWaitOutcome | undefined =>
        options.inbox.wakes() ? "news" : anythingRunning() ? undefined : "idle";

      return new Promise((resolve) => {
        if (signal.aborted) return resolve("cancelled");
        const first = verdict();
        if (first !== undefined) return resolve(first);

        const finish = (outcome: TaskWaitOutcome): void => {
          clearTimeout(timer);
          offInbox();
          listeners.delete(look);
          signal.removeEventListener("abort", onAbort);
          resolve(outcome);
        };
        const look = (): void => {
          const outcome = verdict();
          if (outcome !== undefined) finish(outcome);
        };
        const onAbort = (): void => finish("cancelled");
        const timer = setTimeout(() => finish("timeout"), timeoutMs);
        const offInbox = options.inbox.subscribe(look);
        // A stop pushes without waking, so the list is watched as well as the inbox.
        listeners.add(look);
        signal.addEventListener("abort", onAbort, { once: true });
      });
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
      // Tasks still in the foreground are told to stop too; `end` records only what runs.
      for (const entry of [...entries.values()]) entry.controller.abort();
      stopAll("host");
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

export const TASK_STOP_NAME = "task_stop";
export const TASK_WAIT_NAME = "task_wait";

/** A wait that times out costs a step, so the default is long and the floor is not a poll. */
export const TASK_WAIT_DEFAULT_MS = 5 * 60_000;
export const TASK_WAIT_MIN_MS = 10_000;
export const TASK_WAIT_MAX_MS = 60 * 60_000;

/**
 * `safe`: it reads nothing and changes nothing. Never beside other calls: next
 * to a call still on its way to the background it would see nothing running.
 */
export function taskWaitTool(tasks: Pick<TaskRegistry, "wait" | "list">): AgentTool {
  return defineTool({
    name: TASK_WAIT_NAME,
    description:
      "Wait until a background task or agent has something to report, the user writes, or the " +
      "time runs out. Use it only when nothing else is left to do until then. It returns no " +
      "report: what arrived is given to you right after it. Never wait for something that does " +
      "not end by itself, such as a server.",
    danger: "safe",
    parallel: false,
    inputSchema: z.object({
      timeout_ms: z
        .number()
        .int()
        .positive()
        .optional()
        .describe(
          `The longest to wait, in milliseconds. Default ${String(TASK_WAIT_DEFAULT_MS)}, ` +
            `at least ${String(TASK_WAIT_MIN_MS)}, at most ${String(TASK_WAIT_MAX_MS)}.`,
        ),
    }),
    describe: (input) =>
      input.timeout_ms === undefined ? "until something arrives" : `up to ${formatDuration(input.timeout_ms)}`,
    execute: async (input, context) => {
      const asked = input.timeout_ms ?? TASK_WAIT_DEFAULT_MS;
      const timeoutMs = Math.min(TASK_WAIT_MAX_MS, Math.max(TASK_WAIT_MIN_MS, asked));
      const outcome = await tasks.wait({ timeoutMs, signal: context.signal });

      if (outcome === "cancelled") {
        throw new AgentError("run/aborted", `${TASK_WAIT_NAME} was cancelled.`, {
          details: { toolName: TASK_WAIT_NAME },
        });
      }
      if (outcome === "news") {
        return { status: "news", notice: "Something arrived. It follows this result." };
      }
      if (outcome === "idle") {
        return {
          status: "idle",
          notice: "Nothing of yours is running in the background, so there is nothing to wait for.",
        };
      }
      const running = tasks.list().filter((task) => task.status === "running" && task.owner === undefined);
      const clamped = timeoutMs === asked ? "" : ` (the time asked for was outside the limits)`;
      return {
        status: "timeout",
        notice:
          `Nothing arrived in ${String(Math.round(timeoutMs / 1_000))} s${clamped}. Still running: ` +
          `${running.map((task) => `${task.id} ${task.label}`).join("; ")}. ` +
          "Wait again, do something else, or stop what is no longer needed.",
      };
    },
    // What arrived has a line of its own right after this one.
    describeResult: (output) => {
      if (output.status === "news") return "something arrived";
      if (output.status === "idle") return "nothing was running";
      return "nothing arrived in time";
    },
  });
}

/** `safe`: it stops only what the agent started itself. */
export function taskStopTool(tasks: Pick<TaskRegistry, "stop">): AgentTool {
  return defineTool({
    name: TASK_STOP_NAME,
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
