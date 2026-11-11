import { afterEach, describe, expect, test } from "bun:test";
import { InMemoryTransport } from "@modelcontextprotocol/client";
import { sequentialIds } from "@wraith-ai/testing";
import type { ToolRunContext } from "../../../src/agent/tools";
import { isAgentError } from "../../../src/errors";
import { createPermissionPolicy } from "../../../src/permissions/policy";
import type { ToolContext } from "../../../src/tools/define";
import type { McpServerConfig } from "../../../src/tools/mcp/config";
import { createMcpServers, type McpServers } from "../../../src/tools/mcp/servers";
import { createToolRegistry } from "../../../src/tools/registry";
import { fakeServer, type FakeServer, type FakeTool } from "./fake-server";

/**
 * The servers object against fake servers in memory: the protocol is the
 * SDK's, so these test what we do with it — states, tools, changes, stops.
 */

const searchTool: FakeTool = {
  name: "search",
  description: "Search the docs.",
  inputSchema: { type: "object", properties: { query: { type: "string" } } },
  annotations: { readOnlyHint: true },
  answer: (args) => ({ content: [{ type: "text", text: `found ${String(args["query"])}` }] }),
};

const brokenTool: FakeTool = {
  name: "broken",
  answer: () => ({ content: [{ type: "text", text: "the index is gone" }], isError: true }),
};

const structuredTool: FakeTool = {
  name: "stats",
  answer: () => ({ content: [], structuredContent: { open: 3 } }),
};

interface Harness {
  mcp: McpServers;
  /** The fake behind each server name, once its transport was made. */
  servers: Map<string, FakeServer>;
  /** How many transports each name was given. */
  connects: Map<string, number>;
  /** Ends a server's side of the connection, as a crash does. */
  drop(name: string): Promise<void>;
}

const open: McpServers[] = [];
afterEach(async () => {
  for (const mcp of open.splice(0)) await mcp.close();
});

function harness(configs: Record<string, McpServerConfig>, tools: Record<string, () => FakeTool[]>): Harness {
  const servers = new Map<string, FakeServer>();
  const connects = new Map<string, number>();
  const ends = new Map<string, InMemoryTransport>();

  const mcp = createMcpServers(configs, {
    cwd: "/workspace",
    env: {},
    transportFor: (_, name) => {
      const [client, server] = InMemoryTransport.createLinkedPair();
      const fake = fakeServer(tools[name] ?? (() => []), (message) => void server.send(message as never));
      server.onmessage = (message) => fake.receive(message as never);
      void server.start();
      servers.set(name, fake);
      ends.set(name, server);
      connects.set(name, (connects.get(name) ?? 0) + 1);
      return client;
    },
  });
  open.push(mcp);

  return {
    mcp,
    servers,
    connects,
    drop: async (name) => {
      await ends.get(name)?.close();
    },
  };
}

const context: ToolContext = {
  cwd: "/workspace",
  signal: new AbortController().signal,
  logger: { debug() {}, info() {}, warn() {}, error() {} } as never,
  sessionId: "s",
  runId: "r",
  showChange: () => {},
  attach: () => {},
};

