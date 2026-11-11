import type { CallToolResult, Tool } from "@modelcontextprotocol/client";
import { z } from "zod";
import { imageInfo } from "../../agent/attachments";
import { AgentError } from "../../errors";
import { formatBytes } from "../../units";
import type { AgentTool, ToolContext } from "../define";
import { openSpill } from "../spill";

/**
 * A server's tool as one of ours, and what it answers as text for the model.
 *
 * Every MCP tool is `exec`: the server says what it does, and nothing checks
 * that. `readOnlyHint` decides only whether calls may overlap, never whether
 * anybody is asked.
 */

/** Calls the tool on its server, or throws when the server is not connected. */
export type McpCall = (
  name: string,
  args: Record<string, unknown>,
  options: { signal: AbortSignal; timeoutMs: number },
) => Promise<CallToolResult>;

/** Past this, text goes to a file and the model gets its start; the same limit as `web_fetch`. */
const RETURN_LIMIT_BYTES = 50 * 1024;

const ANY_ARGUMENTS = z.record(z.string(), z.unknown());

export function mcpTool(server: string, tool: Tool, call: McpCall, timeoutMs: number): AgentTool {
  const name = `${server}__${tool.name}`;
  const description = tool.description ?? tool.title ?? "";
  const parameters = tool.inputSchema as Record<string, unknown>;
  const parseInput = (input: unknown): Record<string, unknown> => {
    const parsed = ANY_ARGUMENTS.safeParse(input ?? {});
    if (!parsed.success) {
      throw new AgentError("tool/invalid-input", `Invalid input for ${name}: the arguments must be an object.`, {
        details: { toolName: name },
      });
    }
    return parsed.data;
  };

  return {
    name,
    description,
    danger: "exec",
    parallel: tool.annotations?.readOnlyHint === true,
    // The server checks its arguments against its own schema; ours would only disagree with it.
    inputSchema: ANY_ARGUMENTS,
    parameters,
    parseInput,
    resources: () => ({}),
    describe: (input) => summarizeArguments(parseInput(input)),
    describeResult: () => undefined,
    preview: async () => undefined,
    execute: async (input, context) => {
      const result = await call(tool.name, parseInput(input), { signal: context.signal, timeoutMs });
      return resultText(result, context, name);
    },
  };
}

/** The values a person would recognise, in one short line. */
export function summarizeArguments(args: Record<string, unknown>): string {
  const words = Object.values(args)
    .filter((value): value is string | number | boolean => ["string", "number", "boolean"].includes(typeof value))
    .map((value) => String(value).replace(/\s+/g, " "));
  const line = words.join(", ");
  return line.length > 80 ? `${line.slice(0, 79)}…` : line;
}

/**
 * The result as the model reads it. An error result is thrown, so the model
 * sees it as a failed call rather than a successful one that says so.
 */
export function resultText(
  result: CallToolResult,
  context: Pick<ToolContext, "resultsDir" | "attach">,
  toolName: string,
): string {
  const parts: string[] = [];
  for (const block of result.content ?? []) {
    switch (block.type) {
      case "text":
        parts.push(block.text);
        break;
      case "image":
        parts.push(saved(block.data, block.mimeType, context, toolName));
        attachIfImage(block.data, block.mimeType, context);
        break;
      case "audio":
        parts.push(saved(block.data, block.mimeType, context, toolName));
        break;
      case "resource":
        if ("text" in block.resource && typeof block.resource.text === "string") {
          parts.push(`[resource ${block.resource.uri}]\n${block.resource.text}`);
        } else if ("blob" in block.resource && typeof block.resource.blob === "string") {
          parts.push(saved(block.resource.blob, block.resource.mimeType ?? "application/octet-stream", context, toolName));
        }
        break;
      case "resource_link":
        parts.push(`[resource ${block.uri}${block.name === undefined ? "" : ` (${block.name})`}]`);
        break;
      default:
        break;
    }
  }

  // Servers SHOULD send the same data as text; some send only the structure.
  if (parts.length === 0 && result.structuredContent !== undefined) {
    parts.push(JSON.stringify(result.structuredContent, null, 2));
  }

  const text = parts.join("\n");
  if (result.isError === true) {
    throw new AgentError("mcp/tool-error", text === "" ? `${toolName} reported an error.` : text, {
      details: { toolName },
    });
  }
  return limited(text, context, toolName);
}

function limited(text: string, context: Pick<ToolContext, "resultsDir">, toolName: string): string {
  const bytes = Buffer.byteLength(text, "utf8");
  if (bytes <= RETURN_LIMIT_BYTES) return text;

  const spill = openSpill(context, toolName);
  spill?.write(text);
  const file = spill?.close();
  const cut = Buffer.from(text, "utf8").subarray(0, RETURN_LIMIT_BYTES).toString("utf8");
  const head = cut.slice(0, Math.max(cut.lastIndexOf("\n"), 0)) || cut;
  const where =
    file === undefined
      ? "The rest was not kept."
      : `All of it is in ${file.path}; read on with read_file or grep.`;
  return `${head}\n\n[Cut at ${formatBytes(Buffer.byteLength(head, "utf8"))} of ${formatBytes(bytes)}. ${where}]`;
}

const EXTENSIONS: Record<string, string> = {
  "image/png": "png",
  "image/jpeg": "jpg",
  "image/gif": "gif",
  "image/webp": "webp",
  "image/svg+xml": "svg",
  "audio/wav": "wav",
  "audio/mpeg": "mp3",
  "application/pdf": "pdf",
};

/**
 * The model sees it too, when it is an image the vendors take. One they would
 * refuse stays a file: the line above already says where it is.
 */
function attachIfImage(data: string, mimeType: string, context: Pick<ToolContext, "attach">): void {
  const image = { data, mediaType: mimeType.split(";")[0]?.trim() ?? mimeType };
  try {
    imageInfo(image);
  } catch {
    return;
  }
  context.attach(image);
}

/** Binary data goes to a file; the model gets where, and what it is. */
function saved(base64: string, mimeType: string, context: Pick<ToolContext, "resultsDir">, toolName: string): string {
  const data = Buffer.from(base64, "base64");
  const spill = openSpill(context, toolName, { extension: EXTENSIONS[mimeType.split(";")[0]?.trim() ?? ""] ?? "bin" });
  spill?.write(data);
  const file = spill?.close();
  return file === undefined
    ? `[${mimeType}, ${formatBytes(data.length)}, not kept]`
    : `[${mimeType}, ${formatBytes(data.length)}, saved to ${file.path}]`;
}
