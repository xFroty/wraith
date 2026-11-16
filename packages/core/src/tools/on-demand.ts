import { z } from "zod";
import { AgentError } from "../errors";
import { defineTool, type AgentTool } from "./define";
import { describeCall, type ToolDescription } from "./describe";

/**
 * The two tools that stand in for every tool kept off the model's list.
 *
 * The list opens every request, so a tool added to it costs the whole prompt
 * cache. A found tool's description arrives as a `search_tools` result instead,
 * at the end of the conversation, and the call goes through `call_tool`, which
 * the registry unwraps before anyone is asked.
 */

/**
 * Not `tool_search`: `@ai-sdk/openai` turns any call of that name into OpenAI's
 * native tool search item, and the Responses API refuses the request.
 */
export const SEARCH_TOOLS_NAME = "search_tools";
export const CALL_TOOL_NAME = "call_tool";

/** What the two tools see of the registry's catalog. */
export interface OnDemandCatalog {
  entries(): readonly ToolDescription[];
  get(name: string): AgentTool | undefined;
  /** Asks the sources again, so a tool that appeared since the last step is found. */
  refresh(): Promise<void>;
}

const DEFAULT_RESULTS = 5;
const MAX_RESULTS = 20;

/** A server can send a manual as a description; the model asked for a tool, not that. */
const MAX_DESCRIPTION_CHARS = 8_000;

export const callToolInput = z.object({
  name: z.string().min(1).describe(`The tool's exact name, as ${SEARCH_TOOLS_NAME} gave it.`),
  // Not `z.record`: its `propertyNames` is dropped by OpenAI's SDK with a warning on every request.
  arguments: z
    .object({})
    .catchall(z.unknown())
    .optional()
    .describe("The tool's arguments, as its parameters describe them."),
});

export type CallToolInput = z.infer<typeof callToolInput>;

export interface FoundTool {
  name: string;
  description: string;
  parameters: Record<string, unknown>;
}

export interface SearchResult {
  tools: FoundTool[];
  /** Names asked for with `select:` that are not there. */
  missing?: string[];
  notice?: string;
}

export function searchToolsTool(catalog: OnDemandCatalog): AgentTool {
  return defineTool({
    name: SEARCH_TOOLS_NAME,
    description:
      "Get the description and parameters of tools that are not in your tool list, then call one " +
      `with ${CALL_TOOL_NAME}. Pass "select:name1,name2" with exact names from <on_demand_tools>, or a few ` +
      "words to search their names and descriptions.",
    danger: "safe",
    inputSchema: z.object({
      query: z.string().min(1).describe('"select:" and exact names, or words to search for.'),
      limit: z
        .number()
        .int()
        .min(1)
        .max(MAX_RESULTS)
        .optional()
        .describe(`How many tools a word search returns. Default ${String(DEFAULT_RESULTS)}.`),
    }),
    describe: (input) => input.query,
    execute: async (input): Promise<SearchResult> => {
      await catalog.refresh();
      return searchCatalog(catalog.entries(), input.query, input.limit ?? DEFAULT_RESULTS);
    },
    describeResult: (output) =>
      output.tools.length === 0 ? "nothing found" : output.tools.map((tool) => tool.name).join(", "),
  });
}

export function callToolTool(catalog: OnDemandCatalog): AgentTool {
  return defineTool({
    name: CALL_TOOL_NAME,
    description:
      `Call a tool you got from ${SEARCH_TOOLS_NAME}, by its exact name, with its arguments as an object.`,
    danger: "safe",
    inputSchema: callToolInput,
    // The call reads as the tool it reaches, so the line and the card name it.
    describe: (input) => {
      const inner = catalog.get(input.name);
      const args = inner === undefined ? undefined : describeCall(inner, input.arguments ?? {});
      return args === undefined ? input.name : `${input.name} ${args}`;
    },
    execute: async () => {
      throw new AgentError("tool/failed", "call_tool runs only through a tool registry.", {
        details: { toolName: CALL_TOOL_NAME },
      });
    },
  });
}

/**
 * Exact names after `select:`, in the order asked; otherwise each word scores
 * three for a name that holds it and one for a description.
 */
export function searchCatalog(
  entries: readonly ToolDescription[],
  query: string,
  limit: number,
): SearchResult {
  const trimmed = query.trim();

  if (/^select:/i.test(trimmed)) {
    const wanted = trimmed
      .slice("select:".length)
      .split(",")
      .map((name) => name.trim())
      .filter((name) => name !== "")
      .slice(0, MAX_RESULTS);
    const byName = new Map(entries.map((entry) => [entry.name, entry]));
    const found = wanted.flatMap((name) => {
      const entry = byName.get(name);
      return entry === undefined ? [] : [asFound(entry)];
    });
    const missing = wanted.filter((name) => !byName.has(name));
    return {
      tools: found,
      ...(missing.length === 0 ? {} : { missing, notice: NOT_THERE }),
    };
  }

  const words = trimmed.toLowerCase().split(/[^a-z0-9]+/).filter((word) => word !== "");
  const scored = entries
    .map((entry) => {
      const name = entry.name.toLowerCase();
      const description = entry.tool.description.toLowerCase();
      let score = 0;
      for (const word of words) {
        if (name.includes(word)) score += 3;
        if (description.includes(word)) score += 1;
      }
      return { entry, score };
    })
    .filter((candidate) => candidate.score > 0)
    .sort((a, b) => b.score - a.score || a.entry.name.localeCompare(b.entry.name))
    .slice(0, limit);

  return scored.length === 0
    ? { tools: [], notice: NOT_THERE }
    : { tools: scored.map((candidate) => asFound(candidate.entry)) };
}

const NOT_THERE = "Use the exact names listed in <on_demand_tools>.";

function asFound(entry: ToolDescription): FoundTool {
  const description = entry.tool.description;
  return {
    name: entry.name,
    description:
      description.length > MAX_DESCRIPTION_CHARS
        ? `${description.slice(0, MAX_DESCRIPTION_CHARS)}…`
        : description,
    parameters: parametersOf(entry.tool),
  };
}

/** The tool's own JSON Schema when it came with one, else the one its Zod schema makes. */
export function parametersOf(tool: AgentTool): Record<string, unknown> {
  if (tool.parameters !== undefined) return tool.parameters;
  try {
    return z.toJSONSchema(tool.inputSchema) as Record<string, unknown>;
  } catch {
    // A schema with a transform has no JSON form; the call still validates.
    return { type: "object" };
  }
}
