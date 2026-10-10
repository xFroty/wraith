import type { AgentTool } from "./define";

/**
 * Where tools come from. Built-ins are one source; any other source, such as
 * an MCP server, needs no change above this file.
 *
 * Listing is asynchronous because a remote source has to be asked.
 */
export interface ToolSource {
  /** "builtin", "mcp:filesystem", … — identifies the source in errors and listings. */
  readonly id: string;
  /**
   * When set, tools are exposed as `<namespace>__<name>`, so a remote
   * `write_file` does not inherit the permission rules written for the
   * built-in one. Unset, names stay plain, so an accidental clash is caught
   * as a duplicate, not renamed.
   */
  readonly namespace?: string;
  list(): Promise<AgentTool[]>;
  close?(): Promise<void>;
}

export const BUILTIN_SOURCE_ID = "builtin";

export function exposedName(namespace: string | undefined, toolName: string): string {
  if (namespace === undefined) return toolName;
  return `${namespace.replace(/[^a-zA-Z0-9_]+/g, "__")}__${toolName}`;
}
