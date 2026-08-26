import { createServer, type Server } from "node:http";

/**
 * An OpenAI-shaped endpoint that answers from a script.
 *
 * The point is to exercise the real SDK, the real loop and the real CLI process
 * without a network or a bill. Mocking the model object would skip the request
 * body, the streaming format and the provider factory — which is exactly where
 * this kind of code goes wrong.
 */

export interface ScriptedTurn {
  /** Text the assistant streams back. */
  text?: string;
  /** A tool call the assistant asks for instead of finishing. */
  toolCall?: { name: string; arguments: Record<string, unknown> };
}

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
}

export interface FakeProvider {
  baseURL: string;
  /** Bodies received, in order, for asserting on what the CLI actually sent. */
  requests: Record<string, unknown>[];
  close(): Promise<void>;
}

function completionFor(text: string): string {
  return JSON.stringify({
    id: "chat-1",
    object: "chat.completion",
    created: 0,
    model: "fake",
    choices: [
      { index: 0, message: { role: "assistant", content: text }, finish_reason: "stop" },
    ],
    usage: { prompt_tokens: 11, completion_tokens: 7, total_tokens: 18 },
  });
}

function chunk(payload: unknown): string {
  return `data: ${JSON.stringify(payload)}\n\n`;
}

function streamFor(turn: ScriptedTurn): string {
  const base = { id: "chat-1", object: "chat.completion.chunk", created: 0, model: "fake" };
  const parts: string[] = [];

  if (turn.toolCall !== undefined) {
    parts.push(
      chunk({
        ...base,
        choices: [
          {
            index: 0,
            delta: {
              tool_calls: [
                {
                  index: 0,
                  id: "call-1",
                  type: "function",
                  function: {
                    name: turn.toolCall.name,
                    arguments: JSON.stringify(turn.toolCall.arguments),
                  },
                },
              ],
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
      choices: [],
      usage: { prompt_tokens: 11, completion_tokens: 7, total_tokens: 18 },
    }),
  );
  parts.push("data: [DONE]\n\n");
  return parts.join("");
}

export async function startFakeProvider(
  script: readonly ScriptedTurn[],
  options: FakeProviderOptions = {},
): Promise<FakeProvider> {
  const requests: Record<string, unknown>[] = [];
  let turn = 0;
  let answer = 0;

  const server: Server = createServer((request, response) => {
    const chunks: Buffer[] = [];
    request.on("data", (piece: Buffer) => chunks.push(piece));
    request.on("end", () => {
      const body = Buffer.concat(chunks).toString("utf8");
      const parsed = body === "" ? {} : (JSON.parse(body) as Record<string, unknown>);
      requests.push(parsed);

      if (parsed.stream !== true) {
        const answers = options.answers ?? ["allow"];
        const text = answers[Math.min(answer, answers.length - 1)] ?? "allow";
        answer += 1;

        response.writeHead(200, { "content-type": "application/json" });
        response.end(completionFor(text));
        return;
      }

      const scripted = script[Math.min(turn, script.length - 1)] ?? { text: "done" };
      turn += 1;

      response.writeHead(200, {
        "content-type": "text/event-stream",
        "cache-control": "no-cache",
      });
      response.end(streamFor(scripted));
    });
  });

  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  const port = typeof address === "object" && address !== null ? address.port : 0;

  return {
    baseURL: `http://127.0.0.1:${String(port)}/v1`,
    requests,
    close: () =>
      new Promise<void>((resolve) => {
        server.close(() => resolve());
      }),
  };
}
