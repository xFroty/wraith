import { z } from "zod";
import { AgentError } from "../../errors";
import { runProcess } from "../bin";
import { defineTool } from "../define";
import { resolveInWorkspace, workspaceRelative } from "../../paths";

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

export interface RipgrepMatch {
  path: string;
  line: number;
  column: number;
  text: string;
}

export const grepTool = defineTool({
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
  resources: (input) => ({ paths: [input.path ?? "."] }),
  summarize: (input) => `grep ${input.pattern}${input.path === undefined ? "" : ` in ${input.path}`}`,
  execute: async (input, context) => {
    const searchPath = input.path ?? ".";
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

    const result = await runProcess({
      command: "rg",
      args,
      cwd: context.cwd,
      signal: context.signal,
      timeoutMs: 30_000,
      maxOutputBytes: OUTPUT_LIMIT_BYTES,
      install: "Install ripgrep (https://github.com/BurntSushi/ripgrep) and make sure `rg` is on PATH.",
    });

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
});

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
