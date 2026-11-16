import { AgentError, serializeError, type SerializedError } from "../errors";
import type { AgentEvent } from "../events/types";
import { applyRecords, messageOf, usageOwed, type SessionRecordInput } from "../session/format";
import { createSession, type Session } from "../session/session";
import type { SessionStore } from "../session/store";
import type { Agent } from "./agent";
import { type Prompt, type UserInput, toUserInput } from "./attachments";
import { createInbox, type InboxQueue } from "./inbox";
import { run, type RunResult } from "./loop";

/**
 * Turns, one after another, on one session: what every front end has to do
 * the same way, and nothing a host could want done differently. Built only from
 * what the core exports, so a host can write its own instead.
 */

export interface ConversationOptions {
  /**
   * Absent: nothing can run until `use()` gives one. A front end opens its
   * session before it knows which model the user will pick.
   */
  agent?: Agent;
  /** Absent: a fresh session held in memory. */
  session?: Session;
  /** Absent: nothing is written anywhere. */
  store?: SessionStore;
  /**
   * Absent: a queue of its own, so `steer()` works with nothing configured.
   * A task registry must be given this same one, or its tasks end unheard.
   */
  inbox?: InboxQueue;
  /**
   * Absent or true: a record that asks for a run — a task that ended — starts
   * one, also while nobody types. False for a host that answers and leaves, as
   * `wraith run` does: a run woken just before `close()` would be paid for and
   * cut short.
   */
  wake?: boolean;
  /**
   * The run this conversation works for, when another agent's tool started it:
   * its events then carry that id as `parentRunId`. A function, because each
   * turn may be asked for by a different run.
   */
  parentRunId?: string | (() => string | undefined);
}

export type ConversationEvent =
  | AgentEvent
  /** A run is about to start. `prompt` is absent for a run the inbox started. */
  | { type: "turn-start"; prompt?: UserInput }
  /** A run ended, the session moved on and, with a store, the log grew. */
  | { type: "turn-end"; result: RunResult }
  /** A run or its write failed. The conversation stays usable. */
  | { type: "turn-error"; error: SerializedError };

export interface Conversation {
  readonly session: Session;
  readonly busy: boolean;
  /** The agent the next run uses, if one was given yet. */
  readonly agent: Agent | undefined;
  /**
   * A new turn: now when idle, after the current run when busy. Settles when
   * the conversation is idle again. Refused with `conversation/no-agent`
   * before an agent is given, and with `attachment/*` for an image the vendors
   * would refuse.
   */
  send(prompt: Prompt): Promise<void>;
  /** Into the run in flight, before its next model call. The same as `send()` when idle. */
  steer(prompt: Prompt): Promise<void>;
  /**
   * Starts a run for what is waiting in the inbox, if anything asks for one and
   * an agent is there. Called on every push unless `wake: false` was given.
   */
  wake(): void;
  subscribe(listener: (event: ConversationEvent) => void): () => void;
  /** The agent the next run uses. */
  use(agent: Agent): void;
  /**
   * Records written outside a run: a title, usage, a compaction on demand.
   * While a run is in flight, records that change the history — a message,
   * a task, a compaction, a system prompt — are refused with
   * `conversation/busy`; the rest are written at once.
   */
  append(records: readonly SessionRecordInput[]): Promise<void>;
  /** Prompts sent while busy that have not started yet. */
  readonly queued: readonly UserInput[];
  clearQueue(): void;
  /** Cancels the run in flight; queued prompts still run. True when there was a run to cancel. */
  abort(): boolean;
  /**
   * Takes back what was typed and has not entered the conversation: steered
   * lines still waiting and queued prompts. Nothing starts afterwards until
   * the next send or wake.
   */
  recall(): UserInput[];
  /** Stops waking, cancels the run in flight, waits for it, and writes what is left in the inbox. */
  close(): Promise<void>;
}

