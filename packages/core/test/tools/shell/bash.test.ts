import { afterAll, describe, expect, test } from "bun:test";
import { existsSync, readFileSync, readdirSync } from "node:fs";
import { makeTempDir, toolContext } from "@wraith-ai/testing";
import { isAgentError } from "../../../src/errors";
import { runProcess, stopRunningProcesses } from "../../../src/tools/bin";
import { bashTool, createBashTool } from "../../../src/tools/shell/bash";
import { findBash } from "../../../src/tools/shell/find-bash";

/** L3 — harmless commands only, and the same shell everywhere: bash (§7.2). */

const dir = makeTempDir("wraith-bash-");
afterAll(() => dir.cleanup());

dir.write({ "sub/keep.txt": "" });

const context = toolContext({ cwd: dir.path });

/** Same command everywhere now that the shell is the same everywhere. */
const SLOW_COMMAND = "sleep 5";

/**
 * A bash this machine really has, found the way the tool itself finds one.
 *
 * Deliberately not the literal `"bash"`: that resolves through `PATH`, and Git
 * for Windows keeps bash *off* `PATH` — which is the exact situation the
 * fallback exists for. Hard-coding it made this test pass or fail depending on
 * which shell the suite happened to be started from, which is a test asserting
 * on the runner's environment rather than on the code.
 */
const workingBash = (await findBash()) ?? "bash";

async function bash(input: unknown) {
  return (await bashTool.execute(input, context)) as {
    exitCode: number | null;
    stdout: string;
    stderr: string;
    truncated: boolean;
  };
}

