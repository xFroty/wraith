/**
 * An MCP server small enough to read: the 2025 handshake, `tools/list`,
 * `tools/call` and the list-changed notice, written by hand so a test sees
 * every message. Runs in memory (`fakeServer`) or as a process
 * (`fake-server-main.ts`).
 */

export interface FakeTool {
  name: string;
  description?: string;
  inputSchema?: Record<string, unknown>;
  annotations?: Record<string, unknown>;
  answer?: (args: Record<string, unknown>) => unknown;
}

type Message = { jsonrpc: "2.0"; id?: number | string; method?: string; params?: Record<string, unknown> };

export interface FakeServer {
  /** Feed it what the client sent. */
  receive(message: Message): void;
  /** Says the tool list changed. */
  announceToolsChanged(): void;
  readonly seen: Message[];
}

export function fakeServer(tools: () => FakeTool[], send: (message: unknown) => void): FakeServer {
  const seen: Message[] = [];
  const reply = (id: number | string, result: unknown): void => send({ jsonrpc: "2.0", id, result });
  const fail = (id: number | string, code: number, message: string): void =>
    send({ jsonrpc: "2.0", id, error: { code, message } });

  return {
    seen,
    receive(message) {
      seen.push(message);
      if (message.id === undefined) return;
      const id = message.id;
      const params = message.params ?? {};
      switch (message.method) {
        case "initialize":
          reply(id, {
            protocolVersion: params["protocolVersion"],
            capabilities: { tools: { listChanged: true } },
            serverInfo: { name: "fake", version: "1.0.0" },
          });
          return;
        case "tools/list":
          reply(id, {
            tools: tools().map((tool) => ({
              name: tool.name,
              ...(tool.description === undefined ? {} : { description: tool.description }),
              inputSchema: tool.inputSchema ?? { type: "object", properties: {} },
              ...(tool.annotations === undefined ? {} : { annotations: tool.annotations }),
            })),
          });
          return;
        case "tools/call": {
          const tool = tools().find((candidate) => candidate.name === params["name"]);
          if (tool === undefined) {
            fail(id, -32602, `Unknown tool: ${String(params["name"])}`);
            return;
          }
          const args = (params["arguments"] ?? {}) as Record<string, unknown>;
          Promise.resolve(tool.answer?.(args) ?? { content: [{ type: "text", text: "ok" }] }).then(
            (result) => reply(id, result),
            (error: unknown) => fail(id, -32603, String(error)),
          );
          return;
        }
        default:
          fail(id, -32601, `Method not found: ${String(message.method)}`);
      }
    },
    announceToolsChanged() {
      send({ jsonrpc: "2.0", method: "notifications/tools/list_changed" });
    },
  };
}
