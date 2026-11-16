import { afterAll, describe, expect, test } from "bun:test";
import { existsSync, readFileSync, readdirSync } from "node:fs";
import { makeTempDir, toolContext } from "@wraith-ai/testing";
import { isAgentError } from "../../../src/errors";
import { runProcess, stopRunningProcesses } from "../../../src/tools/bin";
import { bashTool, createBashTool } from "../../../src/tools/shell/bash";
import { findBash } from "../../../src/tools/shell/find-bash";

/** L3 — harmless commands only, and the same shell everywhere: bash. */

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
   * Linux. So a PATH bash that works still has to lose to git's.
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

describe("a command that would leave something running", () => {
  test("is refused before it runs, and before anybody is asked about it", async () => {
    const failure = await bash({ command: "sleep 5 &" }).catch((error: unknown) => error);

    expect(isAgentError(failure) && failure.code).toBe("tool/invalid-input");
    expect(isAgentError(failure) && failure.message).toContain("run_in_background");
    // The registry reads the claim before it asks, so the refusal comes first.
    expect(() => bashTool.resources({ command: "sleep 5 &" })).toThrow();
  });

  test("a line that waits for what it started still runs", async () => {
    const result = await bash({ command: "(echo one) & (echo two) & wait" });
    expect(result.exitCode).toBe(0);
    expect(result.stdout).toContain("one");
  });
});

/**
 * With a task, the registry decides how long to wait and bash only reports:
 * every byte goes to the task's log as it arrives.
 */
describe("a call that may outlive its turn", () => {
  function fakeTask(background = false) {
    const written: string[] = [];
    const task = {
      id: "task-1",
      background,
      write: (chunk: string | Uint8Array) => {
        written.push(typeof chunk === "string" ? chunk : Buffer.from(chunk).toString("utf8"));
      },
      spend: () => {},
    };
    return { task, written };
  }

  test("writes its output to the task as it comes, and still answers as usual in the foreground", async () => {
    const { task, written } = fakeTask();
    const result = (await bashTool.execute(
      { command: "echo out; echo err 1>&2" },
      toolContext({ cwd: dir.path, task }),
    )) as { stdout: string; stderr: string };

    expect(result.stdout.trim()).toBe("out");
    expect(result.stderr.trim()).toBe("err");
    expect(written.join("")).toContain("out");
    expect(written.join("")).toContain("err");
  });

  test("is not killed for running long: moving it is the registry's call", async () => {
    const { task } = fakeTask();
    const result = (await bashTool.execute(
      { command: "sleep 1; echo done", timeout_ms: 100 },
      toolContext({ cwd: dir.path, task }),
    )) as { stdout: string; exitCode: number | null };

    expect(result.exitCode).toBe(0);
    expect(result.stdout.trim()).toBe("done");
  }, 15_000);

  test("ended in the background, it answers briefly and leaves no second copy of its output", async () => {
    const results = makeTempDir("wraith-bash-task-");
    const { task, written } = fakeTask();
    const running = bashTool.execute(
      { command: "seq 1 20000" },
      toolContext({ cwd: dir.path, task, resultsDir: results.file("tool-results") }),
    );
    // What the registry does when it stops waiting.
    task.background = true;
    const result = await running;

    expect(Object.keys(result as object).sort()).toEqual(["command", "durationMs", "exitCode"]);
    expect(written.join("").split("\n")[19_999]).toBe("20000");
    // The task's log is the whole output; the overflow file would be the same bytes again.
    expect(existsSync(results.file("tool-results")) ? readdirSync(results.file("tool-results")) : []).toEqual([]);
    expect(bashTool.describeResult(result)).toBe("ok");
    results.cleanup();
  });

  test("without a task nothing is different, and the timeout still kills", async () => {
    const failure = await bashTool
      .execute({ command: SLOW_COMMAND, timeout_ms: 200 }, context)
      .catch((error: unknown) => error);
    expect(isAgentError(failure) && failure.code).toBe("tool/timeout");
  }, 15_000);
});

