import { resolve } from "node:path";
import {
  Client,
  SdkError,
  SdkErrorCode,
  SdkHttpError,
  StreamableHTTPClientTransport,
  UnauthorizedError,
  type Tool,
  type Transport,
} from "@modelcontextprotocol/client";
import { WRAITH } from "../../app";
import { AgentError } from "../../errors";
import { noopLogger, type Logger } from "../../logger";
import { CORE_VERSION } from "../../version";
import type { AgentTool } from "../define";
import type { ToolSource } from "../source";
import { serverEnvironment } from "./command";
import { checkMcpServer, type McpServerConfig, type ResolvedMcpServer } from "./config";
import { ServerProcessTransport } from "./stdio";
import { mcpTool, type McpCall } from "./tools";

/**
 * The MCP servers one process talks to.
 *
 * Made once per process and kept: a tool registry is made again on every
 * model change, and servers that came and went with it would restart each
 * time. The tool source it hands out closes nothing for the same reason.
 */

export const MCP_SOURCE_ID = "mcp";

/** For the handshake and the first tool list; a cold `npx` download takes most of it. */
const STARTUP_TIMEOUT_MS = 30_000;

export type McpServerState = "connecting" | "connected" | "failed" | "disabled";

export interface McpServerStatus {
  name: string;
  state: McpServerState;
  transport?: "stdio" | "http";
  /** Tools listed by a connected server. */
  tools: number;
  /** Why it failed: the reason, and for a process the end of its stderr. */
  error?: string;
}

export interface McpServersOptions {
  /** Where servers that are processes start, and what a relative `cwd` is relative to. */
  cwd: string;
  /** For `${VAR}`, and for the few variables a server process inherits. */
  env: Readonly<Record<string, string | undefined>>;
  /** What this client calls itself to servers. */
  clientInfo?: { name: string; version: string };
  logger?: Logger;
  /** Where the job-object helper is kept on Windows. */
  jobDir?: string;
  /** Replaces the transports, for tests. */
  transportFor?: (server: ResolvedMcpServer, name: string) => Transport;
}

export interface McpServers {
  /** For a tool registry: on demand, and never closing the servers. */
  toolSource(): ToolSource;
  /** Every configured server, by name. */
  status(): McpServerStatus[];
  /** Called on every change of state or of a tool list. */
  subscribe(listener: () => void): () => void;
  /** Starts what was added, stops what was removed, restarts what changed. */
  update(servers: Readonly<Record<string, McpServerConfig>>): void;
  reconnect(name: string): Promise<void>;
  /** Resolves when every server has connected or failed. For a listing, never for a chat. */
  settled(): Promise<void>;
  close(): Promise<void>;
}

interface Connection {
  readonly name: string;
  readonly config: McpServerConfig;
  readonly key: string;
  status: McpServerStatus;
  tools: AgentTool[];
  client: Client | undefined;
  attempt: Promise<void>;
  /** Raised by each attempt and by a stop, so a late answer from an old attempt changes nothing. */
  generation: number;
}

