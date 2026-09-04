import { Buffer } from "node:buffer";
import { mkdir, stat, writeFile } from "node:fs/promises";
import { dirname } from "node:path";
import { z } from "zod";
import { AgentError } from "../../errors";
import { defineTool } from "../define";
import { resolveInWorkspace, workspaceRelative } from "../../paths";

export const writeFileTool = defineTool({
  name: "write_file",
  description:
    "Write a UTF-8 text file, replacing it if it exists and creating parent " +
    "directories as needed. To change part of an existing file prefer " +
    "edit_file, which cannot lose content you have not read.",
  danger: "write",
  inputSchema: z.object({
    path: z.string().min(1).describe("Path to the file, relative to the workspace root."),
    content: z.string().describe("Full contents of the file."),
  }),
  resources: (input) => ({ paths: [input.path] }),
  // The path, never the content: this line reaches the screen and the event
  // stream, and a tool that puts a file body there puts it in both (§5.4).
  describe: (input) => input.path,
  execute: async (input, context) => {
    const absolute = resolveInWorkspace(context.cwd, input.path);
    const existed = await exists(absolute);

    await mkdir(dirname(absolute), { recursive: true });
    await writeFile(absolute, input.content, "utf8").catch((cause: unknown) => {
      throw new AgentError("tool/failed", `Cannot write "${input.path}": ${reason(cause)}`, {
        cause,
        details: { path: input.path },
      });
    });

    return {
      path: workspaceRelative(context.cwd, absolute),
      bytes: Buffer.byteLength(input.content),
      created: !existed,
    };
  },
  describeResult: (output) =>
    `${output.created ? "created" : "written"}, ${String(output.bytes)} bytes`,
});

async function exists(path: string): Promise<boolean> {
  try {
    await stat(path);
    return true;
  } catch {
    return false;
  }
}

function reason(cause: unknown): string {
  return cause instanceof Error ? cause.message : String(cause);
}