describe("bash", () => {
  test("runs a command and returns its output", async () => {
    const result = await bash({ command: "echo hello" });
    expect(result.stdout.trim()).toBe("hello");
    expect(result.exitCode).toBe(0);
    expect(result.truncated).toBe(false);
  });

  test("a non-zero exit code is a result, not a crash", async () => {
    const result = await bash({ command: "exit 3" });
    expect(result.exitCode).toBe(3);
  });

  /**
   * The regression that cost a whole session of the agent guessing which shell
   * it was in: with `shell: true` this ran under cmd.exe on Windows, where
   * every construct below is a syntax error or a different command entirely.
   */
  test("an explicit bashPath is used instead of looking anything up", async () => {
    const configured = createBashTool({ bashPath: "definitely-not-a-shell" });

    const failure = await configured.execute({ command: "echo hi" }, context).then(
      () => null,
      (error: unknown) => error,
    );

    // It failed on the configured name, which is the proof it was honoured —
    // a fallback to PATH would have succeeded here.
    expect(isAgentError(failure) && failure.code).toBe("tool/missing-binary");
    expect(isAgentError(failure) && failure.message).toContain("definitely-not-a-shell");
  });

  /**
   * On Windows `bash.exe` ships with Git but is normally off PATH, so git's
   * answer is what runs, without the user noticing anything happened.
   */
  test("on Windows a bash that is not on PATH is found through git", async () => {
    let asked = 0;
    const tool = createBashTool({
      platform: "win32",
      shell: "not-a-real-shell-anywhere",
      find: async () => {
        asked += 1;
        return workingBash;
      },
    });

    const result = (await tool.execute({ command: "echo recovered" }, context)) as {
      stdout: string;
      exitCode: number;
    };

    expect(result.stdout.trim()).toBe("recovered");
    expect(result.exitCode).toBe(0);
    expect(asked).toBe(1);
  });

  /**
   * Where WSL is enabled, `bash` on PATH is its launcher and runs the command in
   * Linux (§7.2.1). So a PATH bash that works still has to lose to git's.
   */
  test("on Windows git's bash wins even over one PATH has", async () => {
    const tool = createBashTool({
      platform: "win32",
      shell: workingBash,
      find: async () => "git-bash-stand-in",
    });

    const failure = await tool
      .execute({ command: "echo hi" }, context)
      .catch((error: unknown) => error);

    expect(isAgentError(failure) && failure.message).toContain("git-bash-stand-in");
  });

  test("on Windows without git, PATH is still tried", async () => {
    const tool = createBashTool({ platform: "win32", shell: workingBash, find: async () => null });
    const result = (await tool.execute({ command: "echo via-path" }, context)) as { stdout: string };
    expect(result.stdout.trim()).toBe("via-path");
  });

  test("when neither git nor PATH has bash, the error names what PATH was asked for", async () => {
    const tool = createBashTool({
      platform: "win32",
      shell: "not-a-real-shell-anywhere",
      find: async () => null,
    });

    const failure = await tool
      .execute({ command: "echo hi" }, context)
      .catch((error: unknown) => error);

    expect(isAgentError(failure) && failure.code).toBe("tool/missing-binary");
    expect(isAgentError(failure) && failure.message).toContain("not-a-real-shell-anywhere");
  });

  test("elsewhere git is never asked", async () => {
    let asked = 0;
    const tool = createBashTool({
      platform: "linux",
      shell: workingBash,
      find: async () => {
        asked += 1;
        return null;
      },
    });

    await tool.execute({ command: "echo hi" }, context);
    expect(asked).toBe(0);
  });

  test("an explicit path is never second-guessed by git", async () => {
    let asked = 0;
    const tool = createBashTool({
      platform: "win32",
      bashPath: "not-a-real-shell-anywhere",
      find: async () => {
        asked += 1;
        return "bash";
      },
    });

    await tool.execute({ command: "echo hi" }, context).catch(() => undefined);
    expect(asked).toBe(0);
  });

  test("the missing-binary message says where to configure the path", async () => {
    const configured = createBashTool({ bashPath: "definitely-not-a-shell" });
    const failure = await configured
      .execute({ command: "echo hi" }, context)
      .catch((error: unknown) => error);

    expect(isAgentError(failure) && failure.message).toContain("tools.bashPath");
  });

  test("runs POSIX syntax on every platform, not the platform's own shell", async () => {
    const pipeline = await bash({ command: "printf 'a\\nb\\nc\\n' | wc -l" });
    expect(pipeline.exitCode).toBe(0);
    expect(pipeline.stdout.trim()).toBe("3");

    const substitution = await bash({ command: 'echo "$(echo nested)"' });
    expect(substitution.stdout.trim()).toBe("nested");

    const conditional = await bash({ command: "[ -d sub ] && echo present" });
    expect(conditional.stdout.trim()).toBe("present");
  });

  test("runs in the directory it was given", async () => {
    const result = await bash({ command: "echo in-sub", cwd: "sub" });
    expect(result.stdout.trim()).toBe("in-sub");
  });

  test("refuses a working directory outside the workspace", async () => {
    try {
      await bash({ command: "echo no", cwd: ".." });
      throw new Error("expected a refusal");
    } catch (error) {
      expect(isAgentError(error) && error.code).toBe("tool/path-escape");
    }
  });

  test("a slow command is killed and reported as a timeout", async () => {
    try {
      await bash({ command: SLOW_COMMAND, timeout_ms: 200 });
      throw new Error("expected a refusal");
    } catch (error) {
      expect(isAgentError(error) && error.code).toBe("tool/timeout");
    }
  }, 15_000);

  /**
   * The error code alone was green while the timeout bounded nothing: killing
   * the shell leaves what it started, and the call waits for `close`, which
   * waits for the last holder of the inherited pipe. Measured before the fix:
   * a 500 ms timeout came back after 10 s. So the assertions are the clock and
   * a file the survivor would have written.
   */
  test("the timeout stops what the shell started, and returns on time", async () => {
    const marker = `${dir.path.replace(/\\/g, "/")}/outlived`;
    const started = Date.now();

    try {
      await bash({
        command: `(sleep 3; echo alive > "${marker}") & wait`,
        timeout_ms: 300,
      });
      throw new Error("expected a refusal");
    } catch (error) {
      expect(isAgentError(error) && error.code).toBe("tool/timeout");
    }

    expect(Date.now() - started).toBeLessThan(2_000);

    // Long enough for the background job to have written, had it survived.
    await new Promise((resolve) => setTimeout(resolve, 3_500));
    expect(existsSync(marker)).toBe(false);
  }, 20_000);

  /**
   * The other road to stopping: Esc, or anything else aborting the run. It used
   * to reach only the shell on Windows — the runtime's own abort handling killed
   * `bash.exe` first, and `taskkill /t` then found no tree to walk.
   */
  test("cancelling stops what the shell started too", async () => {
    const marker = `${dir.path.replace(/\\/g, "/")}/outlived-cancel`;
    const controller = new AbortController();
    const cancellable = toolContext({ cwd: dir.path, signal: controller.signal });
    setTimeout(() => controller.abort(), 300);

    try {
      await bashTool.execute(
        { command: `(sleep 3; echo alive > "${marker}") & wait` },
        cancellable,
      );
      throw new Error("expected a refusal");
    } catch (error) {
      expect(isAgentError(error) && error.code).toBe("run/aborted");
    }

    await new Promise((resolve) => setTimeout(resolve, 3_500));
    expect(existsSync(marker)).toBe(false);
  }, 20_000);

  /**
   * A host leaving without cancelling — `/exit` mid-turn, a second Ctrl+C —
   * goes through no signal, and on Windows nothing ends a child with its parent.
   */
  test("a host on its way out can stop what is still running", async () => {
    const marker = `${dir.path.replace(/\\/g, "/")}/outlived-exit`;
    const running = runProcess({
      command: workingBash,
      args: ["-c", `(sleep 3; echo alive > "${marker}") & wait`],
      cwd: dir.path,
      timeoutMs: 60_000,
      maxOutputBytes: 1024,
    });

    await new Promise((resolve) => setTimeout(resolve, 300));
    stopRunningProcesses();
    await running.catch(() => undefined);

    await new Promise((resolve) => setTimeout(resolve, 3_500));
    expect(existsSync(marker)).toBe(false);
  }, 20_000);

  test("a run cancelled before the call starts nothing", async () => {
    const marker = `${dir.path.replace(/\\/g, "/")}/never-ran`;
    const controller = new AbortController();
    controller.abort();

    try {
      await bashTool.execute(
        { command: `echo ran > "${marker}"` },
        toolContext({ cwd: dir.path, signal: controller.signal }),
      );
      throw new Error("expected a refusal");
    } catch (error) {
      expect(isAgentError(error) && error.code).toBe("run/aborted");
    }
    expect(existsSync(marker)).toBe(false);
  });

  test("declares the command so the policy can match on it", () => {
    expect(bashTool.danger).toBe("exec");
    expect(bashTool.resources({ command: "git status" })).toEqual({
      command: "git status",
      paths: [],
    });
    expect(bashTool.describe({ command: "git status" })).toBe("git status");
  });

  /** An empty `cwd` is the root, which is what claiming nothing already means. */
  test("an empty working directory claims nothing rather than an empty path", () => {
    expect(bashTool.resources({ command: "ls", cwd: "" })).toEqual({
      command: "ls",
      paths: [],
    });
  });
});

