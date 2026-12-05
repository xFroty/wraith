/**
 * A coding agent in one call, from `@wraith-ai/agents`.
 *
 * `createCodingAgent` puts together what the other examples wire by hand: the
 * file, shell and web tools, background tasks, agents it can start, MCP
 * servers the config names, compaction, and an approval mode. What it returns
 * is a `Conversation` and the parts it was built from, for a host that wants
 * to look at them.
 *
 * The config is read because this example says `config: "remembered"`: the
 * user's `~/.wraith/config.json` and variables, and the project's own files
 * only if `wraith trust` was run there. Leave `config` out and nothing on disk
 * is read; `overrides` then holds the whole config.
 *
 * Run it with:  bun run examples/coding-agent.ts "add a test for the parser"
 */

import { createInterface } from "node:readline/promises";
import { createCodingAgent } from "@wraith-ai/agents";
import type { ApprovalHandler } from "@wraith-ai/core";

/** A person at the terminal, asked one question at a time (the registry never asks two at once). */
function terminalApproval(): ApprovalHandler {
  return async (request) => {
    const terminal = createInterface({ input: process.stdin, output: process.stdout });
    try {
      const answer = await terminal.question(`\nAllow ${request.summary}? [y/N] `);
      return answer.trim().toLowerCase() === "y" ? "approved" : "denied";
    } finally {
      terminal.close();
    }
  };
}

export async function main(prompt: string): Promise<void> {
  const agent = await createCodingAgent({
    cwd: process.cwd(),
    config: "remembered",
    approve: terminalApproval(),
    // A directory makes the session one a later run can carry on with `session`.
    sessions: ".agent-sessions",
  });

  // A setting written for `wraith` that this agent does not do, and a project
  // setting that was not loaded, are said out loud rather than dropped.
  for (const item of agent.skipped) {
    process.stderr.write(`not used: ${item.setting} from ${item.source} — ${item.reason}\n`);
  }
  for (const file of agent.instructions?.files ?? []) {
    process.stderr.write(`instructions: ${file.path}\n`);
  }

  const stop = agent.conversation.subscribe((event) => {
    if (event.type === "text-delta") process.stdout.write(event.text);
    if (event.type === "tool-call") process.stdout.write(`\n[${event.toolName}]\n`);
    if (event.type === "turn-error") process.stdout.write(`\n${event.error.message}\n`);
  });

  try {
    await agent.conversation.send(prompt);
    process.stdout.write(`\n\nsession ${agent.conversation.session.id} on ${agent.model.ref ?? agent.model.modelId}\n`);
  } finally {
    stop();
    // The turn, the tasks, the agents it started and the MCP servers.
    await agent.close();
  }
}

if (import.meta.main) {
  await main(process.argv.slice(2).join(" ") || "describe this project in three sentences");
}
