import { afterAll, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import { generateText, jsonSchema, type ModelMessage, streamText, tool } from "ai";
import { configSchema } from "../../../src/config/schema";
import { isAgentError } from "../../../src/errors";
import { withRequestFields } from "../../../src/providers/cache";
import { collectStream } from "../../../src/providers/factories/openai-codex";
import { type CredentialStore, memoryCredentialStore } from "../../../src/providers/oauth";
import { registryFromConfig } from "../../../src/providers/registry";
import { CALL_TOOL_NAME, callToolInput, SEARCH_TOOLS_NAME } from "../../../src/tools/on-demand";

/**
 * The real SDK and the real registry against a local server that speaks the
 * Responses stream. Everything the backend needs differently is asserted on the
 * request as it arrives, because that is the only place the middleware's work
 * is visible — each layer on its own would pass with any of it missing.
 */

function base64Url(text: string): string {
  return btoa(text).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

const ACCESS = `${base64Url("{}")}.${base64Url(
  JSON.stringify({ "https://api.openai.com/auth": { chatgpt_account_id: "acct-123" } }),
)}.sig`;
const HOUR = 3_600_000;

// The registry's settings are looser than the SDK's overloads; the loop casts at
// one boundary for the same reason (loop.ts).
type StreamOptions = Parameters<typeof streamText>[0];
type GenerateOptions = Parameters<typeof generateText>[0];

interface Seen {
  path: string;
  headers: Headers;
  body: Record<string, unknown>;
}

let server: ReturnType<typeof Bun.serve>;
let seen: Seen[] = [];
let reply: () => Response;

const sse = (events: unknown[]) =>
  new Response(events.map((event) => `data: ${JSON.stringify(event)}\n\n`).join(""), {
    headers: { "Content-Type": "text/event-stream" },
  });

const hello = () =>
  sse([
    { type: "response.created", response: { id: "resp_1", created_at: 1_700_000_000, model: "gpt-5.5" } },
    { type: "response.output_item.added", output_index: 0, item: { type: "message", id: "msg_1" } },
    { type: "response.output_text.delta", item_id: "msg_1", output_index: 0, delta: "Hel" },
    { type: "response.output_text.delta", item_id: "msg_1", output_index: 0, delta: "lo" },
    { type: "response.output_item.done", output_index: 0, item: { type: "message", id: "msg_1" } },
    { type: "response.completed", response: { usage: { input_tokens: 10, output_tokens: 2 } } },
  ]);

beforeAll(() => {
  server = Bun.serve({
    port: 0,
    async fetch(request) {
      seen.push({
        path: new URL(request.url).pathname,
        headers: request.headers,
        body: (await request.json()) as Record<string, unknown>,
      });
      return reply();
    },
  });
});

afterAll(() => {
  void server.stop(true);
});

beforeEach(() => {
  seen = [];
  reply = hello;
});

/** `null` for a host with no store at all — `undefined` would pick the default. */
function registry(
  store: CredentialStore | null = memoryCredentialStore({
    codex: { access: ACCESS, refresh: "r", expires: Date.now() + HOUR },
  }),
) {
  const config = configSchema.parse({
    providers: { codex: { type: "openai-codex", baseURL: `http://127.0.0.1:${String(server.port)}/codex` } },
    defaultModel: "codex:gpt-5.5",
  });
  return registryFromConfig(config, store === null ? {} : { credentials: store });
}

const history: ModelMessage[] = [
  { role: "user", content: "earlier question" },
  {
    role: "assistant",
    content: [
      {
        type: "reasoning",
        text: "thought about it",
        providerOptions: { openai: { itemId: "rs_old", reasoningEncryptedContent: "enc-old" } },
      },
      { type: "text", text: "earlier answer", providerOptions: { openai: { itemId: "msg_old" } } },
    ],
  },
  { role: "user", content: "now this" },
];

describe("a turn through the Codex backend", () => {
  test("reaches {baseURL}/responses signed in, with the session on its headers", async () => {
    const resolved = await registry().resolve();
    const result = streamText({
      model: resolved.languageModel,
      prompt: "hi",
      ...withRequestFields(resolved.settings, resolved.requestFields("session-1")),
    } as StreamOptions);
    expect(await result.text).toBe("Hello");

    const request = seen[0];
    expect(request?.path).toBe("/codex/responses");
    expect(request?.headers.get("authorization")).toBe(`Bearer ${ACCESS}`);
    expect(request?.headers.get("chatgpt-account-id")).toBe("acct-123");
    expect(request?.headers.get("originator")).toBe("wraith");
    expect(request?.headers.get("session-id")).toBe("session-1");
    expect(request?.body["prompt_cache_key"]).toBe("session-1");
  });

  test("the body is what the backend takes, whatever the caller asked for", async () => {
    const resolved = await registry().resolve();
    const result = streamText({
      model: resolved.languageModel,
      system: "SYSTEM PROMPT",
      messages: history,
      maxOutputTokens: 100,
      tools: {
        read_file: tool({
          description: "Read a file",
          inputSchema: jsonSchema({ type: "object", properties: { path: { type: "string" } } }),
        }),
      },
      ...resolved.settings,
    } as StreamOptions);
    await result.text;

    const body = seen[0]?.body ?? {};
    const input = body["input"] as Array<Record<string, unknown>>;

    expect(body["instructions"]).toBe("SYSTEM PROMPT");
    expect(input.some((item) => item["role"] === "system" || item["role"] === "developer")).toBe(false);
    expect(body["store"]).toBe(false);
    expect(body["stream"]).toBe(true);
    expect(body["include"]).toContain("reasoning.encrypted_content");
    expect(body).not.toHaveProperty("max_output_tokens");
    expect((body["tools"] as Array<Record<string, unknown>>)[0]?.["strict"]).toBe(false);

    // Stateless replay: the reasoning travels as its encrypted content, and no
    // item points at a server-side copy that store: false never made.
    const reasoning = input.find((item) => item["type"] === "reasoning");
    expect(reasoning?.["encrypted_content"]).toBe("enc-old");
    expect(input.every((item) => item["id"] === undefined)).toBe(true);
    expect(input.some((item) => item["type"] === "item_reference")).toBe(false);
  });

  /**
   * One reasoning item arrives as a part per summary, and only the last part
   * carries the encrypted content. With the ids gone the SDK cannot join them,
   * so it skipped the others with a warning — on every request, for the rest of
   * the session, straight onto the terminal.
   */
  test("a reasoning item in several parts is replayed once, and without a warning", async () => {
    const twoParts: ModelMessage[] = [
      { role: "user", content: "earlier question" },
      {
        role: "assistant",
        content: [
          { type: "reasoning", text: "first summary", providerOptions: { openai: { itemId: "rs_two" } } },
          {
            type: "reasoning",
            text: "second summary",
            providerOptions: { openai: { itemId: "rs_two", reasoningEncryptedContent: "enc-two" } },
          },
          // Thought on another provider, before a switch to this one: nothing here can use it.
          { type: "reasoning", text: "from elsewhere", providerOptions: { openrouter: { format: "x" } } },
          { type: "text", text: "earlier answer" },
        ],
      },
      { role: "user", content: "now this" },
    ];
    const resolved = await registry().resolve();
    const result = streamText({ model: resolved.languageModel, messages: twoParts, ...resolved.settings } as StreamOptions);
    await result.text;

    const input = seen[0]?.body["input"] as Array<Record<string, unknown>>;
    const reasoning = input.filter((item) => item["type"] === "reasoning");

    expect(reasoning).toHaveLength(1);
    expect(reasoning[0]?.["encrypted_content"]).toBe("enc-two");
    expect(await result.warnings).toEqual([]);
  });

  /**
   * The SDK turns a call named `tool_search` into OpenAI's own tool search item,
   * which needs `arguments`, and the backend refused every later request of the
   * session. Ours is named so that it stays an ordinary function call.
   */
  test("the on-demand search goes back as an ordinary function call", async () => {
    const searched = (name: string): ModelMessage[] => [
      { role: "user", content: "find the docs tool" },
      {
        role: "assistant",
        content: [{ type: "tool-call", toolCallId: "c1", toolName: name, input: { query: "select:mcp__docs__read" } }],
      },
      {
        role: "tool",
        content: [{ type: "tool-result", toolCallId: "c1", toolName: name, output: { type: "text", value: "{}" } }],
      },
    ];
    const tools = (name: string) => ({
      [name]: tool({ description: "Search tools", inputSchema: jsonSchema({ type: "object" }) }),
    });
    const send = async (name: string) => {
      seen = [];
      const resolved = await registry().resolve();
      const result = streamText({ model: resolved.languageModel, messages: searched(name), tools: tools(name), ...resolved.settings } as StreamOptions);
      await result.text;
      return seen[0]?.body["input"] as Array<Record<string, unknown>>;
    };

    const ours = await send(SEARCH_TOOLS_NAME);
    expect(ours.find((item) => item["type"] === "function_call")).toMatchObject({
      name: SEARCH_TOOLS_NAME,
      arguments: JSON.stringify({ query: "select:mcp__docs__read" }),
    });
    expect(ours.some((item) => item["type"] === "tool_search_call")).toBe(false);

    // Why the name: the SDK's own. If this starts failing, the SDK stopped claiming it.
    const claimed = await send("tool_search");
    expect(claimed.find((item) => item["type"] === "tool_search_call")?.["arguments"]).toBeUndefined();
  });

  // OpenAI takes no `propertyNames`; the SDK drops it and warns, on every
  // request, straight onto the terminal.
  test("the call through to an on-demand tool declares nothing OpenAI drops", async () => {
    const resolved = await registry().resolve();
    const result = streamText({
      model: resolved.languageModel,
      prompt: "hi",
      tools: { [CALL_TOOL_NAME]: { description: "Call a tool", inputSchema: callToolInput } },
      ...resolved.settings,
    } as StreamOptions);
    await result.text;

    expect(await result.warnings).toEqual([]);
    expect(callToolInput.safeParse({ name: "x", arguments: { a: 1 } }).success).toBe(true);
    expect(callToolInput.safeParse({ name: "x", arguments: "a" }).success).toBe(false);
  });

  test("generateText is served from the stream the backend insists on", async () => {
    const resolved = await registry().resolve();
    const result = await generateText({ model: resolved.languageModel, prompt: "hi", ...resolved.settings } as GenerateOptions);

    expect(seen[0]?.body["stream"]).toBe(true);
    expect(result.text).toBe("Hello");
    expect(result.usage.inputTokens).toBe(10);
    expect(result.usage.outputTokens).toBe(2);
  });
});

describe("effort on Codex", () => {
  const stamped = (effort: string): ModelMessage[] => [
    { role: "user", content: "earlier question" },
    { role: "assistant", content: "earlier answer", providerOptions: { turn: { effort } } },
    { role: "user", content: "now this" },
  ];
  const send = async (ref: string, reasoning: string, messages: ModelMessage[]) => {
    seen = [];
    const resolved = await registry().resolve(ref, { reasoning: reasoning as never });
    const result = streamText({
      model: resolved.languageModel,
      system: "SYSTEM PROMPT",
      messages,
      ...resolved.settings,
    } as StreamOptions);
    await result.text;
    const body = seen[0]?.body ?? {};
    return { body, input: body["input"] as Array<Record<string, unknown>>, warnings: await result.warnings };
  };

  // The SDK's own model table lists neither for these models and would send
  // another level in their place, with only a warning to say so.
  test("the level goes as asked, never one the SDK's table prefers", async () => {
    const none = await send("codex:gpt-6-astra", "none", [{ role: "user", content: "hi" }]);
    expect(none.body["reasoning"]).toMatchObject({ effort: "none" });
    expect(none.warnings).toEqual([]);

    const max = await send("codex:gpt-5.5", "max", [{ role: "user", content: "hi" }]);
    expect(max.body["reasoning"]).toMatchObject({ effort: "max" });
    expect(max.warnings).toEqual([]);
  });

  test("on a listed model a change mid-conversation is an update before the turn", async () => {
    const { body, input } = await send("codex:gpt-6-luna", "max", stamped("low"));

    expect(body["reasoning"]).toMatchObject({ effort: "low" });
    expect(body["instructions"]).toBe("SYSTEM PROMPT");
    expect(input.map((item) => item["type"] ?? item["role"])).toEqual([
      "user",
      "assistant",
      "configuration_update",
      "user",
    ]);
    expect(input[2]).toEqual({ type: "configuration_update", reasoning: { effort: "max" } });
  });

  test("a model off the list changes by request", async () => {
    const { body, input } = await send("codex:gpt-5.5", "max", stamped("low"));

    expect(body["reasoning"]).toMatchObject({ effort: "max" });
    expect(input.some((item) => item["type"] === "configuration_update")).toBe(false);
  });
});

describe("what the backend refuses", () => {
  test("a spent plan says which plan and when it comes back, without a retry", async () => {
    reply = () =>
      Response.json(
        {
          error: {
            code: "usage_limit_reached",
            plan_type: "PLUS",
            resets_at: Math.floor(Date.now() / 1000) + 600,
          },
        },
        { status: 429 },
      );
    const resolved = await registry().resolve();

    const error = await generateText({ model: resolved.languageModel, prompt: "hi" }).catch((e: unknown) => e);

    expect(isAgentError(error) && error.code).toBe("provider/rate-limited");
    expect(error instanceof Error && error.message).toContain("plus plan");
    expect(error instanceof Error && error.message).toMatch(/about (9|10) min/);
    expect(seen).toHaveLength(1);
  });

  test("a refused token asks for a new sign-in rather than blaming an API key", async () => {
    reply = () => new Response("", { status: 401 });
    const resolved = await registry().resolve();

    const error = await generateText({ model: resolved.languageModel, prompt: "hi" }).catch((e: unknown) => e);

    expect(isAgentError(error) && error.code).toBe("config/not-signed-in");
    expect(isAgentError(error) && error.message).toBe('ChatGPT rejected the sign-in for "codex".');
    expect(isAgentError(error) && error.details).toEqual({ provider: "codex", status: 401 });
  });

  test("no sign-in on file stops before any request", async () => {
    const resolved = await registry(memoryCredentialStore()).resolve();

    const error = await generateText({ model: resolved.languageModel, prompt: "hi" }).catch((e: unknown) => e);

    expect(isAgentError(error) && error.code).toBe("config/not-signed-in");
    expect(seen).toHaveLength(0);
  });

  test("a host that keeps no sign-ins is told so when the model is built", async () => {
    const error = await registry(null)
      .resolve()
      .catch((e: unknown) => e);
    expect(isAgentError(error) && error.code).toBe("config/not-signed-in");
  });
});

describe("the registry and a provider that signs in", () => {
  test("reports sign-in instead of a missing key, and knows how to sign in", async () => {
    const config = configSchema.parse({
      providers: { codex: { type: "openai-codex" }, openrouter: { type: "openrouter" } },
    });
    const providers = registryFromConfig(config);

    expect(providers.keyOrigin("codex")).toEqual({ source: "sign-in" });
    expect(providers.keyOrigin("openrouter").source).toBe("none");
    expect(await providers.oauthMethod("codex")).toBeDefined();
    expect(await providers.oauthMethod("openrouter")).toBeUndefined();
  });

  test("an unknown provider is an error, not a quiet undefined", async () => {
    const providers = registryFromConfig(configSchema.parse({}));
    const error = await providers.oauthMethod("nope").catch((e: unknown) => e);
    expect(isAgentError(error) && error.code).toBe("provider/unknown");
  });
});

describe("collectStream", () => {
  type StreamResult = Parameters<typeof collectStream>[0];
  const streamOf = (parts: unknown[]): StreamResult =>
    ({
      stream: new ReadableStream({
        start(controller) {
          for (const part of parts) controller.enqueue(part as never);
          controller.close();
        },
      }),
    }) as StreamResult;

  const usage = {
    inputTokens: { total: 1, noCache: 1, cacheRead: 0, cacheWrite: 0 },
    outputTokens: { total: 1, text: 1, reasoning: 0 },
  };
  const stop = { unified: "stop", raw: "completed" };

  test("keeps reasoning's closing metadata, where the encrypted content arrives", async () => {
    const result = await collectStream(
      streamOf([
        { type: "reasoning-start", id: "r", providerMetadata: { openai: { itemId: "rs_1", reasoningEncryptedContent: null } } },
        { type: "reasoning-delta", id: "r", delta: "hmm" },
        { type: "reasoning-end", id: "r", providerMetadata: { openai: { itemId: "rs_1", reasoningEncryptedContent: "enc" } } },
        { type: "tool-input-start", id: "t", toolName: "grep" },
        { type: "tool-call", toolCallId: "t", toolName: "grep", input: "{}" },
        { type: "finish", usage, finishReason: { unified: "tool-calls", raw: "completed" } },
      ]),
    );

    expect(result.content).toEqual([
      { type: "reasoning", text: "hmm", providerMetadata: { openai: { itemId: "rs_1", reasoningEncryptedContent: "enc" } } },
      { type: "tool-call", toolCallId: "t", toolName: "grep", input: "{}" },
    ]);
    expect(result.finishReason.unified).toBe("tool-calls");
  });

  test("an error part is thrown, and a stream with no finish is not a result", async () => {
    await expect(collectStream(streamOf([{ type: "error", error: new Error("upstream") }]))).rejects.toThrow("upstream");
    await expect(collectStream(streamOf([{ type: "text-start", id: "x" }]))).rejects.toThrow("finished");
    expect((await collectStream(streamOf([{ type: "finish", usage, finishReason: stop }]))).content).toEqual([]);
  });
});
