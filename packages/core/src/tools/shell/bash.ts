import { z } from "zod";
import { AgentError } from "../../errors";
import { runProcess } from "../bin";
import { defineTool } from "../define";
import { findBash } from "./find-bash";
import { pathOrRoot, resolveInWorkspace } from "../../paths";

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

function isMissingBinary(error: unknown): boolean {
  return error instanceof AgentError && error.code === "tool/missing-binary";
}

export interface BashToolOptions {
  /**
   * Where bash is, when neither `PATH` nor git can say (§7.2.1). Supplied by
   * the host from configuration; the escape hatch for an installation nobody
   * predicted, which — judging by every comparable tool's issue tracker — is a
   * configuration that always turns out to exist.
   */
  bashPath?: string;
  /** What to try first. Injected only so the retry below can be tested. */
  shell?: string;
  /** The fallback lookup. Injected for the same reason. */
  find?: () => Promise<string | null>;
}

export function createBashTool(options: BashToolOptions = {}) {
  return defineTool({
  name: "bash",
  description:
    "Run a command with bash in the workspace and return its output. It is " +
    "bash on every platform, including Windows, so write POSIX syntax and " +
    "never cmd or PowerShell. There is no stdin: a command that expects input " +
    "will fail rather than wait. Output is capped and long-running commands " +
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
  execute: async (input, context) => {
    const cwd = resolveInWorkspace(context.cwd, pathOrRoot(input.cwd));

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
        install: INSTALL_HINT,
      });

    let result;
    try {
      result = await run(options.bashPath ?? options.shell ?? "bash");
    } catch (error) {
      // Only a missing binary is worth a second attempt, and only when the
      // host did not already say where bash is.
      if (!isMissingBinary(error) || options.bashPath !== undefined) throw error;

      const found = await (options.find ?? findBash)();
      if (found === null) throw error;
      result = await run(found);
    }

    if (result.timedOut) {
      throw new AgentError(
        "tool/timeout",
        `The command was killed after ${String(input.timeout_ms ?? DEFAULT_TIMEOUT_MS)} ms.`,
        { details: { command: input.command } },
      );
    }

    return {
      command: input.command,
      exitCode: result.code,
      stdout: result.stdout,
      stderr: result.stderr,
      truncated: result.truncated,
      durationMs: result.durationMs,
    };
  },
  describeResult: (output) => {
    const status = output.exitCode === 0 ? "ok" : `exit ${String(output.exitCode)}`;
    const lines = output.stdout === "" ? 0 : output.stdout.split("\n").length;
    return `${status}, ${String(lines)} lines${output.truncated ? ", truncated" : ""}`;
  },
  });
}

/** The default instance, for hosts with nothing to configure. */
export const bashTool = createBashTool();
