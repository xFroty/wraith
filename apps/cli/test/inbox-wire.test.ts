import { afterEach, describe, expect, test } from "bun:test";
import {
  agentForModel,
  createInbox,
  createProviderRegistry,
  createSession,
  hostMessage,
  loadConfig,
  run,
  type ToolRunner,
} from "@wraith-ai/core";
import { collect, stubToolRunner } from "@wraith-ai/testing";
import { type FakeProvider, startFakeProvider } from "./fake-provider";

/**
 * A delivery from the inbox as the vendor receives it, through the real SDK
 * and factory. A leaked stamp shows in the request body and nowhere else.
 */

let provider: FakeProvider | undefined;

afterEach(async () => {
  await provider?.close();
  provider = undefined;
});

async function agentThrough(type: "openai-compatible" | "openrouter", tools: ToolRunner) {
  provider = await startFakeProvider([
    { toolCall: { name: "read_file", arguments: { path: "a.txt" } } },
    { text: "done" },
  ]);

  const { config } = loadConfig({
    project: "untrusted",
    cwd: "/nowhere",
    home: "/nowhere",
    env: {},
    readFile: () => null,
    hasProjectDir: () => false,
    entryKind: () => undefined,
    overrides: {
      providers: { local: { type, baseURL: provider.baseURL } },
      defaultModel: "local:test-model",
      capabilities: { source: "off" },
    },
  });
  const providers = createProviderRegistry(config, {
    env: (name) => (name === "LOCAL_API_KEY" ? "not-checked" : undefined),
  });

  return { agent: agentForModel(await providers.resolve(), { tools }), provider };
}

describe.each(["openai-compatible", "openrouter"] as const)("a delivery through %s", (type) => {
  test("goes out as a user message right after the tool result, without its stamp", async () => {
    const inbox = createInbox();
    const stub = stubToolRunner({ output: "file contents" });
    const tools: ToolRunner = {
      modelTools: stub.modelTools,
      execute: async (call, context) => {
        inbox.push({ type: "message", message: hostMessage("the build finished") });
        return stub.execute(call, context);
      },
    };
    const { agent, provider: endpoint } = await agentThrough(type, tools);

    const { result } = await collect(
      run(agent, { session: createSession("wire"), prompt: "read a.txt" }, { inbox }),
    );
    expect(result.reason).toBe("stop");

    const second = endpoint.requests[1] as { messages: { role: string; content: unknown }[] };
    expect(second.messages.slice(-3).map((message) => message.role)).toEqual([
      "assistant",
      "tool",
      "user",
    ]);
    expect(JSON.stringify(second.messages.at(-1))).toContain("the build finished");

    // The stamp is ours: it marks the message in the log, and no vendor is sent it.
    const body = JSON.stringify(second);
    expect(body).not.toContain('"turn"');
    expect(body).not.toContain('"from"');
  });
});
