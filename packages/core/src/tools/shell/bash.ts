import type { Buffer } from "node:buffer";
import { rmSync } from "node:fs";
import { z } from "zod";
import { AgentError } from "../../errors";
import { analyzeCommand } from "../../permissions/command";
import { runProcess } from "../bin";
import { defineTool } from "../define";
import { findBash } from "./find-bash";
import { pathOrRoot, resolveInWorkspace } from "../../paths";
import { formatBytes, openSpill, type SpilledFile } from "../spill";

/**
 * A bash command: stdin is closed, so a prompting command fails instead of
 * hanging, and output is capped, with a timeout that kills the child. The
 * policy decides what it may run and matches `resources().command`.
 *
 * Always bash, on every platform. A missing one is an error with an install
 * hint, never a quiet fall back to the shell the OS prefers: the permission
 * rules match POSIX grammar, so another shell would judge one language and run
 * another.
 */

const DEFAULT_TIMEOUT_MS = 120_000;
const MAX_TIMEOUT_MS = 600_000;
const OUTPUT_LIMIT_BYTES = 64 * 1024;

/**
 * Names `tools.bashPath`, so a user with an installation nobody predicted knows
 * where to write the path.
 */
const INSTALL_HINT =
  "On Windows it ships with Git for Windows (https://git-scm.com/download/win); " +
  "elsewhere install it with your package manager. If it is installed somewhere " +
  'unusual, set "tools.bashPath" in the configuration.';

export interface BashToolOptions {
  /**
   * Where bash is, when neither `PATH` nor git can say. Supplied by the host
   * from configuration.
   */
  bashPath?: string;
  /** Where the Windows job helper is compiled to, in `bin/`; absent: temp. */
  cacheDir?: string;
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

/** How a command that ended in the background answers: its output is in the task's log. */
interface BackgroundOutput {
  command: string;
  exitCode: number | null;
  durationMs: number;
}

/** True in both worlds: a host with nowhere to keep a task offers no such parameter. */
const NO_AMPERSAND =
  "A command must not put anything in the background with '&': it could not be stopped " +
  "or watched from here. Where run_in_background is offered, use that instead.";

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
    "end, and `notice` says where the rest is — and a command that runs past " +
    "its wait is stopped, or moved to the background where that is available. " +
    "Prefer the file tools over shell equivalents — they are safer " +
    "and their output is structured.",
  danger: "exec",
  inputSchema: z.object({
    command: z
      .string()
      .min(1)
      // Refused before anybody is asked: the orphan cannot be killed on Windows.
      .refine((command) => !analyzeCommand(command).detaches, NO_AMPERSAND)
      .describe("Command line to run through the platform shell."),
    cwd: z.string().optional().describe("Directory to run in, relative to the workspace root."),
    timeout_ms: z
      .number()
      .int()
      .min(1)
      .max(MAX_TIMEOUT_MS)
      .optional()
      .describe("How long to wait for the command."),
  }),
  background: {
    log: true,
    moveAfterMs: (input) => input.timeout_ms ?? DEFAULT_TIMEOUT_MS,
  },
  resources: (input) => ({
    command: input.command,
    // An empty `cwd` is the workspace root, so it claims nothing rather than
    // the empty string.
    paths: input.cwd === undefined || input.cwd.trim() === "" ? [] : [input.cwd],
  }),
  describe: (input) => input.command,
  execute: async (input, context): Promise<BashOutput | BackgroundOutput> => {
    const cwd = resolveInWorkspace(context, pathOrRoot(input.cwd));
    const spill = openSpill(context, "bash");
    const task = context.task;

    const run = (command: string) =>
      runProcess({
        // Explicitly bash: `shell: true` means cmd.exe on Windows, and then the
        // tool's name, description and POSIX grammar describe another shell.
        command,
        args: ["-c", input.command],
        cwd,
        signal: context.signal,
        // With a task the registry moves the call to the background at this
        // point instead; without one the command is killed.
        ...(task === undefined ? { timeoutMs: input.timeout_ms ?? DEFAULT_TIMEOUT_MS } : {}),
        ...(task === undefined ? {} : { onOutput: (chunk: Buffer) => task.write(chunk) }),
        maxOutputBytes: OUTPUT_LIMIT_BYTES,
        // The end, not the start: a failing build says why on its last lines.
        keep: "tail",
        install: INSTALL_HINT,
        ...(spill === undefined ? {} : { overflow: spill }),
        // A stop has to take what `npm run dev` started, not only the shell.
        contain: options.cacheDir === undefined ? {} : { dir: options.cacheDir },
      });

    // Git before PATH on Windows: wherever WSL is enabled, `bash` on PATH is its
    // launcher, which would run the command in Linux instead.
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

    if (task?.background === true) {
      // The task's log is the whole output, so the overflow file would be a second copy.
      if (saved !== undefined) rmSync(saved.path, { force: true });
      return { command: input.command, exitCode: result.code, durationMs: result.durationMs };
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
    if (!("stdout" in output)) return status;
    const lines = output.stdout === "" ? 0 : output.stdout.split("\n").length;
    const cut = output.truncated ? ", truncated" : "";
    return `${status}, ${String(lines)} lines${cut}${output.outputPath === undefined ? "" : ", saved to a file"}`;
  },
  });
}

/** The default instance, for hosts with nothing to configure. */
export const bashTool = createBashTool();