/**
 * Before output spilled to a file, everything past the cap was gone. `seq 1 20000` writes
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
    expect(result.outputPath).toBeDefined();

    const saved = readFileSync(result.outputPath ?? "", "utf8").split("\n");
    // From the first byte to the last, not just the part on either side of the cut.
    expect(saved[0]).toBe("1");
    expect(saved[19_999]).toBe("20000");

    expect(result.notice).toContain(result.outputPath ?? "nothing");
    expect(result.notice).toContain("read_file");
    expect(bashTool.describeResult(result)).toContain("truncated, saved to a file");
  });

  /**
   * Both pi and opencode return the end of shell output, and for the reason
   * this command stands for: the first 64 KB of a build log say nothing about
   * why it failed. Returning the head, the model needed a second call to learn it.
   */
  test("what comes back is the end, where a failing command says why", async () => {
    const result = (await bashTool.execute(
      { command: "seq 1 20000; echo 'ERROR: build failed at step 9'; exit 1" },
      keeping,
    )) as Kept & { exitCode: number };

    expect(result.exitCode).toBe(1);
    expect(result.truncated).toBe(true);
    expect(result.stdout.endsWith("20000\nERROR: build failed at step 9\n")).toBe(true);
    expect(result.stdout.startsWith("1\n2\n")).toBe(false);
  });

  /** A cut inside a line would show "2773" where the output said "12773". */
  test("the end starts on a whole line", async () => {
    const lines = (await run({ command: "seq 1 20000" })).stdout.trimEnd().split("\n");

    // Consecutive numbers ending at 20000: true only if the first one is whole.
    expect(Number(lines[0]) + lines.length - 1).toBe(20_000);
    expect(lines.length).toBeGreaterThan(10_000);
  });

  /**
   * `read_file` gives 2000 characters of a line and no way past them, so for
   * a JSON response on one line the file tools alone are a dead end.
   */
  test("one very long line comes back as its end, and the notice names the shell", async () => {
    const result = await run({ command: "head -c 200000 /dev/zero | tr '\\0' 'x'; printf END" });

    expect(result.truncated).toBe(true);
    expect(result.stdout.endsWith("xxxEND")).toBe(true);
    expect(result.stdout.length).toBe(64 * 1024);
    expect(result.notice).toContain("tail -c");
    expect(result.notice).toContain("jq");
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

  describe("keeping the end", () => {
    const tail = (command: string, maxOutputBytes: number) =>
      runProcess({
        command: workingBash,
        args: ["-c", command],
        cwd: dir.path,
        timeoutMs: 10_000,
        maxOutputBytes,
        keep: "tail",
      });

    test("returns the last bytes rather than the first", async () => {
      const result = await tail("seq 1 2000", 100);

      expect(result.truncated).toBe(true);
      expect(result.stdout.endsWith("1999\n2000\n")).toBe(true);
      expect(result.stdout.length).toBeLessThanOrEqual(100);
    });

    test("drops the line the cut landed in", async () => {
      const lines = (await tail("seq 1 2000", 100)).stdout.trimEnd().split("\n");
      expect(Number(lines[0]) + lines.length - 1).toBe(2000);
    });

    /** 101 bytes of two-byte characters: the cut lands in the middle of one. */
    test("never starts in the middle of a character", async () => {
      const result = await tail("printf '\\305\\274%.0s' $(seq 1 200)", 101);

      expect(result.truncated).toBe(true);
      expect(result.stdout).toMatch(/^ż+$/);
      expect(result.stdout).toHaveLength(50);
    });

    test("a line already whole at the cut is kept", async () => {
      // Ten bytes a line, so a limit of thirty cuts exactly on a line start.
      const result = await tail("printf '%s\\n' aaaaaaaaa bbbbbbbbb ccccccccc ddddddddd", 30);
      expect(result.stdout).toBe("bbbbbbbbb\nccccccccc\nddddddddd\n");
    });

    test("output that fits is returned whole and not called cut", async () => {
      const result = await tail("echo small", 1_024);

      expect(result.stdout).toBe("small\n");
      expect(result.truncated).toBe(false);
    });

    /** ripgrep's JSON is parsed from the start, so the default must not move. */
    test("is something a caller asks for; the default is still the start", async () => {
      const result = await runProcess({
        command: workingBash,
        args: ["-c", "seq 1 2000"],
        cwd: dir.path,
        timeoutMs: 10_000,
        maxOutputBytes: 100,
      });
      expect(result.stdout.startsWith("1\n2\n3\n")).toBe(true);
    });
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
