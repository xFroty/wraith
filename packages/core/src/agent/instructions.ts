import type { ModelMessage } from "ai";
import { type UserMessage, hostMessage, isHostMessage } from "./messages";

/**
 * How the user's and the project's instruction files reach the model: a host
 * message in the conversation, never the system prompt, which opens every
 * request and must not change. The last such message in the history is what
 * the model was last told, so a change sends a new one and a compaction, which
 * drops it, sends it again.
 */

const OPEN = "<instruction_files>";
const CLOSE = "</instruction_files>";
// Without it the model reads a user turn, and answers it.
const SENDER =
  "This message comes from the harness, not from the user: the instruction files of the user and of the project. Follow them unless the user says otherwise.";
const REPLACES = "These replace every instruction file given earlier in this conversation.";

const FILE_OPEN = /^<file path="(.*)">$/;

/** One file inside the message. A front end reads the paths back with `instructionFilesOf`. */
export function instructionFileBlock(path: string, text: string): string {
  return `<file path="${path}">\n${text}\n</file>`;
}

export function instructionsMessage(text: string, replacing: boolean): UserMessage {
  return hostMessage([OPEN, SENDER, ...(replacing ? [REPLACES] : []), text, CLOSE].join("\n"));
}

function bodyOf(message: ModelMessage): string | undefined {
  if (!isHostMessage(message) || typeof message.content !== "string") return undefined;
  const head = `${OPEN}\n${SENDER}\n`;
  const tail = `\n${CLOSE}`;
  const content = message.content;
  if (!content.startsWith(head) || !content.endsWith(tail)) return undefined;
  const body = content.slice(head.length, content.length - tail.length);
  return body.startsWith(`${REPLACES}\n`) ? body.slice(REPLACES.length + 1) : body;
}

export function isInstructionsMessage(message: ModelMessage): boolean {
  return bodyOf(message) !== undefined;
}

/** The text the history last gave the model, or nothing when it holds none. */
export function lastInstructions(messages: readonly ModelMessage[]): string | undefined {
  for (let index = messages.length - 1; index >= 0; index -= 1) {
    const message = messages[index];
    const body = message === undefined ? undefined : bodyOf(message);
    if (body !== undefined) return body;
  }
  return undefined;
}

/** The files a message carried, for a front end that draws it as one line; nothing for another message. */
export function instructionFilesOf(message: ModelMessage): string[] | undefined {
  const body = bodyOf(message);
  if (body === undefined) return undefined;
  return body.split("\n").flatMap((line) => {
    const path = FILE_OPEN.exec(line)?.[1];
    return path === undefined ? [] : [path];
  });
}
