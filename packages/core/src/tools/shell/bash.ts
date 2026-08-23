import { z } from "zod";
import { AgentError } from "../../errors";
import { runProcess } from "../bin";
import { defineTool } from "../define";
import { resolveInWorkspace } from "../../paths";

/**
 * A shell command, with the interactive parts removed.
 *
 * stdin is closed, so a command that would prompt fails instead of hanging;
 * output is capped; a timeout kills the child. What the command is *allowed*
 * to be is not decided here — the policy matches `resources().command` against
 * the configured rules, which is why the full command line is reported.
 */

const DEFAULT_TIMEOUT_MS = 120_000;
const MAX_TIMEOUT_MS = 600_000;
const OUTPUT_LIMIT_BYTES = 64 * 1024;

export const bashTool = defineTool({
  name: "bash",
  description:
    "Run a shell command in the workspace and return its output. There is no " +
    "stdin: a command that expects input will fail rather than wait. Output " +
    "is capped and long-running commands are killed. Prefer the file tools " +
    "over shell equivalents — they are safer and their output is structured.",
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
    paths: input.cwd === undefined ? [] : [input.cwd],
  }),
  summarize: (input) => `bash: ${input.command}`,
  execute: async (input, context) => {
    const cwd = resolveInWorkspace(context.cwd, input.cwd ?? ".");

    const result = await runProcess({
      command: input.command,
      cwd,
      signal: context.signal,
      shell: true,
      timeoutMs: input.timeout_ms ?? DEFAULT_TIMEOUT_MS,
      maxOutputBytes: OUTPUT_LIMIT_BYTES,
    });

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
});
