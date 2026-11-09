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
import { AgentError, isAgentError } from "../../errors";
import { noopLogger, type Logger } from "../../logger";
import { SIGN_IN_TIMEOUT_MS, type SignIn } from "../../sign-in/attempt";
import { CORE_VERSION } from "../../version";
import type { AgentTool } from "../define";
import type { ToolSource } from "../source";
import type { McpAuthStore } from "./auth-store";
import { serverEnvironment } from "./command";
import { checkMcpServer, type McpOAuthSettings, type McpServerConfig, type ResolvedMcpServer } from "./config";
import { connectionAuth, startMcpSignIn } from "./sign-in";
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

/** `needs-sign-in`: the server wants a sign-in, and none is stored or the stored one cannot be refreshed. */
export type McpServerState = "connecting" | "connected" | "needs-sign-in" | "failed" | "disabled";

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
  /**
   * Where sign-ins to servers at a URL are kept. Without it a server that asks
   * for one fails, saying so, and `signIn` refuses.
   */
  auth?: McpAuthStore;
  /** Replaces the transports, for tests. */
  transportFor?: (server: ResolvedMcpServer, name: string) => Transport;
}

export interface McpSignInOptions {
  /**
   * The host's own address for the browser to come back to, whose route passes
   * what it receives to `complete`. Without it, a port on 127.0.0.1.
   */
  redirectUrl?: string;
  timeoutMs?: number;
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
  /**
   * Starts a browser sign-in to a server at a URL. Opening `url` is the host's;
   * `done` settles once the tokens are stored and the server connected again,
   * with how that went. Servers never start one by themselves.
   */
  signIn(name: string, options?: McpSignInOptions): Promise<SignIn<McpServerStatus>>;
  /** Forgets the stored sign-in and connects again, which then asks for a new one. */
  signOut(name: string): Promise<void>;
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

  const notConnected = (connection: Connection): AgentError => {
    const why =
      connection.status.state === "needs-sign-in"
        ? ": it needs a sign-in."
        : connection.status.error === undefined
          ? "."
          : `: ${connection.status.error}`;
    return new AgentError("mcp/unavailable", `The MCP server "${connection.name}" is not connected${why}`, {
      details: { server: connection.name },
    });
  };

