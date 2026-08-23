import type { AgentTool } from "./define";

/**
 * Where tools come from. Built-ins are one source; an MCP server will be
 * another (M8) without anything above this file changing.
 *
 * Listing is asynchronous because a remote source has to be asked, which is why
 * building a registry is asynchronous too.
 */
export interface ToolSource {
  /** "builtin", "mcp:filesystem", … — identifies the source in errors and listings. */
  readonly id: string;
  /**
   * When set, tools are exposed as `<namespace>__<name>`.
   *
   * A remote source sets it so a server cannot ship a `write_file` that
   * quietly inherits the permission rules written for ours. A host adding its
   * own first-party tools leaves it unset and keeps the plain names — an
   * accidental clash is caught as a duplicate rather than silently renamed.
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
