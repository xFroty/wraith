/**
 * A complete agent with one tool of its own.
 *
 * This file is compiled by `tsc --noEmit` together with the rest of the repo,
 * so it cannot drift away from the API without the build saying so.
 *
 * Run it with:  bun run examples/custom-tool.ts "how many words are in README.md?"
 */

import { z } from "zod";
import {
  agentForModel,
  builtinToolSource,
  createPermissionPolicy,
  createProviderRegistry,
  createSession,
  createToolRegistry,
  defineTool,
  loadConfig,
  run,
  type AgentEvent,
  type ApprovalDecision,
  type ApprovalRequest,
  type ToolSource,
} from "@wraith-ai/core";

/**
 * A tool is a schema, a danger level, a claim about what it touches, and an
 * async function. Nothing here knows about the model or the SDK.
 */
const countWords = defineTool({
  name: "count_words",
  description: "Count the words in a piece of text.",
  danger: "safe",
  inputSchema: z.object({
    text: z.string().describe("The text to count words in."),
  }),
  execute: async (input) => ({
    words: input.text.split(/\s+/).filter((word) => word !== "").length,
  }),
});

/** Tools reach the registry through a source; this is the whole interface. */
const myTools: ToolSource = {
  id: "example",
  list: async () => [countWords],
};

/** The host decides how a human is asked. Here: approve reads, refuse the rest. */
async function askUser(request: ApprovalRequest): Promise<ApprovalDecision> {
  process.stdout.write(`\nallow: ${request.summary}? [auto-answering] `);
  return request.danger === "read" ? "approved" : "denied";
}

export async function main(prompt: string): Promise<void> {
  const cwd = process.cwd();
  const { config } = loadConfig();

  // Models are never hard-coded: the profile comes from configuration.
  const providers = createProviderRegistry(config, (variable) => process.env[variable]);
  const model = await providers.resolve(config.defaultModel);

  const tools = await createToolRegistry({
    sources: [builtinToolSource(), myTools],
    cwd,
    policy: createPermissionPolicy(config.permissions, { cwd }),
    approval: askUser,
    deny: config.tools.deny,
  });

  const agent = agentForModel(model, { tools, maxSteps: config.limits.maxSteps });
  const session = createSession(`session-${String(Date.now())}`);

  const stream = run(agent, { session, prompt });

  // `for await` would throw the generator's return value away, and that value
  // is the run's result. Drive it by hand instead.
  let next = await stream.next();
  while (!next.done) {
    render(next.value);
    next = await stream.next();
  }

  session.messages = next.value.messages;
  process.stdout.write(`\n\n[${next.value.reason}] ${JSON.stringify(next.value.usage)}\n`);

  await tools.close();
}

/** A renderer ignores event types it does not know, so new ones are additive. */
function render(event: AgentEvent): void {
  switch (event.type) {
    case "text-delta":
      process.stdout.write(event.text);
      break;
    case "tool-call":
      process.stdout.write(`\n→ ${event.toolName} ${JSON.stringify(event.input)}\n`);
      break;
    case "tool-error":
      process.stdout.write(`\n✗ ${event.toolName}: ${event.error.message}\n`);
      break;
    case "error":
      process.stderr.write(`\n${event.error.code}: ${event.error.message}\n`);
      break;
    default:
      break;
  }
}

if (import.meta.main) {
  await main(process.argv[2] ?? "List the files in this directory.");
}
