import {
  AgentError,
  APP_NAME,
  MCP_SERVER_NAME,
  checkMcpServer,
  createMcpServers,
  maskSecret,
  readConfigLayer,
  type AppPaths,
  type ConfigLayer,
  type McpServerConfig,
  type McpServerStatus,
} from "@wraith-ai/core";
import { loadHostConfig, setHostConfigValue } from "../host-config";
import { mcpEnv, type Scope } from "../trust";

/**
 * `mcp add|list|get|remove`: the servers in the config files, without opening
 * a session. The three scopes are the three files that already exist; `user`
 * is the default, as for a model picked with `/model`.
 */

const SCOPES: Record<string, ConfigLayer> = { user: "user", project: "project", local: "projectLocal" };

export interface McpAddOptions extends Scope {
  name: string | undefined;
  /** Everything after the name: the command and its arguments. */
  command: readonly string[];
  url?: string;
  /** `KEY=VALUE`, from `-e`. */
  env: readonly string[];
  /** `Name: value`, from `-H`. */
  headers: readonly string[];
  scope?: string;
}

export interface McpResult {
  output: string;
  failed: boolean;
}

/** Every variable answers, so a check of the entry's shape does not fail on one set only later. */
const ANY_VARIABLE = new Proxy({}, { get: () => "set" }) as Record<string, string>;

function refuse(message: string): AgentError {
  return new AgentError("config/invalid", message);
}

export async function mcpAdd(options: McpAddOptions): Promise<string> {
  const { name } = options;
  if (name === undefined) {
    throw refuse(`Usage: ${APP_NAME} mcp add <name> -- <command> [args...]   or   ${APP_NAME} mcp add <name> --url <url>`);
  }
  if (!MCP_SERVER_NAME.test(name)) throw refuse(`"${name}" is not a server name: use letters, digits, "_" and "-".`);
  const layer = layerOf(options.scope ?? "user");

  if (options.url !== undefined && options.command.length > 0) throw refuse("Give either --url or a command after --, not both.");
  if (options.url === undefined && options.command.length === 0) throw refuse("Give a URL with --url, or the command after --.");
  if (options.url !== undefined && options.env.length > 0) throw refuse("-e sets a variable for a server that is a command; a URL has none.");
  if (options.url === undefined && options.headers.length > 0) throw refuse("-H is a header for a URL; a command has none.");

  const [command, ...args] = options.command;
  const env = pairs(options.env, "=", "-e expects KEY=VALUE");
  const headers = pairs(options.headers, ":", '-H expects "Name: value"');
  const entry: McpServerConfig =
    options.url !== undefined
      ? { url: options.url, ...(Object.keys(headers).length === 0 ? {} : { headers }) }
      : {
          command: command as string,
          ...(args.length === 0 ? {} : { args }),
          ...(Object.keys(env).length === 0 ? {} : { env }),
        };

  const check = checkMcpServer(name, entry, ANY_VARIABLE);
  if (check.kind === "invalid") throw refuse(check.reason);

  const { paths } = loadHostConfig({ cwd: options.cwd, project: options.project });
  const existing = await definedIn(paths, name);
  const clash = existing.find((place) => place.layer === layer);
  if (clash !== undefined) {
    throw refuse(
      `"${name}" is already in ${clash.file}. Remove it first: ${APP_NAME} mcp remove ${name} --scope ${scopeName(layer)}`,
    );
  }

  const file = await setHostConfigValue(paths, { layer, path: `mcpServers.${name}`, value: entry });
  const lines = [`Added MCP server "${name}" to ${file}.`];
  if (layer === "project") lines.push("That file is shared: everybody who trusts this project starts this server.");
  if (Object.values(headers).some((value) => !value.includes("${"))) {
    lines.push('A token written into a header stays in that file; "${NAME}" reads it from the environment instead.');
  }
  lines.push(`Check it with "${APP_NAME} mcp list".`);
  return lines.join("\n");
}

export async function mcpList(scope: Scope): Promise<McpResult> {
  const loaded = loadHostConfig(scope);
  const servers = loaded.config.mcpServers;
  if (Object.keys(servers).length === 0) {
    return { output: `No MCP servers. Add one with "${APP_NAME} mcp add <name> -- <command>".`, failed: false };
  }

  const mcp = createMcpServers(servers, { cwd: scope.cwd, env: mcpEnv(loaded), jobDir: loaded.paths.cacheDir });
  try {
    await mcp.settled();
    const status = mcp.status();
    return {
      output: status.map(describeStatus).join("\n"),
      failed: status.some((server) => server.state === "failed"),
    };
  } finally {
    await mcp.close();
  }
}

