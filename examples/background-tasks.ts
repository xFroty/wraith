/**
 * A coding agent whose calls can outlive their turn, and a tool of your own
 * that takes part with one field.
 *
 * Three pieces, one rule: the inbox is created first and handed to both the
 * task registry and the conversation. With two inboxes nothing fails — tasks
 * end, and the notice never arrives.
 *
 * Run it with:  bun run examples/background-tasks.ts "deploy to staging in the background"
 */

import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  agentForModel,
  builtinToolSource,
  createConversation,
  createFileSessionStore,
  createInbox,
  createPermissionPolicy,
  createProviderRegistry,
  createTaskRegistry,
  createToolRegistry,
  defineTool,
  loadConfig,
  unfinishedTasks,
  type ApprovalRequest,
  type ApprovalResolution,
} from "@wraith-ai/core";
import { z } from "zod";

/**
 * Your own long tool. `background: true` is all it takes: `execute` stays an
 * ordinary function, and `context.signal` is the task's — it fires on
 * `task_stop` or when the host closes the registry, not when a turn is cancelled.
 */
const deploy = defineTool({
  name: "deploy",
  description: "Deploy the current build to an environment. Takes a few seconds.",
  danger: "exec",
  inputSchema: z.object({ environment: z.string() }),
  resources: (input) => ({ command: `deploy ${input.environment}` }),
  describe: (input) => input.environment,
  background: true,
  execute: async (input, context) => {
    await new Promise<void>((resolve, reject) => {
      const timer = setTimeout(resolve, 3_000);
      context.signal.addEventListener("abort", () => {
        clearTimeout(timer);
        reject(new Error("deploy cancelled"));
      });
    });
    return { environment: input.environment, url: `https://${input.environment}.example.com` };
  },
});

/** Approves our own tool and anything that only reads; refuses the rest. */
async function ask(request: ApprovalRequest): Promise<ApprovalResolution> {
  return request.toolName === "deploy" || request.danger === "read" || request.danger === "safe"
    ? { decision: "approved", reason: "this example's own tool, or a read" }
    : { decision: "denied", reason: "this example approves nothing else" };
}

export async function main(prompts: readonly string[]): Promise<void> {
  const cwd = process.cwd();
  const { config, paths } = loadConfig({ cwd, project: "trusted" });
  const providers = createProviderRegistry(config, { env: (variable) => process.env[variable] });
  const store = createFileSessionStore({ dir: config.session.dir ?? paths.projectSessionsDir });
  const session = await store.create({ meta: { source: "example" } });

  // The live logs, readable by the model without a question: a root.
  const tasksDir = join(tmpdir(), "my-agent", session.id, "tasks");
  const roots = [{ path: tasksDir, access: "read" as const }];

  // First, and handed to both below.
  const inbox = createInbox();
  const tasks = createTaskRegistry({ dir: tasksDir, inbox });

  const tools = await createToolRegistry({
    sources: [builtinToolSource(), { id: "mine", list: async () => [deploy] }],
    cwd,
    roots,
    tasks,
    policy: createPermissionPolicy(config.permissions, { cwd, roots }),
    approval: ask,
  });
  const agent = agentForModel(await providers.resolve(undefined, { cacheKey: session.id }), { tools });
  // A task that ends wakes the model on its own; `wake: false` is for a host
  // that answers one prompt and leaves, as `wraith run` does.
  const chat = createConversation({ agent, session, store, inbox });

  // A resumed session would say which tasks the last process left behind:
  for (const task of unfinishedTasks((await store.records(session.id)) ?? [])) {
    inbox.push({ type: "task", id: task.id, state: "lost", label: task.label });
  }

  chat.subscribe((event) => {
    if (event.type === "text-delta") process.stdout.write(event.text);
    if (event.type === "delivery" && event.record.type === "task") {
      process.stdout.write(`\n[task ${event.record.id}: ${event.record.state}]\n`);
    }
    if (event.type === "run-finish") process.stdout.write("\n");
  });

  try {
    for (const prompt of prompts) await chat.send(prompt);
    // Give what was started a chance to end and be answered, then stop the rest.
    for (let waited = 0; waited < 30 && (chat.busy || tasks.list().some((task) => task.status === "running")); waited += 1) {
      await new Promise((resolve) => setTimeout(resolve, 500));
    }
  } finally {
    tasks.close();
    await chat.close();
    await tools.close();
  }
  process.stdout.write(`session ${session.id}\n`);
}

if (import.meta.main) {
  const prompts = process.argv.slice(2);
  await main(prompts.length > 0 ? prompts : ["deploy to staging in the background, then tell me the url"]);
}