export function createConversation(options: ConversationOptions): Conversation {
  const { store } = options;
  const inbox = options.inbox ?? createInbox();
  let agent = options.agent;
  let session =
    options.session ?? createSession(agent?.newId("session") ?? `session-${crypto.randomUUID()}`);
  let driving: Promise<void> | undefined;
  let abort: AbortController | undefined;
  // Something asked for a run while one was in flight.
  let rung = false;
  const queued: UserInput[] = [];
  const listeners = new Set<(event: ConversationEvent) => void>();

  const emit = (event: ConversationEvent): void => {
    for (const listener of listeners) listener(event);
  };

  // Every write of this conversation queues behind the one before, so records
  // enter `session` in the order they were written, whatever the store does.
  let lastWrite: Promise<void> = Promise.resolve();
  const write = (records: readonly SessionRecordInput[]): Promise<void> => {
    if (store === undefined) return Promise.resolve();
    const id = session.id;
    const next = lastWrite.then(() => store.append(id, records));
    // A failed write still frees the queue; its caller gets the error from `next`.
    lastWrite = next.then(
      () => undefined,
      () => undefined,
    );
    return next;
  };

  const noAgent = (): AgentError =>
    new AgentError("conversation/no-agent", "No agent to run with yet.");

  const turn = async (prompt?: UserInput): Promise<void> => {
    abort = new AbortController();
    emit(prompt === undefined ? { type: "turn-start" } : { type: "turn-start", prompt });
    try {
      if (agent === undefined) throw noAgent();
      const input = prompt === undefined ? { session } : { session, prompt };
      const parentRunId =
        typeof options.parentRunId === "function" ? options.parentRunId() : options.parentRunId;
      const stream = run(agent, input, {
        signal: abort.signal,
        inbox,
        ...(parentRunId === undefined ? {} : { parentRunId }),
      });
      try {
        let next = await stream.next();
        while (next.done !== true) {
          const event = next.value;
          // Written before the run goes on, and kept in memory only once written,
          // so the session a resume reads is the one this conversation continues.
          if (event.type === "record") {
            await write([event.record]);
            session = applyRecords(session, [event.record]);
          }
          emit(event);
          next = await stream.next();
        }
        emit({ type: "turn-end", result: next.value });
      } catch (error) {
        // A write that failed ends the run, as any host that stops reading does:
        // what it did next would be missing from the log.
        await stream.return(undefined as never);
        throw error;
      }
    } catch (error) {
      // A run the inbox started has nobody awaiting it, so a rejection alone would vanish.
      emit({ type: "turn-error", error: serializeError(error) });
    } finally {
      abort = undefined;
    }
  };

  const drive = (first?: UserInput): Promise<void> => {
    driving ??= (async () => {
      let prompt = first;
      for (;;) {
        await turn(prompt);
        prompt = queued.shift();
        if (prompt !== undefined) continue;
        if (!rung) break;
        rung = false;
        // The run in flight may already have taken what rang.
        if (!inbox.wakes()) break;
      }
    })().finally(() => {
      driving = undefined;
    });
    return driving;
  };

  const wake = (): void => {
    if (driving !== undefined) {
      rung = true;
      return;
    }
    // What rang stays in the inbox; the first `send()` takes it in.
    if (agent !== undefined && inbox.wakes()) void drive();
  };
  // On unless the host says otherwise: a host that forgets the line gets tasks
  // that end unheard, and nothing fails to say so.
  const unsubscribe = options.wake === false ? undefined : inbox.subscribe(wake);

  return {
    get session() {
      return session;
    },
    get busy() {
      return driving !== undefined;
    },
    get agent() {
      return agent;
    },
    get queued() {
      return queued;
    },
    clearQueue: () => {
      queued.length = 0;
    },
    subscribe: (listener) => {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },

    send: (prompt) => {
      if (agent === undefined) return Promise.reject(noAgent());
      let input: UserInput;
      try {
        input = toUserInput(prompt);
      } catch (error) {
        return Promise.reject(error);
      }
      if (driving === undefined) return drive(input);
      queued.push(input);
      return driving;
    },
    steer: (prompt) => {
      if (agent === undefined) return Promise.reject(noAgent());
      let input: UserInput;
      try {
        input = toUserInput(prompt);
      } catch (error) {
        return Promise.reject(error);
      }
      if (driving === undefined) return drive(input);
      inbox.send(input);
      rung = true;
      return driving;
    },
    wake,

    use: (next) => {
      agent = next;
    },
    append: async (records) => {
      // The run builds its history from the session it started with, so a
      // message slipped in now would sit in the log where the model never saw it.
      if (driving !== undefined && records.some(shapesHistory)) {
        throw new AgentError(
          "conversation/busy",
          "Records that change the history cannot be appended while a run is in flight.",
        );
      }
      session = applyRecords(session, records);
      await write(records);
    },
    abort: () => {
      if (abort === undefined || abort.signal.aborted) return false;
      abort.abort();
      return true;
    },
    recall: () => {
      const typed = [...inbox.recall(), ...queued];
      queued.length = 0;
      rung = false;
      return typed;
    },
    close: async () => {
      // First, so what the stopped tasks push on the way out starts nothing.
      unsubscribe?.();
      queued.length = 0;
      abort?.abort();
      await driving;
      const taken = inbox.take();
      if (taken.length === 0) return;
      // No run will deliver these, so what a task spent is written here with its ending.
      const left = [...taken, ...usageOwed(taken)];
      session = applyRecords(session, left);
      await write(left);
    },
  };
}

function shapesHistory(record: SessionRecordInput): boolean {
  return messageOf(record) !== undefined || record.type === "compaction" || record.type === "system";
}
