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
  describeTools,
  loadConfig,
  run,
  type AgentEvent,
  type ApprovalDecision,
  type ApprovalRequest,
  type ToolDescriber,
  type ToolSource,
} from "@wraith-ai/core";

/**
 * A tool is a schema, a danger level, a claim about what it touches, an async
 * function, and two lines saying what it is doing. Nothing here knows about the
 * model or the SDK.
 *
 * `describe` and `describeResult` are optional and worth writing anyway: they
 * are what a screen shows instead of the raw arguments, and the tool is the only
 * place that knows which argument matters. `describeResult` has to come *after*
 * `execute` — its parameter type is inferred from that return value.
 */
const countWords = defineTool({
  name: "count_words",
  description: "Count the words in a piece of text.",
  danger: "safe",
  inputSchema: z.object({
    text: z.string().describe("The text to count words in."),
  }),
  /** What the permission policy matches on. Nothing here touches the disk. */
  resources: () => ({}),
  describe: (input) => `${String(input.text.length)} characters`,
  execute: async (input) => ({
    words: input.text.split(/\s+/).filter((word) => word !== "").length,
  }),
  describeResult: (output) => `${String(output.words)} words`,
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
  const { config } = loadConfig({ cwd, project: "trusted" });

  // Models are never hard-coded: the profile comes from configuration.
  const providers = createProviderRegistry(config, { env: (variable) => process.env[variable] });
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

  // Built from the registry, because the set of tools decides what can be
  // described — and it changes when the registry does.
  const describer = describeTools(tools.entries);

  const stream = run(agent, { session, prompt });

  // `for await` would throw the generator's return value away, and that value
  // is the run's result. Drive it by hand instead.
  let next = await stream.next();
  while (!next.done) {
    render(next.value, describer);
    next = await stream.next();
  }

  session.messages = next.value.messages;
  process.stdout.write(`\n\n[${next.value.reason}] ${JSON.stringify(next.value.usage)}\n`);

  await tools.close();
}

/**
 * A renderer ignores event types it does not know, so new ones are additive.
 *
 * The describer turns a call into words — `count_words(1204 characters)` rather
 * than the arguments as JSON. It answers `undefined` for a tool it does not
 * know or arguments that do not validate, so the raw input stays the fallback.
 * `formatCall` in `@wraith-ai/ui-kit` is this same joining, with the truncation
 * a terminal needs.
 */
function render(event: AgentEvent, describer: ToolDescriber): void {
  switch (event.type) {
    case "text-delta":
      process.stdout.write(event.text);
      break;
    case "tool-call": {
      const said = describer.call(event.toolName, event.input);
      process.stdout.write(`\n→ ${event.toolName}(${said ?? JSON.stringify(event.input)})\n`);
      break;
    }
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