  const callFor =
    (connection: Connection): McpCall =>
    async (toolName, args, { signal, timeoutMs }) => {
      const client = connection.client;
      if (connection.status.state !== "connected" || client === undefined) throw notConnected(connection);
      try {
        return await client.callTool({ name: toolName, arguments: args }, { signal, timeout: timeoutMs });
      } catch (error) {
        // The sign-in ran out mid-session: the server's tools go until somebody signs in again.
        if (signInNeeded(error)) {
          connection.tools = [];
          connection.status = { ...connection.status, state: "needs-sign-in", tools: 0 };
          notify();
          throw notConnected(connection);
        }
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
      // A token the entry sends itself is the host's to manage; a sign-in would replace it.
      const authProvider =
        options.auth === undefined || hasAuthorization(server.headers)
          ? undefined
          : connectionAuth({ name, url: server.url.href, oauth: server.oauth }, options.auth);
      return new StreamableHTTPClientTransport(server.url, {
        requestInit: { headers: server.headers },
        ...(authProvider === undefined ? {} : { authProvider }),
      });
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
          error: reasonOf(new Error("The connection closed."), transport, server, options.auth !== undefined),
        };
        notify();
      };
      notify();
    } catch (error) {
      if (!current()) return;
      connection.tools = [];
      connection.status = signInNeeded(error)
        ? { name: connection.name, state: "needs-sign-in", transport: server.transport, tools: 0 }
        : {
            name: connection.name,
            state: "failed",
            transport: server.transport,
            tools: 0,
            error: reasonOf(error, transport, server, options.auth !== undefined),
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

  const reconnect = async (name: string): Promise<void> => {
    const connection = connections.get(name);
    if (connection === undefined || closed) return;
    await stop(connection);
    start(connection);
    await connection.attempt;
  };

  /** The server a sign-in is for, or why there can be none. */
  const signInTarget = (name: string): { url: string; oauth: McpOAuthSettings; store: McpAuthStore } => {
    const refuse = (message: string): AgentError =>
      new AgentError("mcp/sign-in-failed", message, { details: { server: name } });
    const connection = connections.get(name);
    if (connection === undefined || closed) throw refuse(`No MCP server "${name}".`);
    const check = checkMcpServer(name, connection.config, options.env);
    if (check.kind === "disabled") throw refuse(`The MCP server "${name}" is turned off.`);
    if (check.kind === "invalid") throw refuse(check.reason);
    if (check.server.transport !== "http") throw refuse(`"${name}" runs as a command; only a server at a URL signs in.`);
    if (hasAuthorization(check.server.headers)) {
      throw refuse(`"${name}" sends its own Authorization header; remove it from "headers" to sign in instead.`);
    }
    if (options.auth === undefined) throw refuse('There is nowhere to keep a sign-in: give createMcpServers an "auth" store.');
    return { url: check.server.url.href, oauth: check.server.oauth, store: options.auth };
  };

  const signingIn = new Set<SignIn<McpServerStatus>>();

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

    reconnect,

    async signIn(name, signInOptions = {}) {
      const target = signInTarget(name);
      const signIn = await startMcpSignIn<McpServerStatus>({
        server: { name, url: target.url, oauth: target.oauth },
        store: target.store,
        appName: clientInfo.name,
        timeoutMs: signInOptions.timeoutMs ?? SIGN_IN_TIMEOUT_MS,
        ...(signInOptions.redirectUrl === undefined ? {} : { redirectUrl: signInOptions.redirectUrl }),
        signedIn: async () => {
          await reconnect(name);
          const status = connections.get(name)?.status;
          // Removed from the config while the browser was open: the tokens are kept for when it returns.
          if (status === undefined) throw new AgentError("mcp/unavailable", `No MCP server "${name}" any more.`);
          return { ...status };
        },
      });
      signingIn.add(signIn);
      signIn.done.then(
        () => signingIn.delete(signIn),
        () => signingIn.delete(signIn),
      );
      return signIn;
    },

    async signOut(name) {
      const target = signInTarget(name);
      await target.store.delete(name, target.url);
      await reconnect(name);
    },

    async settled() {
      await Promise.all([...connections.values()].map((connection) => connection.attempt));
    },

    async close() {
      closed = true;
      // Each holds a port open.
      for (const signIn of signingIn) signIn.cancel();
      await Promise.all([...connections.values()].map(stop));
      listeners.clear();
    },
  };
}

function hasAuthorization(headers: Readonly<Record<string, string>>): boolean {
  return Object.keys(headers).some((header) => header.toLowerCase() === "authorization");
}

/** Our own refusal can reach here wrapped by the transport or the client. */
function signInNeeded(error: unknown): boolean {
  let current: unknown = error;
  for (let depth = 0; depth < 5 && current !== undefined && current !== null; depth += 1) {
    if (isAgentError(current) && current.code === "mcp/needs-sign-in") return true;
    current = (current as { cause?: unknown }).cause;
  }
  return false;
}

/** What a person should read, preferring what the process itself left behind. */
function reasonOf(error: unknown, transport: Transport, server: ResolvedMcpServer, canSignIn: boolean): string {
  if (UnauthorizedError[Symbol.hasInstance](error) || (error instanceof SdkHttpError && error.status === 401)) {
    if (server.transport === "http" && hasAuthorization(server.headers)) {
      return 'The server refused the Authorization header from "headers".';
    }
    if (!canSignIn) {
      return 'The server asks for a sign-in, and there is nowhere to keep one: give createMcpServers an "auth" store, or a token in "headers".';
    }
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