export async function mcpGet(name: string | undefined, scope: Scope): Promise<string> {
  if (name === undefined) throw refuse(`Usage: ${APP_NAME} mcp get <name>`);
  const loaded = loadHostConfig(scope);
  const entry = loaded.config.mcpServers[name];
  if (entry === undefined) throw refuse(`No MCP server "${name}". "${APP_NAME} mcp list" shows them.`);

  const places = await definedIn(loaded.paths, name);
  const lines = [`${name}`, `  defined in: ${places.map((place) => place.file).join(", ")}`];
  if (entry.url !== undefined) {
    lines.push(`  url: ${entry.url}`);
    for (const [header, value] of Object.entries(entry.headers ?? {})) lines.push(`  header ${header}: ${shown(value)}`);
  } else {
    lines.push(`  command: ${[entry.command ?? "", ...(entry.args ?? [])].join(" ")}`);
    if (entry.cwd !== undefined) lines.push(`  cwd: ${entry.cwd}`);
    for (const [key, value] of Object.entries(entry.env ?? {})) lines.push(`  env ${key}=${shown(value)}`);
  }
  if (entry.timeoutMs !== undefined) lines.push(`  timeout: ${String(entry.timeoutMs)} ms per call`);

  const check = checkMcpServer(name, entry, mcpEnv(loaded));
  lines.push(
    check.kind === "ok" ? "  ok" : check.kind === "disabled" ? "  turned off" : `  will not start: ${check.reason}`,
  );
  return lines.join("\n");
}

export async function mcpRemove(name: string | undefined, options: Scope & { scope?: string }): Promise<string> {
  if (name === undefined) throw refuse(`Usage: ${APP_NAME} mcp remove <name> [--scope user|project|local]`);
  const { paths } = loadHostConfig({ cwd: options.cwd, project: options.project });
  const places = await definedIn(paths, name);
  const wanted = options.scope === undefined ? undefined : layerOf(options.scope);
  const matching = wanted === undefined ? places : places.filter((place) => place.layer === wanted);

  if (matching.length === 0) throw refuse(`No MCP server "${name}"${wanted === undefined ? "" : ` in the ${options.scope ?? ""} scope`}.`);
  if (matching.length > 1) {
    throw refuse(
      `"${name}" is in ${matching.map((place) => `${place.file} (--scope ${scopeName(place.layer)})`).join(" and ")}. Say which.`,
    );
  }
  const [place] = matching as [Place];
  const file = await setHostConfigValue(paths, { layer: place.layer, path: `mcpServers.${name}`, value: undefined });
  return `Removed MCP server "${name}" from ${file}.`;
}

interface Place {
  layer: ConfigLayer;
  file: string;
}

/** The files that name the server, lowest layer first. */
async function definedIn(paths: AppPaths, name: string): Promise<Place[]> {
  const files: [ConfigLayer, string | undefined][] = [
    ["user", paths.userConfig],
    ["project", paths.projectConfig],
    ["projectLocal", paths.projectLocalConfig],
  ];
  const places: Place[] = [];
  for (const [layer, file] of files) {
    if (file === undefined) continue;
    const servers = (await readConfigLayer(file)).mcpServers;
    if (typeof servers === "object" && servers !== null && Object.hasOwn(servers, name)) places.push({ layer, file });
  }
  return places;
}

function layerOf(scope: string): ConfigLayer {
  const layer = SCOPES[scope];
  if (layer === undefined) throw refuse(`--scope is "user", "project" or "local", not "${scope}".`);
  return layer;
}

function scopeName(layer: ConfigLayer): string {
  return Object.entries(SCOPES).find(([, value]) => value === layer)?.[0] ?? layer;
}

function pairs(items: readonly string[], separator: string, usage: string): Record<string, string> {
  const result: Record<string, string> = {};
  for (const item of items) {
    const at = item.indexOf(separator);
    const key = at <= 0 ? "" : item.slice(0, at).trim();
    if (key === "") throw refuse(`${usage}, got "${item}".`);
    result[key] = item.slice(at + 1).trim();
  }
  return result;
}

/** A value read from the environment is shown as written; a literal one may be a secret. */
function shown(value: string): string {
  return value.includes("${") ? value : maskSecret(value);
}

function describeStatus(server: McpServerStatus): string {
  const via = server.transport === undefined ? "" : ` (${server.transport})`;
  const head =
    server.state === "connected"
      ? `✓ ${server.name}${via}: ${String(server.tools)} tools`
      : server.state === "disabled"
        ? `- ${server.name}: turned off`
        : `✗ ${server.name}${via}: ${server.error ?? server.state}`;
  return head.split("\n").join("\n    ");
}
