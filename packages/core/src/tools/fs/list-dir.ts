import { readdir, stat } from "node:fs/promises";
import { join } from "node:path";
import { z } from "zod";
import { AgentError } from "../../errors";
import { defineTool } from "../define";
import { pathOrRoot, resolveInWorkspace, workspaceRelative } from "../../paths";

const MAX_ENTRIES = 500;

/** Directories that would drown every listing and are never what was meant. */
export const NOISY_DIRECTORIES = new Set([".git", "node_modules", ".wraith"]);

export const listDirTool = defineTool({
  name: "list_dir",
  description:
    "List the contents of a directory. Use `depth` to descend further; " +
    ".git, node_modules and similar directories are listed but not descended " +
    "into. Prefer glob when you already know the shape of the name.",
  danger: "read",
  inputSchema: z.object({
    path: z.string().optional().describe("Directory to list. Defaults to the workspace root."),
    depth: z.number().int().min(1).max(5).optional().describe("How many levels to descend."),
  }),
  resources: (input) => ({ paths: [pathOrRoot(input.path)] }),
  // No `describe`: the default line is built from the path declared above.
  // Deliberately left as the one built-in proving that fallback works (§5.4).
  execute: async (input, context) => {
    const path = pathOrRoot(input.path);
    const base = resolveInWorkspace(context.cwd, path);
    const depth = input.depth ?? 1;

    const info = await stat(base).catch((cause: unknown) => {
      throw new AgentError("tool/failed", `Cannot list "${path}": ${reason(cause)}`, {
        cause,
        details: { path },
      });
    });
    if (!info.isDirectory()) {
      throw new AgentError("tool/failed", `"${path}" is not a directory.`, {
        details: { path },
      });
    }

    const entries: DirectoryEntry[] = [];
    let truncated = false;

    const visit = async (directory: string, level: number): Promise<void> => {
      if (truncated || level > depth) return;
      const found = await readdir(directory, { withFileTypes: true });

      for (const entry of found.sort((a, b) => a.name.localeCompare(b.name))) {
        if (entries.length >= MAX_ENTRIES) {
          truncated = true;
          return;
        }
        const full = join(directory, entry.name);
        const isDirectory = entry.isDirectory();
        entries.push({
          path: workspaceRelative(context.cwd, full),
          type: isDirectory ? "directory" : entry.isFile() ? "file" : "other",
        });
        if (isDirectory && !NOISY_DIRECTORIES.has(entry.name)) await visit(full, level + 1);
      }
    };

    await visit(base, 1);

    return {
      path: workspaceRelative(context.cwd, base),
      entries,
      truncated,
    };
  },
  describeResult: (output) =>
    `${String(output.entries.length)} entries${output.truncated ? ", truncated" : ""}`,
});

interface DirectoryEntry {
  path: string;
  type: "directory" | "file" | "other";
}

function reason(cause: unknown): string {
  return cause instanceof Error ? cause.message : String(cause);
}
