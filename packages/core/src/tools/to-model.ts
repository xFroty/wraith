import type { AgentTool } from "./define";

/**
 * What the model is allowed to see: a name, a description and a schema.
 *
 * No `execute`: the SDK validates the arguments and returns the call instead
 * of running it, so the loop can ask for approval before it runs.
 *
 * Built by hand, not with the SDK's `tool()` helper (an identity function at
 * runtime), so `ai` stays out of this directory, which the layer guard checks.
 */

export interface ModelToolDefinition {
  description: string;
  inputSchema: unknown;
}

export function toModelTool(tool: AgentTool): ModelToolDefinition {
  return { description: tool.description, inputSchema: tool.inputSchema };
}

/**
 * Sorted by name. Tool declarations open every request, so their order is part
 * of the cached prefix: a different order discards the cache without an error.
 */
export function toModelTools(tools: ReadonlyMap<string, AgentTool>): Record<string, unknown> {
  const result: Record<string, unknown> = {};
  for (const name of [...tools.keys()].sort()) {
    const tool = tools.get(name);
    if (tool !== undefined) result[name] = toModelTool(tool);
  }
  return result;
}
