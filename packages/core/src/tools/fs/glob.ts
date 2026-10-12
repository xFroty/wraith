import { readdir } from "node:fs/promises";
import { join } from "node:path";
import { z } from "zod";
import { couldMatchInside, matchGlob } from "../../glob";
import { defineTool } from "../define";
import { displayPath, pathOrRoot, resolveInWorkspace } from "../../paths";
import { NOISY_DIRECTORIES } from "./list-dir";

/**
 * Finding files by name, with our own matcher: not `Bun.Glob`, because the core
 * must stay runnable on Node, and not a dependency. Permission rules use the
 * same matcher, so `src/**` means one thing in a rule and in a search.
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
    const base = resolveInWorkspace(context, pathOrRoot(input.path));
    const limit = input.limit ?? DEFAULT_LIMIT;
    // Walked paths never start with `./`, so a pattern that does matches nothing.
    const pattern = input.pattern.replace(/^(?:\.\/)+/, "");
    const found: string[] = [];
    let truncated = false;

    const visit = async (directory: string, relative: string): Promise<void> => {
      if (truncated) return;

      const entries = await readdir(directory, { withFileTypes: true }).catch(() => []);
      for (const entry of entries.sort((a, b) => a.name.localeCompare(b.name))) {
        if (truncated) return;
        const childRelative = relative === "" ? entry.name : `${relative}/${entry.name}`;

        if (entry.isDirectory()) {
          if (NOISY_DIRECTORIES.has(entry.name) && !pattern.includes(entry.name)) continue;
          if (!couldMatchInside(pattern, childRelative)) continue;
          await visit(join(directory, entry.name), childRelative);
          continue;
        }

        if (!matchGlob(pattern, childRelative)) continue;
        if (found.length >= limit) {
          truncated = true;
          return;
        }
        found.push(displayPath(context.cwd, join(directory, entry.name)));
      }
    };

    await visit(base, "");

    return {
      pattern: input.pattern,
      base: displayPath(context.cwd, base),
      files: found,
      truncated,
    };
  },
  describeResult: (output) =>
    `${String(output.files.length)} files${output.truncated ? ", truncated" : ""}`,
});