describe("MCP servers", () => {
  test("connect in the background and offer their tools on demand", async () => {
    const { mcp } = harness({ docs: { command: "docs-server" } }, { docs: () => [searchTool] });

    expect(mcp.status()).toEqual([{ name: "docs", state: "connecting", transport: "stdio", tools: 0 }]);
    await mcp.settled();

    expect(mcp.status()).toEqual([{ name: "docs", state: "connected", transport: "stdio", tools: 1 }]);
    const source = mcp.toolSource();
    expect(source).toMatchObject({ id: "mcp", namespace: "mcp", onDemand: true });
    expect(source.close).toBeUndefined();
    const tools = await source.list();
    expect(tools.map((tool) => tool.name)).toEqual(["docs__search"]);
    expect(tools[0]).toMatchObject({ danger: "exec", parallel: true, description: "Search the docs." });
    expect(tools[0]?.parameters).toEqual({ type: "object", properties: { query: { type: "string" } } });
  });

  test("an entry turned off or wrong is reported, and nothing is started for it", async () => {
    const { mcp, connects } = harness(
      { off: { command: "x", enabled: false }, wrong: { command: "x", url: "https://x/mcp" } },
      {},
    );
    await mcp.settled();

    expect(mcp.status()).toEqual([
      { name: "off", state: "disabled", tools: 0 },
      { name: "wrong", state: "failed", tools: 0, error: 'Give either "command" or "url", not both.' },
    ]);
    expect(connects.size).toBe(0);
  });

  test("a call reaches the server and its text comes back", async () => {
    const { mcp } = harness({ docs: { command: "x" } }, { docs: () => [searchTool, brokenTool, structuredTool] });
    await mcp.settled();
    const [search, broken, stats] = await mcp.toolSource().list();

    expect(await search?.execute({ query: "bun" }, context)).toBe("found bun");
    expect(await stats?.execute({}, context)).toBe('{\n  "open": 3\n}');
    const failure = await broken?.execute({}, context).catch((error: unknown) => error);
    expect(isAgentError(failure) && failure.code).toBe("mcp/tool-error");
    expect(String((failure as Error).message)).toBe("the index is gone");
  });

  test("a changed tool list is read again, and listeners hear of it", async () => {
    let tools = [searchTool];
    const { mcp, servers } = harness({ docs: { command: "x" } }, { docs: () => tools });
    await mcp.settled();
    let heard = 0;
    mcp.subscribe(() => {
      heard += 1;
    });

    tools = [searchTool, brokenTool];
    servers.get("docs")?.announceToolsChanged();
    await until(() => mcp.status()[0]?.tools === 2);

    expect((await mcp.toolSource().list()).map((tool) => tool.name)).toEqual(["docs__search", "docs__broken"]);
    expect(heard).toBeGreaterThan(0);
  });

  test("a server that goes away takes its tools, and a call says why", async () => {
    const { mcp, drop } = harness({ docs: { command: "x" } }, { docs: () => [searchTool] });
    await mcp.settled();
    const [search] = await mcp.toolSource().list();

    await drop("docs");
    await until(() => mcp.status()[0]?.state === "failed");

    expect(await mcp.toolSource().list()).toEqual([]);
    const failure = await search?.execute({ query: "x" }, context).catch((error: unknown) => error);
    expect(isAgentError(failure) && failure.code).toBe("mcp/unavailable");
  });

  test("an update starts what is new, restarts what changed and keeps the rest", async () => {
    const { mcp, connects } = harness(
      { docs: { command: "x" }, db: { command: "y" } },
      { docs: () => [searchTool], db: () => [brokenTool], extra: () => [] },
    );
    await mcp.settled();

    mcp.update({ docs: { command: "x" }, db: { command: "y", args: ["--fast"] }, extra: { command: "z" } });
    await mcp.settled();

    expect(Object.fromEntries(connects)).toEqual({ docs: 1, db: 2, extra: 1 });
    mcp.update({ docs: { command: "x" } });
    expect(mcp.status().map((status) => status.name)).toEqual(["docs"]);
  });

  test("reconnect starts a server again", async () => {
    const { mcp, connects } = harness({ docs: { command: "x" } }, { docs: () => [searchTool] });
    await mcp.settled();

    await mcp.reconnect("docs");

    expect(connects.get("docs")).toBe(2);
    expect(mcp.status()[0]?.state).toBe("connected");
  });

  test("closing a tool registry leaves the servers running", async () => {
    const { mcp } = harness({ docs: { command: "x" } }, { docs: () => [searchTool] });
    await mcp.settled();
    const registry = await createToolRegistry({
      sources: [mcp.toolSource()],
      cwd: "/workspace",
      policy: createPermissionPolicy({ mode: "yolo", rules: [] }, { cwd: "/workspace" }),
      newId: sequentialIds(),
    });

    await registry.close();

    expect(mcp.status()[0]?.state).toBe("connected");
  });

  test("a model reaches a server's tool through call_tool", async () => {
    const { mcp } = harness({ docs: { command: "x" } }, { docs: () => [searchTool] });
    await mcp.settled();
    const registry = await createToolRegistry({
      sources: [mcp.toolSource()],
      cwd: "/workspace",
      policy: createPermissionPolicy({ mode: "ask", rules: [{ tool: "mcp__docs__*", decision: "allow" }] }, {
        cwd: "/workspace",
      }),
      newId: sequentialIds(),
    });
    const runContext: ToolRunContext = { signal: new AbortController().signal, sessionId: "s", runId: "r" };

    expect(await registry.onDemandTools?.()).toEqual(["mcp__docs__search"]);
    const outcome = await registry.execute(
      { toolCallId: "c1", toolName: "call_tool", input: { name: "mcp__docs__search", arguments: { query: "bun" } } },
      runContext,
    );

    expect(outcome.output).toBe("found bun");
  });
});

async function until(condition: () => boolean, timeoutMs = 2_000): Promise<void> {
  const started = Date.now();
  while (!condition()) {
    if (Date.now() - started > timeoutMs) throw new Error("timed out waiting");
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
}
