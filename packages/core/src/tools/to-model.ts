import type { AgentTool } from "./define";

/**
 * What the model is allowed to see: a name, a description and a schema.
 *
 * Deliberately **no `execute`**. The SDK then validates the arguments and hands
 * the call back instead of running anything, which is the whole mechanism the
 * loop is built on (§2.1) — approvals are just "we did not call it yet".
 *
 * The object is built by hand rather than with the SDK's `tool()` helper, which
 * is an identity function at runtime. That keeps `ai` out of this directory and
 * the layer guard honest (§4).
 */

export interface ModelToolDefinition {
  description: string;
  inputSchema: unknown;
}

export function toModelTool(tool: AgentTool): ModelToolDefinition {
  return { description: tool.description, inputSchema: tool.inputSchema };
}

/**
 * Sorted by name, and that is not cosmetic. Tool declarations open every
 * request, so their order is part of the cached prefix: iterate a map instead
 * and a resumed session sends a different prefix than the live one did,
 * throwing away the cache without a single error message (§5.12).
 */
export function toModelTools(tools: ReadonlyMap<string, AgentTool>): Record<string, unknown> {
  const result: Record<string, unknown> = {};
  for (const name of [...tools.keys()].sort()) {
    const tool = tools.get(name);
    if (tool !== undefined) result[name] = toModelTool(tool);
  }
  return result;
}
