import { afterAll, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

/**
 * L5 — the CLI is exercised as a real process, the way a user runs it.
 * Once M6 produces a binary, the same assertions run against bin/agent.
 *
 * Every invocation runs in a throwaway project with a throwaway home, because
 * the CLI reads configuration from the working directory upwards and from the
 * user's home. Without that isolation the suite quietly asserts on whatever
 * the developer happens to have in `.wraith/config.local.json` — which is how
 * this harness first went red.
 */

const entrypoint = resolve(import.meta.dir, "..", "src", "main.ts");

const workspace = mkdtempSync(join(tmpdir(), "wraith-cli-e2e-"));
const home = mkdtempSync(join(tmpdir(), "wraith-cli-home-"));

writeFileSync(join(workspace, "package.json"), JSON.stringify({ name: "fixture" }), "utf8");

afterAll(() => {
  rmSync(workspace, { recursive: true, force: true });
  rmSync(home, { recursive: true, force: true });
});

async function runAgent(
  args: string[],
  options: { cwd?: string } = {},
): Promise<{
  stdout: string;
  stderr: string;
  code: number;
}> {
  const proc = Bun.spawn(["bun", "run", entrypoint, ...args], {
    cwd: options.cwd ?? workspace,
    env: { ...process.env, WRAITH_HOME: home },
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

  test("config show prints the merged config and never the key", async () => {
    const { stdout, code } = await runAgent(["config", "show"]);
    expect(code).toBe(0);
    expect(stdout).toContain("\"providers\"");
    expect(stdout).toContain("sources: defaults");
    expect(stdout).toContain("provider keys:");
    expect(stdout).not.toContain("sk-or-v1");
  });

  test("config path prints every candidate location", async () => {
    const { stdout, code } = await runAgent(["config", "path"]);
    expect(code).toBe(0);
    expect(stdout).toContain("project:");
    expect(stdout).toContain("user:");
    expect(stdout).toContain("data:");
  });

  test("models lists providers and reports that no profile is configured", async () => {
    const { stdout, code } = await runAgent(["models"]);
    expect(code).toBe(0);
    expect(stdout).toContain("providers:");
    expect(stdout).toContain("openrouter");
    expect(stdout).toContain("model profiles:");
    expect(stdout).toContain("default: (not set)");
  });

  test("tools lists the builtin set with what the policy says about each", async () => {
    const { stdout, code } = await runAgent(["tools"]);
    expect(code).toBe(0);
    for (const name of ["read_file", "write_file", "edit_file", "list_dir", "glob", "grep", "bash"]) {
      expect(stdout).toContain(name);
    }
    expect(stdout).toContain("permission mode: ask");
  });

  test("tools call runs a tool and prints its data", async () => {
    const { stdout, code } = await runAgent([
      "tools",
      "call",
      "read_file",
      '{"path":"package.json","limit":1}',
    ]);
    expect(code).toBe(0);
    expect(JSON.parse(stdout)).toMatchObject({ path: "package.json", lineCount: 1 });
  });

  test("a call the policy will not allow fails with the agent error code", async () => {
    const { stderr, code } = await runAgent([
      "tools",
      "call",
      "write_file",
      '{"path":"never-written.txt","content":"no"}',
    ]);
    expect(code).toBe(1);
    expect(stderr).toContain("tool/denied");
  });

  test("an unknown subcommand exits with the usage error code", async () => {
    const { stderr, code } = await runAgent(["config", "nope"]);
    expect(stderr).toContain("Unknown subcommand");
    expect(code).toBe(2);
  });

  describe("sessions", () => {
    // A throwaway workspace gets its own session directory, so these never
    // depend on what the developer running the suite happens to have stored.
    const emptyProject = mkdtempSync(join(tmpdir(), "wraith-cli-e2e-"));

    afterAll(() => rmSync(emptyProject, { recursive: true, force: true }));

    test("lists nothing and says where it looked", async () => {
      const { stdout, code } = await runAgent(["sessions", "--cwd", emptyProject]);
      expect(code).toBe(0);
      expect(stdout).toContain("No sessions yet");
      expect(stdout).toContain("Looked in:");
    });

    test("show without an id explains how to call it", async () => {
      const { stdout, code } = await runAgent(["sessions", "show", "--cwd", emptyProject]);
      expect(code).toBe(0);
      expect(stdout).toContain("sessions show <id>");
    });

    test("show of an unknown id says so instead of failing", async () => {
      const { stdout, code } = await runAgent([
        "sessions",
        "show",
        "does-not-exist",
        "--cwd",
        emptyProject,
      ]);
      expect(code).toBe(0);
      expect(stdout).toContain('No session with id "does-not-exist"');
    });

    test("an unknown subcommand exits with the usage error code", async () => {
      const { stderr, code } = await runAgent(["sessions", "nope"]);
      expect(stderr).toContain("Unknown subcommand: sessions");
      expect(code).toBe(2);
    });

    test("help mentions the session commands", async () => {
      const { stdout } = await runAgent(["--help"]);
      expect(stdout).toContain("sessions show <id>");
      expect(stdout).toContain("models refresh");
    });
  });
});