/**
 * §5.18 — until M7.7 everything past the cap was gone. `seq 1 20000` writes
 * about 109 KB, comfortably over the 64 KB a stream may return.
 */
describe("output too big to return", () => {
  const results = makeTempDir("wraith-bash-results-");
  afterAll(() => results.cleanup());

  const resultsDir = results.file("tool-results");
  const keeping = toolContext({ cwd: dir.path, resultsDir });

  interface Kept {
    stdout: string;
    truncated: boolean;
    outputPath?: string;
    notice?: string;
  }
  const run = async (input: unknown, using = keeping) =>
    (await bashTool.execute(input, using)) as Kept;

  test("is saved whole, and the result says where", async () => {
    const result = await run({ command: "seq 1 20000" });

    expect(result.truncated).toBe(true);
    expect(result.stdout.startsWith("1\n2\n3\n")).toBe(true);
    expect(result.outputPath).toBeDefined();

    const saved = readFileSync(result.outputPath ?? "", "utf8").split("\n");
    // From the first byte to the last, not just the part after the cut.
    expect(saved[0]).toBe("1");
    expect(saved[19_999]).toBe("20000");

    expect(result.notice).toContain(result.outputPath ?? "nothing");
    expect(result.notice).toContain("read_file");
    expect(bashTool.describeResult(result)).toContain("truncated, saved to a file");
  });

  test("keeps stderr in the same file as stdout", async () => {
    const result = await run({ command: "seq 1 20000; echo broke >&2" });
    expect(readFileSync(result.outputPath ?? "", "utf8")).toContain("broke");
  });

  test("a command that fits leaves no file and no notice", async () => {
    const before = existsSync(resultsDir) ? readdirSync(resultsDir).length : 0;
    const result = await run({ command: "echo small" });

    expect(result.truncated).toBe(false);
    expect(result.outputPath).toBeUndefined();
    expect(result.notice).toBeUndefined();
    expect(existsSync(resultsDir) ? readdirSync(resultsDir).length : 0).toBe(before);
  });

  /** A host that gave nowhere to keep it: the model is told the rest is gone, not left guessing. */
  test("without a results directory it is cut in place, and says so", async () => {
    const result = await run({ command: "seq 1 20000" }, context);

    expect(result.truncated).toBe(true);
    expect(result.outputPath).toBeUndefined();
    expect(result.notice).toContain("was not kept");
    expect(bashTool.describeResult(result)).not.toContain("saved");
  });

  test("a command killed for running long still leaves what it wrote", async () => {
    const failure = await bashTool
      .execute({ command: "seq 1 20000; sleep 5", timeout_ms: 1_500 }, keeping)
      .catch((error: unknown) => error);

    expect(isAgentError(failure) && failure.code).toBe("tool/timeout");
    expect(isAgentError(failure) && failure.message).toContain("is saved at");
  }, 15_000);
});

