import { describe, expect, test } from "bun:test";
import { resolve } from "node:path";

/**
 * L5 — the CLI is exercised as a real process, the way a user runs it.
 * Once M6 produces a binary, the same assertions run against bin/agent.
 */

const entrypoint = resolve(import.meta.dir, "..", "src", "main.ts");

async function runAgent(args: string[]): Promise<{
  stdout: string;
  stderr: string;
  code: number;
}> {
  const proc = Bun.spawn(["bun", "run", entrypoint, ...args], {
    stdout: "pipe",
    stderr: "pipe",
  });
  const [stdout, stderr, code] = await Promise.all([
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
    proc.exited,
  ]);
  return { stdout, stderr, code };
}

describe("agent CLI", () => {
  test("--version prints the version and exits 0", async () => {
    const { stdout, code } = await runAgent(["--version"]);
    expect(stdout.trim()).toBe("0.0.0");
    expect(code).toBe(0);
  });

  test("--help prints usage and exits 0", async () => {
    const { stdout, code } = await runAgent(["--help"]);
    expect(stdout).toContain("Usage:");
    expect(code).toBe(0);
  });

  test("an unknown command exits with the usage error code", async () => {
    const { stderr, code } = await runAgent(["nope"]);
    expect(stderr).toContain("Unknown command");
    expect(code).toBe(2);
  });

  test("an unknown flag exits with the usage error code", async () => {
    const { code } = await runAgent(["--definitely-not-a-flag"]);
    expect(code).toBe(2);
  });
});
