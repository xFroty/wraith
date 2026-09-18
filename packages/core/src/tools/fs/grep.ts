import { z } from "zod";
import { AgentError, isAgentError } from "../../errors";
import { runProcess, type ProcessResult } from "../bin";
import { defineTool } from "../define";
import { pathOrRoot, resolveInWorkspace, workspaceRelative } from "../../paths";
import {
  RIPGREP_COMMAND,
  resolveRipgrep,
  withSpawnRetry,
  type RipgrepLocation,
  type RipgrepOptions,
} from "./ripgrep";

/**
 * Search runs ripgrep as a child process (§7.1).
 *
 * A JavaScript implementation would be orders of magnitude slower and would
 * not reproduce .gitignore semantics faithfully — and results that differ
 * between machines are the worst kind of bug. For the same reason there is no
 * slow JS fallback when `rg` is missing: a tool that answers differently is
 * worse than a tool that says it is not installed.
 *
 * Output is read from `--json`, never by parsing the human format, and what we
 * return is data. Rendering it belongs to ui-kit.
 */

const DEFAULT_LIMIT = 100;
const MAX_LIMIT = 1_000;
const MAX_LINE_LENGTH = 500;
const OUTPUT_LIMIT_BYTES = 4 * 1024 * 1024;

/**
 * Names the configuration key, exactly as the bash tool does and for the same
 * reason: the only thing that rescues someone in an installation nobody
 * predicted is being told where to write the path (§7.1.1).
 */
const INSTALL_HINT =
  "Install ripgrep (https://github.com/BurntSushi/ripgrep) and make sure `rg` is " +
  'on PATH, or set "tools.ripgrepPath" in the configuration.';

export interface RipgrepMatch {
  path: string;
  line: number;
  column: number;
  text: string;
}

export interface GrepToolOptions {
  /**
   * Where ripgrep is. Supplied by the host from configuration and from
   * whatever copy it has compiled in; the core owns the resolution order but
   * not the asset, which only a bundled application can have (§11).
   */
  ripgrep?: RipgrepOptions;
  /** The resolution itself. Injected so tests never unpack anything. */
  resolve?: () => Promise<RipgrepLocation>;
}

function isMissingBinary(error: unknown): boolean {
  return isAgentError(error) && error.code === "tool/missing-binary";
}

