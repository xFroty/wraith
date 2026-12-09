/**
 * Holding a conversation with the CLI from another program.
 *
 * `wraith rpc` reads commands as JSON lines on stdin and writes events, plus one
 * `response` per command, as JSON lines on stdout. Unlike `wraith run --json`,
 * one process serves many turns, and the program answers the approval
 * questions itself. Closing stdin cancels whatever is running and ends it.
 *
 * Run it with:  bun run examples/cli-rpc.ts "add a test for parseArgs"
 */

import { spawn } from "node:child_process";
import { createInterface } from "node:readline";
import type { AgentEvent, ConversationEvent } from "@wraith-ai/core";

/** The conversation's events, and the protocol's own two lines beside them. */
type RpcLine =
  | { type: "ready"; sessionId: string; resumed: boolean }
  | {
      type: "response";
      id?: string | number;
      command?: string;
      ok: boolean;
      error?: { code: string; message: string };
    }
  | ConversationEvent;

const child = spawn("wraith", ["rpc"], { stdio: ["pipe", "pipe", "inherit"] });
const send = (command: Record<string, unknown>): void => {
  child.stdin.write(`${JSON.stringify(command)}\n`);
};

/** Your policy: here, anything that only reads is fine and the rest is refused. */
function decide(event: Extract<AgentEvent, { type: "tool-approval-request" }>): Record<string, unknown> {
  return event.danger === "safe" || event.danger === "read"
    ? { decision: "approved" }
    : { decision: "denied", reason: "this client does not allow changes" };
}

const prompts = [process.argv[2] ?? "say hello", "summarise what you just did in one line"];
let next = 0;

for await (const text of createInterface({ input: child.stdout })) {
  if (text.trim() === "") continue;
  const line = JSON.parse(text) as RpcLine;

  switch (line.type) {
    case "ready":
      process.stderr.write(`session ${line.sessionId}\n`);
      send({ id: next, type: "prompt", text: prompts[next] });
      break;
    case "response":
      // A refused command is said, never assumed: the id ties it to what was sent.
      if (!line.ok) process.stderr.write(`command ${String(line.id)} refused: ${line.error?.message ?? ""}\n`);
      break;
    case "text-delta":
      process.stdout.write(line.text);
      break;
    case "tool-approval-request":
      send({ type: "approval", approvalId: line.approvalId, ...decide(line) });
      break;
    case "turn-end":
      process.stdout.write("\n");
      next += 1;
      // The same process takes the next turn; closing stdin ends it.
      if (next < prompts.length) send({ id: next, type: "prompt", text: prompts[next] });
      else child.stdin.end();
      break;
    // New event types are additive; a client that throws on one breaks on an upgrade.
    default:
      break;
  }
}
