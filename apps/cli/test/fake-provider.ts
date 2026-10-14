import { createServer, type Server } from "node:http";

/**
 * An OpenAI-shaped endpoint that answers from a script.
 *
 * The point is to exercise the real SDK, the real loop and the real CLI process
 * without a network or a bill. Mocking the model object would skip the request
 * body, the streaming format and the provider factory — which is exactly where
 * this kind of code goes wrong.
 */

export interface ScriptedToolCall {
  name: string;
  arguments: Record<string, unknown>;
}

export interface ScriptedTurn {
  /** Text the assistant streams back. */
  text?: string;
  /** A tool call the assistant asks for instead of finishing. */
  toolCall?: ScriptedToolCall;
  /**
   * Several calls in one step, the way a model asks for them in practice.
   *
   * Worth having its own field rather than a longer script: a model that wants
   * three things announces all three before any of them runs, and a front end
   * that pairs answers to questions cannot be tested with one call per step —
   * with one call the order is right whatever the code does.
   */
  toolCalls?: readonly ScriptedToolCall[];
  /** Refuse the request with this HTTP status instead of answering. */
  status?: number;
}

/**
 * A turn, or a turn worked out from the request that asks for it. A task's id
 * and the path of its log are made at run time, so a script that uses them has
 * to read them out of the tool result it is answering.
 */
export type Scripted =
  | ScriptedTurn
  | ((request: Record<string, unknown>) => ScriptedTurn | Promise<ScriptedTurn>);

export interface FakeProviderOptions {
  /**
   * Answers for non-streaming calls, in order.
   *
   * Everything beside the conversation — the approval classifier, the compactor
   * — asks with `generateText`, which sends `stream: false` and expects a plain
   * JSON completion rather than an event stream. Answering both shapes from one
   * endpoint is what lets an end-to-end test cover a run *and* its judge.
   */
  answers?: readonly string[];
  /**
   * A cost in the usage block, the way OpenRouter reports one.
   *
   * Added here rather than stubbed further up on purpose:
   * the number then travels through the vendor's own metadata parser, so the
   * test answers "can we read a real one" instead of checking our arithmetic
   * against itself.
   */
  cost?: number;
  /**
   * What the upstream charged, under `cost_details`.
   *
   * Only additional money when `isByok` is set. On an ordinary account
   * OpenRouter reports it **equal to `cost`** — the same spending described
   * twice — which is exactly how a bill ends up doubled.
   */
  upstreamCost?: number;
  /** `usage.is_byok`, the only field that tells the two billings apart. */
  isByok?: boolean;
  /** Which upstream OpenRouter says it routed to. */
  routedProvider?: string;
}

export interface FakeProvider {
  baseURL: string;
  /** Bodies received, in order, for asserting on what the CLI actually sent. */
  requests: Record<string, unknown>[];
  /** The `Authorization` header of each request, in the same order. */
  authorizations: string[];
  close(): Promise<void>;
}

function completionFor(text: string, options: FakeProviderOptions): string {
  return JSON.stringify({
    id: "chat-1",
    object: "chat.completion",
    created: 0,
    model: "fake",
    choices: [
      { index: 0, message: { role: "assistant", content: text }, finish_reason: "stop" },
    ],
    usage: usageBlock(options),
  });
}

function chunk(payload: unknown): string {
  return `data: ${JSON.stringify(payload)}\n\n`;
}

/** The usage block, in the wire shape OpenRouter sends it. */
function usageBlock(options: FakeProviderOptions): Record<string, unknown> {
  return {
    prompt_tokens: 11,
    completion_tokens: 7,
    total_tokens: 18,
    ...(options.cost === undefined ? {} : { cost: options.cost, is_byok: options.isByok === true }),
    ...(options.upstreamCost === undefined
      ? {}
      : { cost_details: { upstream_inference_cost: options.upstreamCost } }),
  };
}

function streamFor(turn: ScriptedTurn, options: FakeProviderOptions): string {
  const base = { id: "chat-1", object: "chat.completion.chunk", created: 0, model: "fake" };
  const parts: string[] = [];

  const calls = turn.toolCalls ?? (turn.toolCall === undefined ? [] : [turn.toolCall]);

  if (calls.length > 0) {
    parts.push(
      chunk({
        ...base,
        choices: [
          {
            index: 0,
            delta: {
              tool_calls: calls.map((call, index) => ({
                index,
                id: `call-${String(index + 1)}`,
                type: "function",
                function: { name: call.name, arguments: JSON.stringify(call.arguments) },
              })),
            },
          },
        ],
      }),
    );
    parts.push(
      chunk({ ...base, choices: [{ index: 0, delta: {}, finish_reason: "tool_calls" }] }),
    );
  } else {
    for (const piece of (turn.text ?? "").match(/.{1,8}/gs) ?? []) {
      parts.push(chunk({ ...base, choices: [{ index: 0, delta: { content: piece } }] }));
    }
    parts.push(chunk({ ...base, choices: [{ index: 0, delta: {}, finish_reason: "stop" }] }));
  }

  parts.push(
    chunk({
      ...base,
      ...(options.routedProvider === undefined ? {} : { provider: options.routedProvider }),
      choices: [],
      usage: usageBlock(options),
    }),
  );
  parts.push("data: [DONE]\n\n");
  return parts.join("");
}

export async function startFakeProvider(
  script: readonly Scripted[],
  options: FakeProviderOptions = {},
): Promise<FakeProvider> {
  const requests: Record<string, unknown>[] = [];
  const authorizations: string[] = [];
  let turn = 0;
  let answer = 0;

  const server: Server = createServer((request, response) => {
    const chunks: Buffer[] = [];
    request.on("data", (piece: Buffer) => chunks.push(piece));
    request.on("end", () => {
      const body = Buffer.concat(chunks).toString("utf8");
      const parsed = body === "" ? {} : (JSON.parse(body) as Record<string, unknown>);
      requests.push(parsed);
      authorizations.push(request.headers.authorization ?? "");

      if (parsed.stream !== true) {
        const answers = options.answers ?? ["allow"];
        const text = answers[Math.min(answer, answers.length - 1)] ?? "allow";
        answer += 1;

        response.writeHead(200, { "content-type": "application/json" });
        response.end(completionFor(text, options));
        return;
      }

      const next = script[Math.min(turn, script.length - 1)] ?? { text: "done" };
      turn += 1;

      void Promise.resolve(typeof next === "function" ? next(parsed) : next).then((scripted) => {
        if (scripted.status !== undefined) {
          response.writeHead(scripted.status, { "content-type": "application/json" });
          response.end(
            JSON.stringify({ error: { message: "Invalid API key provided.", type: "invalid_request_error" } }),
          );
          return;
        }

        response.writeHead(200, {
          "content-type": "text/event-stream",
          "cache-control": "no-cache",
        });
        response.end(streamFor(scripted, options));
      });
    });
  });

  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  const port = typeof address === "object" && address !== null ? address.port : 0;

  return {
    baseURL: `http://127.0.0.1:${String(port)}/v1`,
    requests,
    authorizations,
    close: () =>
      new Promise<void>((resolve) => {
        server.close(() => resolve());
      }),
  };
}
