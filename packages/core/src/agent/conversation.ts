import { AgentError, serializeError, type SerializedError } from "../errors";
import type { AgentEvent } from "../events/types";
import { applyRecords, type SessionRecordInput } from "../session/format";
import { createSession, type Session } from "../session/session";
import type { SessionStore } from "../session/store";
import type { Agent } from "./agent";
import { createInbox, type InboxQueue } from "./inbox";
import { run, type RunResult } from "./loop";

/**
 * Turns, one after another, on one session: what every front end has to do
 * the same way, and nothing a host could want done differently. Built only from
 * what the core exports, so a host can write its own instead.
 */

export interface ConversationOptions {
  agent: Agent;
  /** Absent: a fresh session held in memory. */
  session?: Session;
  /** Absent: nothing is written anywhere. */
  store?: SessionStore;
  /**
   * Absent: a queue of its own, so `steer()` works with nothing configured.
   * A task registry must be given this same one, or its tasks end unheard.
   */
  inbox?: InboxQueue;
}

export type ConversationEvent =
  | AgentEvent
  /** A run is about to start. `prompt` is absent for a run the inbox started. */
  | { type: "turn-start"; prompt?: string }
  /** A run ended, the session moved on and, with a store, the log grew. */
  | { type: "turn-end"; result: RunResult }
  /** A run or its write failed. The conversation stays usable. */
  | { type: "turn-error"; error: SerializedError };

export interface Conversation {
  readonly session: Session;
  readonly busy: boolean;
  /** A new turn: now when idle, after the current run when busy. Settles when the conversation is idle again. */
  send(text: string): Promise<void>;
  /** Into the run in flight, before its next model call. The same as `send()` when idle. */
  steer(text: string): Promise<void>;
  /** Starts a run for what is waiting in the inbox, if anything asks for one. */
  wake(): void;
  subscribe(listener: (event: ConversationEvent) => void): () => void;
  /** The agent the next run uses. */
  use(agent: Agent): void;
  /** Records written outside a run: a title, a compaction on demand. Refused while busy. */
  append(records: readonly SessionRecordInput[]): Promise<void>;
  /** Prompts sent while busy that have not started yet. */
  readonly queued: readonly string[];
  clearQueue(): void;
  /** Cancels the run in flight; queued prompts still run. True when there was a run to cancel. */
  abort(): boolean;
  /**
   * Takes back what was typed and has not entered the conversation: steered
   * lines still waiting and queued prompts. Nothing starts afterwards until
   * the next send or wake.
   */
  recall(): string[];
  /** Cancels the run in flight, waits for it, and writes what is left in the inbox. */
  close(): Promise<void>;
}

export function createConversation(options: ConversationOptions): Conversation {
  const { store } = options;
  const inbox = options.inbox ?? createInbox();
  let agent = options.agent;
  let session = options.session ?? createSession(agent.newId("session"));
  let driving: Promise<void> | undefined;
  let abort: AbortController | undefined;
  // Something asked for a run while one was in flight.
  let rung = false;
  const queued: string[] = [];
  const listeners = new Set<(event: ConversationEvent) => void>();

  const emit = (event: ConversationEvent): void => {
    for (const listener of listeners) listener(event);
  };

  const turn = async (prompt?: string): Promise<void> => {
    abort = new AbortController();
    emit(prompt === undefined ? { type: "turn-start" } : { type: "turn-start", prompt });
    try {
      const input = prompt === undefined ? { session } : { session, prompt };
      const stream = run(agent, input, { signal: abort.signal, inbox });
      let next = await stream.next();
      while (next.done !== true) {
        emit(next.value);
        next = await stream.next();
      }
      const result = next.value;
      // From what the run returned, never from a second read of the log.
      session = { ...applyRecords(session, result.records), messages: result.messages };
      await store?.append(session.id, result.records);
      emit({ type: "turn-end", result });
    } catch (error) {
      // A run the inbox started has nobody awaiting it, so a rejection alone would vanish.
      emit({ type: "turn-error", error: serializeError(error) });
    } finally {
      abort = undefined;
    }
  };

  const drive = (first?: string): Promise<void> => {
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

  return {
    get session() {
      return session;
    },
    get busy() {
      return driving !== undefined;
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

    send: (text) => {
      if (driving === undefined) return drive(text);
      queued.push(text);
      return driving;
    },
    steer: (text) => {
      if (driving === undefined) return drive(text);
      inbox.send(text);
      rung = true;
      return driving;
    },
    wake: () => {
      if (driving !== undefined) {
        rung = true;
        return;
      }
      if (inbox.wakes()) void drive();
    },

    use: (next) => {
      agent = next;
    },
    append: async (records) => {
      if (driving !== undefined) {
        throw new AgentError("conversation/busy", "Records cannot be appended while a run is in flight.");
      }
      session = applyRecords(session, records);
      await store?.append(session.id, records);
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
      queued.length = 0;
      abort?.abort();
      await driving;
      const left = inbox.take();
      if (left.length === 0) return;
      session = applyRecords(session, left);
      await store?.append(session.id, left);
    },
  };
}
