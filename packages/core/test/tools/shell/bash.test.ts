import { afterAll, describe, expect, test } from "bun:test";
import { makeTempDir, toolContext } from "@wraith-ai/testing";
import { isAgentError } from "../../../src/errors";
import { runProcess } from "../../../src/tools/bin";
import { bashTool } from "../../../src/tools/shell/bash";

/** L3 — harmless commands only, and both shells: cmd.exe here, sh on CI. */

const dir = makeTempDir("wraith-bash-");
afterAll(() => dir.cleanup());

dir.write({ "sub/keep.txt": "" });

const context = toolContext({ cwd: dir.path });

/** Something that takes longer than a test wants to wait, on either platform. */
const SLOW_COMMAND = process.platform === "win32" ? "ping -n 6 127.0.0.1" : "sleep 5";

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

  test("declares the command so the policy can match on it", () => {
    expect(bashTool.danger).toBe("exec");
    expect(bashTool.resources({ command: "git status" })).toEqual({
      command: "git status",
      paths: [],
    });
    expect(bashTool.summarize({ command: "git status" })).toBe("bash: git status");
  });
});

describe("output limits", () => {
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
