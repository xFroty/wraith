import { readdir } from "node:fs/promises";
import { join } from "node:path";
import { z } from "zod";
import { couldMatchInside, matchGlob } from "../../glob";
import { defineTool } from "../define";
import { pathOrRoot, resolveInWorkspace, toPosix, workspaceRelative } from "../../paths";
import { NOISY_DIRECTORIES } from "./list-dir";

/**
 * Finding files by name, on our own matcher rather than a glob library.
 *
 * Not `Bun.Glob` (§1.7 — the core stays runnable on Node), and not a
 * dependency either: permission rules already need a matcher, and one engine
 * means `src/**` cannot mean one thing in a rule and another in a search.
 * The speed difference against a native matcher disappears next to the time
 * the model spends thinking about the answer.
 */

const DEFAULT_LIMIT = 200;
const MAX_LIMIT = 1_000;

export const globTool = defineTool({
  name: "glob",
  description:
    "Find files whose path matches a glob pattern, e.g. `src/**/*.ts` or " +
    "`**/*.{json,md}`. Supports *, **, ?, [abc] and {a,b}. Results are paths " +
    "relative to the workspace root, sorted; .git and node_modules are skipped.",
  danger: "read",
  inputSchema: z.object({
    pattern: z.string().min(1).describe("Glob pattern, relative to `path`."),
    path: z.string().optional().describe("Directory to search in. Defaults to the workspace root."),
    limit: z.number().int().min(1).max(MAX_LIMIT).optional().describe("Maximum number of results."),
  }),
  resources: (input) => ({ paths: [pathOrRoot(input.path)] }),
  describe: (input) => input.pattern,
  execute: async (input, context) => {
    const base = resolveInWorkspace(context.cwd, pathOrRoot(input.path));
    const limit = input.limit ?? DEFAULT_LIMIT;
    const found: string[] = [];
    let truncated = false;

    const visit = async (directory: string, relative: string): Promise<void> => {
      if (truncated) return;

      const entries = await readdir(directory, { withFileTypes: true }).catch(() => []);
      for (const entry of entries.sort((a, b) => a.name.localeCompare(b.name))) {
        if (truncated) return;
        const childRelative = relative === "" ? entry.name : `${relative}/${entry.name}`;

        if (entry.isDirectory()) {
          if (NOISY_DIRECTORIES.has(entry.name) && !input.pattern.includes(entry.name)) continue;
          if (!couldMatchInside(input.pattern, childRelative)) continue;
          await visit(join(directory, entry.name), childRelative);
          continue;
        }

        if (!matchGlob(input.pattern, childRelative)) continue;
        if (found.length >= limit) {
          truncated = true;
          return;
        }
        found.push(workspaceRelative(context.cwd, join(directory, entry.name)));
      }
    };

    await visit(base, "");

    return {
      pattern: input.pattern,
      base: toPosix(workspaceRelative(context.cwd, base)),
      files: found,
      truncated,
    };
  },
  describeResult: (output) =>
    `${String(output.files.length)} files${output.truncated ? ", truncated" : ""}`,
});