describe("output limits", () => {
  /** A copy that started at the cut would be missing exactly the part the model saw. */
  test("past the cap, everything goes to the overflow from the first byte", async () => {
    const chunks: Buffer[] = [];
    const result = await runProcess({
      command: workingBash,
      args: ["-c", "seq 1 2000"],
      cwd: dir.path,
      timeoutMs: 10_000,
      maxOutputBytes: 100,
      overflow: { write: (chunk) => chunks.push(chunk) },
    });

    const all = Buffer.concat(chunks).toString("utf8");
    expect(result.truncated).toBe(true);
    expect(result.stdout).toHaveLength(100);
    expect(all.startsWith(result.stdout)).toBe(true);
    expect(all.trimEnd().split("\n")).toHaveLength(2000);
  });

  test("a command that fits never touches the overflow", async () => {
    let written = 0;
    const result = await runProcess({
      command: workingBash,
      args: ["-c", "echo small; echo also >&2"],
      cwd: dir.path,
      timeoutMs: 10_000,
      maxOutputBytes: 1_024,
      overflow: { write: () => (written += 1) },
    });

    expect(result.truncated).toBe(false);
    expect(written).toBe(0);
  });

  test("stop at the cap and say that they did", async () => {
    const result = await runProcess({
      command: "echo hello-world",
      cwd: dir.path,
      shell: true,
      timeoutMs: 10_000,
      maxOutputBytes: 5,
    });

    expect(result.stdout).toBe("hello");
    expect(result.truncated).toBe(true);
  });

  test("an abort signal ends the command", async () => {
    const controller = new AbortController();
    const running = runProcess({
      command: SLOW_COMMAND,
      cwd: dir.path,
      shell: true,
      signal: controller.signal,
      timeoutMs: 10_000,
      maxOutputBytes: 1_024,
    });

    controller.abort();
    await expect(running).rejects.toThrow();
  }, 15_000);
});