export function createGrepTool(options: GrepToolOptions = {}) {
  // Resolved once per process, and the promise rather than its value: two
  // searches starting together would otherwise both unpack the same file.
  let pending: Promise<RipgrepLocation> | undefined;
  const locate = (): Promise<RipgrepLocation> => {
    pending ??= options.resolve?.() ?? resolveRipgrep(options.ripgrep ?? {});
    return pending;
  };

  return defineTool({
    name: "grep",
    description:
      "Search file contents with a regular expression, using ripgrep. Respects " +
      ".gitignore unless `no_ignore` is set. Returns one entry per matching " +
      "line; when `truncated` is true there were more matches than the limit.",
    danger: "read",
    inputSchema: z.object({
      pattern: z.string().min(1).describe("Regular expression, in ripgrep syntax."),
      path: z.string().optional().describe("File or directory to search. Defaults to the workspace root."),
      glob: z.string().optional().describe("Only search files matching this glob, e.g. `*.ts`."),
      case_insensitive: z.boolean().optional().describe("Ignore case while matching."),
      hidden: z.boolean().optional().describe("Also search dotfiles and dot-directories."),
      no_ignore: z.boolean().optional().describe("Ignore .gitignore rules."),
      limit: z.number().int().min(1).max(MAX_LIMIT).optional().describe("Maximum number of matches."),
    }),
    resources: (input) => ({ paths: [pathOrRoot(input.path)] }),
    // An empty path is the root, so it says as little as no path at all.
    describe: (input) => {
      const where = pathOrRoot(input.path);
      return `${input.pattern}${where === "." ? "" : ` in ${where}`}`;
    },
    execute: async (input, context) => {
      const searchPath = pathOrRoot(input.path);
      resolveInWorkspace(context.cwd, searchPath);
      const limit = input.limit ?? DEFAULT_LIMIT;

      // Without --no-require-git, ripgrep ignores .gitignore outside a git repo,
      // so the same search would answer differently in a directory that happens
      // not to be checked in. Consistency beats matching the CLI default here.
      const args = ["--json", "--no-require-git", `--max-count=${limit}`];
      if (input.case_insensitive === true) args.push("--ignore-case");
      if (input.hidden === true) args.push("--hidden");
      if (input.no_ignore === true) args.push("--no-ignore");
      if (input.glob !== undefined) args.push("--glob", input.glob);
      args.push("-e", input.pattern, "--", searchPath);

      const run = (command: string): Promise<ProcessResult> =>
        runProcess({
          command,
          args,
          cwd: context.cwd,
          signal: context.signal,
          timeoutMs: 30_000,
          maxOutputBytes: OUTPUT_LIMIT_BYTES,
          install: INSTALL_HINT,
        });

      const located = await locate();
      let result;
      try {
        result = await withSpawnRetry(() => run(located.path));
      } catch (error) {
        // The unpacked copy is a convenience, not the only source: when it will
        // not run, the system's ripgrep is tried before we decide there is
        // nothing to search with. A path the user configured gets no such
        // second guess — it is their explicit answer, and overriding it quietly
        // is how an ignored override becomes an unexplainable bug report.
        if (located.mode !== "bundled" || !isMissingBinary(error)) throw error;
        result = await withSpawnRetry(() => run(RIPGREP_COMMAND));
      }

      if (result.timedOut) {
        throw new AgentError("tool/timeout", "The search took too long and was stopped.", {
          details: { pattern: input.pattern },
        });
      }
      // 0 = matches, 1 = no matches, anything else is a real failure.
      if (result.code !== 0 && result.code !== 1) {
        throw new AgentError(
          "tool/failed",
          `ripgrep failed: ${result.stderr.trim() || `exit code ${String(result.code)}`}`,
          { details: { pattern: input.pattern, exitCode: result.code } },
        );
      }

      const parsed = parseRipgrepJson(result.stdout, limit);

      return {
        pattern: input.pattern,
        matches: parsed.matches.map((match) => ({
          ...match,
          path: workspaceRelative(context.cwd, match.path),
        })),
        matchCount: parsed.matches.length,
        truncated: parsed.truncated || result.truncated,
      };
    },
    describeResult: (output) =>
      `${String(output.matchCount)} ${output.matchCount === 1 ? "match" : "matches"}${
        output.truncated ? ", truncated" : ""
      }`,
  });
}

/** The default instance, for hosts with nothing configured and nothing bundled. */
export const grepTool = createGrepTool();

interface RipgrepEvent {
  type?: string;
  data?: {
    path?: { text?: string };
    lines?: { text?: string };
    line_number?: number;
    submatches?: { start?: number }[];
  };
}

/**
 * Reads ripgrep's NDJSON. Anything that is not a `match` event is ignored, so
 * a new event type in a future ripgrep cannot break the tool.
 */
export function parseRipgrepJson(
  stdout: string,
  limit: number,
): { matches: RipgrepMatch[]; truncated: boolean } {
  const matches: RipgrepMatch[] = [];
  let truncated = false;

  for (const line of stdout.split("\n")) {
    if (line.trim() === "") continue;

    let event: RipgrepEvent;
    try {
      event = JSON.parse(line) as RipgrepEvent;
    } catch {
      continue;
    }
    if (event.type !== "match") continue;

    const path = event.data?.path?.text;
    const text = event.data?.lines?.text;
    if (path === undefined || text === undefined) continue;

    if (matches.length >= limit) {
      truncated = true;
      break;
    }

    matches.push({
      path,
      line: event.data?.line_number ?? 0,
      column: (event.data?.submatches?.[0]?.start ?? 0) + 1,
      text: clamp(text.replace(/\r?\n$/, "")),
    });
  }

  return { matches, truncated };
}

function clamp(text: string): string {
  return text.length <= MAX_LINE_LENGTH ? text : `${text.slice(0, MAX_LINE_LENGTH)}… [truncated]`;
}
