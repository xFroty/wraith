import { afterEach, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { writeTrust } from "../src/trust";

/**
 * `wraith mcp` as a user runs it: a real process, a throwaway home and project,
 * and a fake server that really starts.
 */

const entrypoint = resolve(import.meta.dir, "..", "src", "main.ts");
const FAKE_SERVER = resolve(import.meta.dir, "..", "..", "..", "packages", "core", "test", "tools", "mcp", "fake-server-main.ts");

interface Place {
  workspace: string;
  home: string;
  run(args: string[]): Promise<{ stdout: string; stderr: string; code: number }>;
  userFile(): Record<string, unknown>;
  projectFile(name: "config.json" | "config.local.json"): Record<string, unknown>;
}

const made: string[] = [];
afterEach(() => {
  for (const dir of made.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function place(options: { project?: boolean } = {}): Place {
  const workspace = mkdtempSync(join(tmpdir(), "wraith-mcp-cli-"));
  const home = mkdtempSync(join(tmpdir(), "wraith-mcp-home-"));
  made.push(workspace, home);
  writeFileSync(join(workspace, "package.json"), "{}", "utf8");
  if (options.project === true) {
    mkdirSync(join(workspace, ".wraith"));
    writeFileSync(join(workspace, ".wraith", "config.json"), "{}", "utf8");
    writeTrust(home, workspace, "trusted");
  }
  const read = (file: string): Record<string, unknown> =>
    existsSync(file) ? (JSON.parse(readFileSync(file, "utf8")) as Record<string, unknown>) : {};

  return {
    workspace,
    home,
    async run(args) {
      const proc = Bun.spawn(["bun", "run", entrypoint, ...args], {
        cwd: workspace,
        env: { ...process.env, WRAITH_HOME: home, NO_COLOR: "1" },
        stdin: "ignore",
        stdout: "pipe",
        stderr: "pipe",
      });
      const [stdout, stderr, code] = await Promise.all([
        new Response(proc.stdout).text(),
        new Response(proc.stderr).text(),
        proc.exited,
      ]);
      return { stdout, stderr, code };
    },
    userFile: () => read(join(home, "config.json")),
    projectFile: (name) => read(join(workspace, ".wraith", name)),
  };
}

describe("wraith mcp", () => {
  test("add writes a command after -- into the user's file, and a second add of the name is refused", async () => {
    const at = place();

    const added = await at.run(["mcp", "add", "fake", "-e", "MODE=quiet", "--", process.execPath, FAKE_SERVER, "--noise"]);
    expect(added.code, added.stderr).toBe(0);
    expect(at.userFile()).toEqual({
      mcpServers: { fake: { command: process.execPath, args: [FAKE_SERVER, "--noise"], env: { MODE: "quiet" } } },
    });

    const again = await at.run(["mcp", "add", "fake", "--", "other"]);
    expect(again.code).toBe(2);
    expect(again.stderr).toContain("already in");
  }, 30_000);

  test.each([
    [["mcp", "add", "x", "--url", "https://x/mcp", "--", "cmd"], "not both"],
    [["mcp", "add", "x"], "--url"],
    [["mcp", "add", "x", "--url", "https://x/mcp", "-e", "A=b"], "-e"],
    [["mcp", "add", "x", "-H", "A: b", "--", "cmd"], "-H"],
    [["mcp", "add", "my server", "--", "cmd"], "not a server name"],
    [["mcp", "add", "x", "--scope", "team", "--", "cmd"], "--scope"],
    [["mcp", "add", "x", "--url", "file:///etc/passwd"], "not an http"],
  ])("add refuses %j", async (args, reason) => {
    const { code, stderr } = await place().run(args);
    expect(code).toBe(2);
    expect(stderr).toContain(reason);
  }, 30_000);

  test("list connects to each server and fails when one does not start", async () => {
    const at = place();
    await at.run(["mcp", "add", "fake", "--", process.execPath, FAKE_SERVER]);

    const good = await at.run(["mcp", "list"]);
    expect(good.code, good.stderr).toBe(0);
    expect(good.stdout).toContain("✓ fake (stdio): 3 tools");

    await at.run(["mcp", "add", "dead", "--", process.execPath, FAKE_SERVER, "--die", "no config"]);
    const bad = await at.run(["mcp", "list"]);
    expect(bad.code).toBe(1);
    expect(bad.stdout).toContain("✗ dead (stdio)");
    expect(bad.stdout).toContain("no config");
  }, 60_000);

  test("get hides a token written into a header, and shows one read from the environment as written", async () => {
    const at = place();
    await at.run(["mcp", "add", "docs", "--url", "https://docs.example/mcp", "-H", "Authorization: Bearer abcdefghijklmnop"]);
    await at.run(["mcp", "add", "wiki", "--url", "https://wiki.example/mcp", "-H", "Authorization: Bearer ${WIKI_TOKEN}"]);

    const docs = await at.run(["mcp", "get", "docs"]);
    expect(docs.stdout).not.toContain("abcdefghijklmnop");
    const wiki = await at.run(["mcp", "get", "wiki"]);
    expect(wiki.stdout).toContain("Bearer ${WIKI_TOKEN}");
    expect(wiki.stdout).toContain("will not start: The environment variable WIKI_TOKEN is not set.");
  }, 30_000);

  test("the project scopes write the team's file and the personal one, and remove asks which", async () => {
    const at = place({ project: true });
    await at.run(["mcp", "add", "db", "--scope", "project", "--", "uvx", "pg-mcp"]);
    await at.run(["mcp", "add", "db", "--scope", "local", "--", "uvx", "pg-mcp", "--dev"]);

    expect(at.projectFile("config.json")).toEqual({ mcpServers: { db: { command: "uvx", args: ["pg-mcp"] } } });
    expect(at.projectFile("config.local.json")).toEqual({
      mcpServers: { db: { command: "uvx", args: ["pg-mcp", "--dev"] } },
    });

    const unsure = await at.run(["mcp", "remove", "db"]);
    expect(unsure.code).toBe(2);
    expect(unsure.stderr).toContain("Say which");

    const removed = await at.run(["mcp", "remove", "db", "--scope", "local"]);
    expect(removed.code, removed.stderr).toBe(0);
    expect(at.projectFile("config.local.json")).toEqual({ mcpServers: {} });
    expect(at.projectFile("config.json")).toEqual({ mcpServers: { db: { command: "uvx", args: ["pg-mcp"] } } });
  }, 60_000);

  test("the project scope in a plain directory starts the project's file there", async () => {
    const at = place();
    const { code, stderr } = await at.run(["mcp", "add", "db", "--scope", "project", "--", "uvx", "pg-mcp"]);
    expect(code, stderr).toBe(0);
    expect(at.projectFile("config.json")).toEqual({ mcpServers: { db: { command: "uvx", args: ["pg-mcp"] } } });
  }, 30_000);
});
