/**
 * An agent with MCP servers: one that runs as a process, one at a URL.
 *
 * Three things to take from it. The servers are made once and outlive every
 * tool registry built on them, so they are closed on the way out, after the
 * registry. Their tools are not on the model's list: it finds them with
 * `search_tools` and calls them through `call_tool`, and the loop tells it the
 * names. And a rule written for the name the model calls them by decides,
 * like for any tool. A server that asks for a sign-in waits for one:
 * `examples/mcp-sign-in.ts` gives it.
 *
 * Run it with:  bun run examples/mcp.ts "what does the context7 server know about bun test?"
 */

import { join } from "node:path";
import {
  builtinToolSource,
  createAgent,
  createConversation,
  createFileSessionStore,
  createMcpServers,
  createPermissionPolicy,
  createToolRegistry,
  fileMcpAuthStore,
  loadConfig,
  onDemandNames,
  registryFromConfig,
  type McpServerConfig,
} from "@wraith-ai/core";

/** The shape a config file holds under `mcpServers`, and the one a server's README shows. */
const servers: Record<string, McpServerConfig> = {
  context7: { command: "npx", args: ["-y", "@upstash/context7-mcp"] },
  // `${VAR}` is filled in from the `env` given below; unset, this one server does not start.
  github: {
    url: "https://api.githubcopilot.com/mcp/",
    headers: { Authorization: "Bearer ${GITHUB_TOKEN}" },
  },
};

export async function main(prompt: string): Promise<void> {
  const cwd = process.cwd();
  const { config, paths } = loadConfig({ cwd, project: "trusted" });
  const providers = registryFromConfig(config, { env: (variable) => process.env[variable] });
  const store = createFileSessionStore({ dir: config.session.dir ?? paths.projectSessionsDir });
  const session = await store.create({ meta: { source: "example" } });

  // Connecting starts now and is not waited for: a server that is still
  // starting is named to the model at the first step after it connects.
  const mcp = createMcpServers(
    { ...config.mcpServers, ...servers },
    // Where `wraith mcp login` keeps its sign-ins, so a server signed in there connects here.
    { cwd, env: process.env, jobDir: paths.cacheDir, auth: fileMcpAuthStore(join(paths.userOAuthDir, "mcp")) },
  );

  const policy = createPermissionPolicy(
    {
      ...config.permissions,
      // Read-only calls to one server without a question; everything else from MCP asks.
      rules: [...config.permissions.rules, { tool: "mcp__context7__*", decision: "allow" }],
    },
    { cwd },
  );
  const tools = await createToolRegistry({
    sources: [builtinToolSource(), mcp.toolSource()],
    cwd,
    policy,
  });
  // The registry itself is the runner: a wrapper of your own must pass
  // `onDemandTools` on, or the model is never told what it can call.
  const agent = createAgent({ model: await providers.resolve(), tools });
  const chat = createConversation({ agent, session, store });

  chat.subscribe((event) => {
    if (event.type === "text-delta") process.stdout.write(event.text);
    if (event.type === "delivery" && event.record.type === "message") {
      const names = onDemandNames(event.record.message);
      if (names !== undefined) process.stdout.write(`\n[${String(names.length)} MCP tools available]\n`);
    }
    if (event.type === "tool-call") process.stdout.write(`\n→ ${event.toolName}\n`);
    if (event.type === "run-finish") process.stdout.write("\n");
  });
  const unsubscribe = mcp.subscribe(() => {
    for (const server of mcp.status()) {
      if (server.state === "failed") process.stderr.write(`MCP ${server.name}: ${server.error ?? "failed"}\n`);
      if (server.state === "needs-sign-in") process.stderr.write(`MCP ${server.name}: needs a sign-in\n`);
    }
  });

  try {
    await chat.send(prompt);
  } finally {
    unsubscribe();
    await chat.close();
    await tools.close();
    // Last: the registry's close leaves them running on purpose.
    await mcp.close();
  }
  process.stdout.write(`session ${session.id}\n`);
}

if (import.meta.main) {
  await main(process.argv[2] ?? "what does the context7 server know about bun test?");
}
