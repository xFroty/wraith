import type { SessionRecordInput } from "../session/format";
import { type Prompt, type UserInput, toUserInput } from "./attachments";
import { userMessage, type UserMessage } from "./messages";

/**
 * The one way anything from outside the model and its tools enters a
 * conversation. The loop empties it before every model call.
 */

/** What may enter: a line typed while the agent works, or a background task's record. */
export type InboxRecord =
  | { type: "message"; message: UserMessage }
  | Extract<SessionRecordInput, { type: "task" }>;

/** The port the loop sees. */
export interface Inbox {
  /** Hands over what is waiting and forgets it. */
  take(): InboxRecord[] | Promise<InboxRecord[]>;
}

/** The queue the core ships. */
export interface InboxQueue extends Inbox {
  take(): InboxRecord[];
  /**
   * Something the user typed while the agent works. Always worth a run. Throws
   * `attachment/*` for an attachment the vendors would refuse.
   */
  send(prompt: Prompt): void;
  /** Anything else that may enter: a task record, a host notice. */
  push(record: InboxRecord, options?: { wake?: boolean }): void;
  /** Whether anything waiting is worth starting a run for. */
  wakes(): boolean;
  /** Takes back the prompts given to `send()` that nobody took yet. Everything else stays. */
  recall(): UserInput[];
  /** Called on every push. */
  subscribe(listener: () => void): () => void;
}

interface Waiting {
  record: InboxRecord;
  wake: boolean;
  /** The prompt as it was given, for what came through `send()`. */
  typed?: UserInput;
}

export function createInbox(): InboxQueue {
  let waiting: Waiting[] = [];
  const listeners = new Set<() => void>();

  const add = (entry: Waiting): void => {
    waiting.push(entry);
    for (const listener of listeners) listener();
  };

  return {
    push: (record, options = {}) => add({ record, wake: options.wake === true }),
    send: (prompt) => {
      const typed = toUserInput(prompt);
      add({ record: { type: "message", message: userMessage(typed) }, wake: true, typed });
    },
    take: () => {
      const taken = waiting.map((entry) => entry.record);
      waiting = [];
      return taken;
    },
    wakes: () => waiting.some((entry) => entry.wake),
    recall: () => {
      const typed = waiting.flatMap((entry) => (entry.typed === undefined ? [] : [entry.typed]));
      // A task ended whether or not somebody cancelled the turn, so its record stays.
      waiting = waiting.filter((entry) => entry.typed === undefined);
      return typed;
    },
    subscribe: (listener) => {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
  };
}
