import { z } from "zod";
import { AgentError } from "../../errors";
import { runProcess } from "../bin";
import { defineTool } from "../define";
import { findBash } from "./find-bash";
import { pathOrRoot, resolveInWorkspace } from "../../paths";
import { formatBytes, openSpill, type SpilledFile } from "../spill";

/**
 * A bash command, with the interactive parts removed.
 *
 * stdin is closed, so a command that would prompt fails instead of hanging;
 * output is capped; a timeout kills the child. What the command is *allowed*
 * to be is not decided here — the policy matches `resources().command` against
 * the configured rules, which is why the full command line is reported.
 *
 * It really is bash on every platform (§7.2). A missing one is a clear error
 * with an install hint, never a quiet fall back to whatever shell the OS
 * prefers: the permission rules are matched against POSIX grammar, so running
 * anything else would judge one language and execute another.
 */

const DEFAULT_TIMEOUT_MS = 120_000;
const MAX_TIMEOUT_MS = 600_000;
const OUTPUT_LIMIT_BYTES = 64 * 1024;

/**
 * Names the configuration key on purpose. Comparable tools collect a long tail
 * of "cannot find Git Bash" reports from installations nobody predicted, and
 * the only thing that rescues those users is being told where to write the path.
 */
const INSTALL_HINT =
  "On Windows it ships with Git for Windows (https://git-scm.com/download/win); " +
  "elsewhere install it with your package manager. If it is installed somewhere " +
  'unusual, set "tools.bashPath" in the configuration.';

export interface BashToolOptions {
  /**
   * Where bash is, when neither `PATH` nor git can say (§7.2.1). Supplied by
   * the host from configuration; the escape hatch for an installation nobody
   * predicted, which — judging by every comparable tool's issue tracker — is a
   * configuration that always turns out to exist.
   */
  bashPath?: string;
  /** The name `PATH` resolves. Injected only so the lookup order can be tested. */
  shell?: string;
  /** The git lookup. Injected for the same reason. */
  find?: () => Promise<string | null>;
  /** Decides whether git is asked at all. Injected for the same reason. */
  platform?: NodeJS.Platform;
}

interface BashOutput {
  command: string;
  exitCode: number | null;
  stdout: string;
  stderr: string;
  truncated: boolean;
  durationMs: number;
  /** The whole output, both streams, when it was cut and there was somewhere to keep it. */
  outputPath?: string;
  /** Present when the output was cut: where the rest is, or that it is gone. */
  notice?: string;
}

const CAP = formatBytes(OUTPUT_LIMIT_BYTES);

/** Says where the rest went, because a model told nothing reasons about half an output. */
function cutNotice(saved: SpilledFile | undefined): string {
  if (saved === undefined) {
    return (
      `Only the last ${CAP} of each stream is shown; what came before was not kept. ` +
      "Narrow the command, or redirect its output to a file and read that."
    );
  }
  const capped = saved.capped ? " The file stops at that size; the command wrote more." : "";
  // read_file cuts a line at 2000 characters, so a one-line output needs the shell.
  return (
    `Only the last ${CAP} of each stream is shown. The full output (stdout and stderr, ` +
    `${formatBytes(saved.bytes)}) is saved at ${saved.path} — read it with read_file ` +
    "(offset, limit) or search it with grep; for very long lines use bash on it " +
    `(head -c, tail -c, cut, jq).${capped}`
  );
}

export function createBashTool(options: BashToolOptions = {}) {
  return defineTool({
  name: "bash",
  description:
    "Run a command with bash in the workspace and return its output. It is " +
    "bash on every platform, including Windows, so write POSIX syntax: " +
    "`/dev/null` not `NUL`, `$VAR` not `%VAR%`, forward slashes. " +
    "There is no stdin: a command that expects input " +
    "will fail rather than wait. Output is capped — past the cap you get its " +
    "end, and `notice` says where the rest is — and long-running commands " +
    "are killed. Prefer the file tools over shell equivalents — they are safer " +
    "and their output is structured.",
  danger: "exec",
  inputSchema: z.object({
    command: z.string().min(1).describe("Command line to run through the platform shell."),
    cwd: z.string().optional().describe("Directory to run in, relative to the workspace root."),
    timeout_ms: z
      .number()
      .int()
      .min(1)
      .max(MAX_TIMEOUT_MS)
      .optional()
      .describe("How long to wait before the command is killed."),
  }),
  resources: (input) => ({
    command: input.command,
    // An empty `cwd` is the workspace root, which is what claiming nothing
    // already means — so it claims nothing rather than the empty string.
    paths: input.cwd === undefined || input.cwd.trim() === "" ? [] : [input.cwd],
  }),
  describe: (input) => input.command,
  execute: async (input, context): Promise<BashOutput> => {
    const cwd = resolveInWorkspace(context, pathOrRoot(input.cwd));
    const spill = openSpill(context, "bash");

    const run = (command: string) =>
      runProcess({
        // Explicitly bash, never the platform's default shell. `shell: true`
        // means cmd.exe on Windows, and then the tool's name, its description
        // and the POSIX grammar the permission rules are matched against would
        // all describe a shell that is not the one running (§7.2).
        command,
        args: ["-c", input.command],
        cwd,
        signal: context.signal,
        timeoutMs: input.timeout_ms ?? DEFAULT_TIMEOUT_MS,
        maxOutputBytes: OUTPUT_LIMIT_BYTES,
        // The end, not the start: a failing build says why on its last lines.
        keep: "tail",
        install: INSTALL_HINT,
        ...(spill === undefined ? {} : { overflow: spill }),
      });

    // Git before PATH on Windows: wherever WSL is enabled, `bash` on PATH is its
    // launcher, which would run the command in Linux instead (§7.2.1).
    const fromGit =
      options.bashPath === undefined && (options.platform ?? process.platform) === "win32"
        ? await (options.find ?? findBash)()
        : null;
    let saved: SpilledFile | undefined;
    let result;
    try {
      result = await run(options.bashPath ?? fromGit ?? options.shell ?? "bash");
    } finally {
      // Closed on every road out: a cancelled run would otherwise keep the file open.
      saved = spill?.close();
    }

    if (result.timedOut) {
      const kept = saved === undefined ? "" : ` What it wrote until then is saved at ${saved.path}.`;
      throw new AgentError(
        "tool/timeout",
        `The command was killed after ${String(input.timeout_ms ?? DEFAULT_TIMEOUT_MS)} ms.${kept}`,
        { details: { command: input.command } },
      );
    }

    const output: BashOutput = {
      command: input.command,
      exitCode: result.code,
      stdout: result.stdout,
      stderr: result.stderr,
      truncated: result.truncated,
      durationMs: result.durationMs,
    };
    if (saved !== undefined) output.outputPath = saved.path;
    if (result.truncated) output.notice = cutNotice(saved);
    return output;
  },
  describeResult: (output) => {
    const status = output.exitCode === 0 ? "ok" : `exit ${String(output.exitCode)}`;
    const lines = output.stdout === "" ? 0 : output.stdout.split("\n").length;
    const cut = output.truncated ? ", truncated" : "";
    return `${status}, ${String(lines)} lines${cut}${output.outputPath === undefined ? "" : ", saved to a file"}`;
  },
  });
}

/** The default instance, for hosts with nothing to configure. */
export const bashTool = createBashTool();
