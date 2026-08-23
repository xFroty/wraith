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

export function toModelTools(tools: ReadonlyMap<string, AgentTool>): Record<string, unknown> {
  const result: Record<string, unknown> = {};
  for (const [name, tool] of tools) result[name] = toModelTool(tool);
  return result;
}
