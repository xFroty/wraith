/**
 * A coding agent that starts other agents and carries on while they work.
 *
 * The wiring is that of background tasks, plus one source of tools: an agent's
 * report reaches its parent as a task's end, through the same inbox. So the
 * inbox is created first and handed to the task registry and the conversation,
 * and the registry gets `tasks` — without it the two agent tools would have
 * nowhere to run and the registry refuses to be built.
 *
 * Run it with:  bun run examples/subagents.ts "find where sessions are written, and where they are read"
 */

import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  builtinSubagents,
  builtinToolSource,
  createAgent,
  createConversation,
  createFileSessionStore,
  createInbox,
  createPermissionPolicy,
  createSubagents,
  createTaskRegistry,
  createToolRegistry,
  environmentBlock,
  loadConfig,
  registryFromConfig,
  subagentSessionStore,
  type ApprovalContext,
  type ApprovalHandler,
  type ApprovalRequest,
  type ApprovalResolution,
  type Subagents,
  type SubagentType,
} from "@wraith-ai/core";

/**
 * A kind of agent of your own, beside the two built in. It is data: a role,
 * and the names of the tools it may use out of the ones your registry has.
 */
const reviewer: SubagentType = {
  description: "Reviews a finished change for bugs. Use it after editing code, with the files you changed.",
  system:
    "You were started by another agent to review a change. Read the files you are given and the " +
    "code they touch. Report each bug with its file and line; say so plainly when you find none.",
  tools: ["read_file", "list_dir", "glob", "grep"],
};

/**
 * Approves what only reads and refuses the rest, for an agent and for the agents it starts alike.
 *
 * Every agent has a session of its own, and an agent's session id is its id, so
 * `context.sessionId` says whose question this is: a card can say which agent asks.
 */
function askFor(subagents: Subagents): ApprovalHandler {
  return async (request: ApprovalRequest, context: ApprovalContext): Promise<ApprovalResolution> => {
    const asking = subagents.list().find((agent) => agent.id === context.sessionId);
    const who = asking === undefined ? "the agent" : `agent ${asking.id} (${asking.agent}: ${asking.description})`;
    process.stdout.write(`\n${who} asks: ${request.summary}\n`);
    return request.danger === "read" || request.danger === "safe"
      ? { decision: "approved", reason: "a read" }
      : { decision: "denied", reason: "this example approves nothing that writes or runs" };
  };
}

export async function main(prompts: readonly string[]): Promise<void> {
  const cwd = process.cwd();
  const { config, paths } = loadConfig({ cwd, project: "trusted" });
  const providers = registryFromConfig(config, { env: (variable) => process.env[variable] });
  const sessionsDir = config.session.dir ?? paths.projectSessionsDir;
  const store = createFileSessionStore({ dir: sessionsDir });
  const session = await store.create({ meta: { source: "example" } });
  const model = await providers.resolve();

  const tasksDir = join(tmpdir(), "my-agent", session.id, "tasks");
  const roots = [{ path: tasksDir, access: "read" as const }];

  // First, and handed to both the task registry and the conversation.
  const inbox = createInbox();
  const tasks = createTaskRegistry({ dir: tasksDir, inbox });

  const subagents = createSubagents({
    agents: { ...builtinSubagents, reviewer },
    // What agents run on; `models` lets the model name another when the user asks for one.
    model,
    models: providers,
    // Beside this session's log: never listed as sessions, deleted with it.
    store: subagentSessionStore({ dir: sessionsDir, parentId: session.id }),
    maxSteps: config.limits.maxSteps,
    // An agent's prompt is its role and then this, so it does not rediscover the workspace.
    environment: (theirs) => environmentBlock({ cwd, paths, model: theirs.modelId }),
  });

  const tools = await createToolRegistry({
    tools: [builtinToolSource(), subagents.toolSource()],
    cwd,
    roots,
    tasks,
    policy: createPermissionPolicy(config.permissions, { cwd, roots }),
    // One handler: an agent's tools are a scope of this registry, not another registry.
    approval: askFor(subagents),
  });
  const agent = createAgent({ model, tools });
  const chat = createConversation({ agent, session, store, inbox });

  chat.subscribe((event) => {
    if (event.type === "text-delta") process.stdout.write(event.text);
    if (event.type === "delivery" && event.record.type === "task") {
      process.stdout.write(`\n[agent ${event.record.id}: ${event.record.state}]\n`);
    }
    if (event.type === "run-finish") process.stdout.write("\n");
  });
  // What the agents do is here, not in the conversation's own events.
  subagents.subscribe(({ agentId, event }) => {
    if (event.type === "tool-call") process.stdout.write(`  [${agentId}] ${event.toolName}\n`);
  });

  try {
    for (const prompt of prompts) await chat.send(prompt);
    // A report wakes the model by itself; give the agents time to send theirs.
    for (let waited = 0; waited < 240 && (chat.busy || subagents.list().some((one) => one.working)); waited += 1) {
      await new Promise((resolve) => setTimeout(resolve, 500));
    }
  } finally {
    await subagents.close();
    tasks.close();
    await chat.close();
    await tools.close();
  }
  process.stdout.write(`session ${session.id}\n`);
}

if (import.meta.main) {
  const prompts = process.argv.slice(2);
  await main(
    prompts.length > 0
      ? prompts
      : ["start two explore agents: one to find where sessions are written, one where they are read; then tell me both"],
  );
}
