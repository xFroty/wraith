import { z } from "zod";

/**
 * One MCP server as a config file or a host names it: the shape Claude Code,
 * Cursor and pi use, so an entry from a server's README pastes as it is.
 *
 * The schema checks types only. Whether the fields make one server — a
 * command or a URL, never both — is checked when the server starts, so a bad
 * entry stops that server with a reason and not the whole program.
 */

export const mcpServerSchema = z.object({
  /** "stdio" or "http"; absent, `command` or `url` decides. */
  type: z.string().optional(),
  command: z.string().min(1).optional(),
  args: z.array(z.string()).optional(),
  env: z.record(z.string(), z.string()).optional(),
  cwd: z.string().min(1).optional(),
  url: z.string().min(1).optional(),
  headers: z.record(z.string(), z.string()).optional(),
  /** For a server that signs in: a client registered by hand, or a fixed callback port. */
  oauth: z
    .object({
      clientId: z.string().min(1).optional(),
      clientSecret: z.string().min(1).optional(),
      callbackPort: z.number().int().min(1).max(65_535).optional(),
    })
    .optional(),
  enabled: z.boolean().optional(),
  /** One tool call's limit. */
  timeoutMs: z.number().int().positive().optional(),
});

export type McpServerConfig = z.infer<typeof mcpServerSchema>;

export const MCP_SERVER_NAME = /^[A-Za-z0-9_-]+$/;

export const DEFAULT_MCP_CALL_TIMEOUT_MS = 10 * 60 * 1000;

export type ResolvedMcpServer =
  | {
      transport: "stdio";
      command: string;
      args: string[];
      /** Only what the entry sets; the transport adds what a server inherits. */
      env: Record<string, string>;
      /** Absolute, or relative to the host's `cwd`. */
      cwd: string | undefined;
      timeoutMs: number;
    }
  | {
      transport: "http";
      url: URL;
      headers: Record<string, string>;
      oauth: McpOAuthSettings;
      timeoutMs: number;
    };

export interface McpOAuthSettings {
  clientId?: string;
  clientSecret?: string;
  callbackPort?: number;
}

export type McpServerCheck =
  | { kind: "disabled" }
  | { kind: "invalid"; reason: string }
  | { kind: "ok"; server: ResolvedMcpServer };

const STDIO_ONLY = ["args", "env", "cwd"] as const;
const HTTP_ONLY = ["headers", "oauth"] as const;

/** Whether an entry makes a server, with `${VAR}` filled in from `env`. */
export function checkMcpServer(
  name: string,
  entry: McpServerConfig,
  env: Readonly<Record<string, string | undefined>>,
): McpServerCheck {
  if (entry.enabled === false) return { kind: "disabled" };
  if (!MCP_SERVER_NAME.test(name)) {
    return { kind: "invalid", reason: `"${name}" is not a server name: use letters, digits, "_" and "-".` };
  }

  const type = entry.type ?? (entry.url !== undefined ? "http" : "stdio");
  if (type === "sse") {
    return {
      kind: "invalid",
      reason: 'The SSE transport is not supported. Most servers also serve streamable HTTP, often at "/mcp".',
    };
  }
  if (type !== "stdio" && type !== "http") {
    return { kind: "invalid", reason: `Unknown transport "${type}": use "stdio" or "http".` };
  }
  if (entry.command !== undefined && entry.url !== undefined) {
    return { kind: "invalid", reason: 'Give either "command" or "url", not both.' };
  }

  const misplaced = (type === "stdio" ? HTTP_ONLY : STDIO_ONLY).filter((key) => entry[key] !== undefined);
  if (misplaced.length > 0) {
    const where = type === "stdio" ? "a command" : "a URL";
    return { kind: "invalid", reason: `"${misplaced.join('", "')}" means nothing for ${where}.` };
  }

  try {
    const fill = (value: string): string => expandVariables(value, env);
    const timeoutMs = entry.timeoutMs ?? DEFAULT_MCP_CALL_TIMEOUT_MS;

    if (type === "stdio") {
      if (entry.command === undefined) return { kind: "invalid", reason: 'A server needs "command" or "url".' };
      return {
        kind: "ok",
        server: {
          transport: "stdio",
          command: fill(entry.command),
          args: (entry.args ?? []).map(fill),
          env: Object.fromEntries(Object.entries(entry.env ?? {}).map(([key, value]) => [key, fill(value)])),
          cwd: entry.cwd === undefined ? undefined : fill(entry.cwd),
          timeoutMs,
        },
      };
    }

    if (entry.url === undefined) return { kind: "invalid", reason: 'An HTTP server needs "url".' };
    const url = fill(entry.url);
    if (!URL.canParse(url)) return { kind: "invalid", reason: `"${url}" is not a URL.` };
    const parsed = new URL(url);
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
      return { kind: "invalid", reason: `"${url}" is not an http or https URL.` };
    }
    const oauth = entry.oauth ?? {};
    if (oauth.clientSecret !== undefined && oauth.clientId === undefined) {
      return { kind: "invalid", reason: '"oauth.clientSecret" needs the "oauth.clientId" it belongs to.' };
    }
    return {
      kind: "ok",
      server: {
        transport: "http",
        url: parsed,
        headers: Object.fromEntries(Object.entries(entry.headers ?? {}).map(([key, value]) => [key, fill(value)])),
        oauth: {
          ...(oauth.clientId === undefined ? {} : { clientId: fill(oauth.clientId) }),
          ...(oauth.clientSecret === undefined ? {} : { clientSecret: fill(oauth.clientSecret) }),
          ...(oauth.callbackPort === undefined ? {} : { callbackPort: oauth.callbackPort }),
        },
        timeoutMs,
      },
    };
  } catch (error) {
    return { kind: "invalid", reason: error instanceof Error ? error.message : String(error) };
  }
}

/**
 * `${NAME}` and `${NAME:-fallback}`. A name that is not set and has no fallback
 * is an error: a header carrying the literal `${TOKEN}` fails later, and less
 * clearly.
 */
export function expandVariables(
  value: string,
  env: Readonly<Record<string, string | undefined>>,
): string {
  return value.replace(/\$\{([A-Za-z_][A-Za-z0-9_]*)(?::-([^}]*))?\}/g, (_, name: string, fallback?: string) => {
    const found = env[name];
    if (found !== undefined && found !== "") return found;
    if (fallback !== undefined) return fallback;
    throw new Error(`The environment variable ${name} is not set.`);
  });
}