export function createMcpServers(
  servers: Readonly<Record<string, McpServerConfig>>,
  options: McpServersOptions,
): McpServers {
  const logger = options.logger ?? noopLogger;
  const clientInfo = options.clientInfo ?? { name: WRAITH.name, version: CORE_VERSION };
  const connections = new Map<string, Connection>();
  const listeners = new Set<() => void>();
  let closed = false;

  const notify = (): void => {
    for (const listener of listeners) {
      try {
        listener();
      } catch (error) {
        logger.warn("MCP status listener failed", { error: String(error) });
      }
    }
  };

  const callFor =
    (connection: Connection): McpCall =>
    async (toolName, args, { signal, timeoutMs }) => {
      const client = connection.client;
      if (connection.status.state !== "connected" || client === undefined) {
        const why = connection.status.error === undefined ? "." : `: ${connection.status.error}`;
        throw new AgentError("mcp/unavailable", `The MCP server "${connection.name}" is not connected${why}`, {
          details: { server: connection.name },
        });
      }
      try {
        return await client.callTool({ name: toolName, arguments: args }, { signal, timeout: timeoutMs });
      } catch (error) {
        if (error instanceof AgentError || signal.aborted) throw error;
        const timedOut = error instanceof SdkError && error.code === SdkErrorCode.RequestTimeout;
        throw new AgentError(
          "mcp/tool-error",
          timedOut
            ? `${toolName} did not answer within ${String(Math.round(timeoutMs / 1000))} s.`
            : error instanceof Error
              ? error.message
              : String(error),
          { cause: error, details: { server: connection.name, toolName } },
        );
      }
    };

  const toolsOf = (connection: Connection, server: ResolvedMcpServer, tools: readonly Tool[]): AgentTool[] =>
    tools.map((tool) => mcpTool(connection.name, tool, callFor(connection), server.timeoutMs));

  const transportFor = (server: ResolvedMcpServer, name: string): Transport => {
    if (options.transportFor !== undefined) return options.transportFor(server, name);
    if (server.transport === "http") {
      return new StreamableHTTPClientTransport(server.url, { requestInit: { headers: server.headers } });
    }
    return new ServerProcessTransport({
      command: server.command,
      args: server.args,
      cwd: server.cwd === undefined ? options.cwd : resolve(options.cwd, server.cwd),
      env: serverEnvironment(options.env, server.env),
      ...(options.jobDir === undefined ? {} : { jobDir: options.jobDir }),
    });
  };

  const connect = async (connection: Connection, server: ResolvedMcpServer, generation: number): Promise<void> => {
    const current = (): boolean => !closed && connection.generation === generation;
    const transport = transportFor(server, connection.name);
    const client = new Client(clientInfo, {
      listChanged: {
        tools: {
          onChanged: (error, tools) => {
            if (!current()) return;
            if (error !== null) {
              logger.warn("MCP tool list could not be read again", { server: connection.name, error: String(error) });
              return;
            }
            if (tools === null) return;
            connection.tools = toolsOf(connection, server, tools);
            connection.status = { ...connection.status, tools: connection.tools.length };
            notify();
          },
        },
      },
    });
    connection.client = client;

    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      const tools = await Promise.race([
        (async () => {
          await client.connect(transport);
          return (await client.listTools()).tools;
        })(),
        new Promise<never>((_, reject) => {
          timer = setTimeout(
            () => reject(new Error(`It did not answer within ${String(STARTUP_TIMEOUT_MS / 1000)} s.`)),
            STARTUP_TIMEOUT_MS,
          );
        }),
      ]);
      if (!current()) return;

      connection.tools = toolsOf(connection, server, tools);
      connection.status = { name: connection.name, state: "connected", transport: server.transport, tools: tools.length };
      client.onclose = () => {
        if (!current()) return;
        connection.tools = [];
        connection.status = {
          name: connection.name,
          state: "failed",
          transport: server.transport,
          tools: 0,
          error: reasonOf(new Error("The connection closed."), transport),
        };
        notify();
      };
      notify();
    } catch (error) {
      if (!current()) return;
      connection.tools = [];
      connection.status = {
        name: connection.name,
        state: "failed",
        transport: server.transport,
        tools: 0,
        error: reasonOf(error, transport),
      };
      notify();
      await client.close().catch(() => undefined);
    } finally {
      clearTimeout(timer);
    }
  };

  const start = (connection: Connection): void => {
    connection.generation += 1;
    const generation = connection.generation;
    const check = checkMcpServer(connection.name, connection.config, options.env);

    if (check.kind !== "ok") {
      connection.status =
        check.kind === "disabled"
          ? { name: connection.name, state: "disabled", tools: 0 }
          : { name: connection.name, state: "failed", tools: 0, error: check.reason };
      connection.attempt = Promise.resolve();
      notify();
      return;
    }

    connection.status = { name: connection.name, state: "connecting", transport: check.server.transport, tools: 0 };
    notify();
    connection.attempt = connect(connection, check.server, generation).catch((error: unknown) => {
      logger.warn("MCP connection failed", { server: connection.name, error: String(error) });
    });
  };

  const stop = async (connection: Connection): Promise<void> => {
    connection.generation += 1;
    connection.tools = [];
    const client = connection.client;
    connection.client = undefined;
    await client?.close().catch(() => undefined);
  };

  const update = (next: Readonly<Record<string, McpServerConfig>>): void => {
    for (const [name, connection] of connections) {
      if (next[name] !== undefined) continue;
      connections.delete(name);
      void stop(connection);
    }
    for (const [name, config] of Object.entries(next)) {
      const key = JSON.stringify(config);
      const existing = connections.get(name);
      if (existing?.key === key) continue;
      if (existing !== undefined) void stop(existing);

      const connection: Connection = {
        name,
        config,
        key,
        status: { name, state: "connecting", tools: 0 },
        tools: [],
        client: undefined,
        attempt: Promise.resolve(),
        generation: 0,
      };
      connections.set(name, connection);
      start(connection);
    }
    notify();
  };

  update(servers);

  return {
    toolSource: () => ({
      id: MCP_SOURCE_ID,
      namespace: MCP_SOURCE_ID,
      onDemand: true,
      list: async () =>
        [...connections.values()].flatMap((connection) =>
          connection.status.state === "connected" ? connection.tools : [],
        ),
    }),

    status: () =>
      [...connections.values()]
        .map((connection) => connection.status)
        .sort((a, b) => a.name.localeCompare(b.name)),

    subscribe(listener) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },

    update(next) {
      if (!closed) update(next);
    },

    async reconnect(name) {
      const connection = connections.get(name);
      if (connection === undefined || closed) return;
      await stop(connection);
      start(connection);
      await connection.attempt;
    },

    async settled() {
      await Promise.all([...connections.values()].map((connection) => connection.attempt));
    },

    async close() {
      closed = true;
      await Promise.all([...connections.values()].map(stop));
      listeners.clear();
    },
  };
}

/** What a person should read, preferring what the process itself left behind. */
function reasonOf(error: unknown, transport: Transport): string {
  if (UnauthorizedError[Symbol.hasInstance](error) || (error instanceof SdkHttpError && error.status === 401)) {
    return 'The server asks for a sign-in, which is not supported yet. Give it a token in "headers".';
  }
  if (transport instanceof ServerProcessTransport) {
    const failure = transport.failure();
    if (failure !== undefined) return failure.message;
    const tail = transport.stderrTail();
    const message = error instanceof Error ? error.message : String(error);
    return tail === "" ? message : `${message}\n${tail}`;
  }
  return error instanceof Error ? error.message : String(error);
}
