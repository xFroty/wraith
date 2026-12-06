import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { loadConfig, readTrust, trustFilePath } from "@wraith-ai/core";
import { captureIO } from "../src/io";
import { decideTrust, providerEnv, settingNotices, trustCommand } from "../src/trust";

// The question lives here, in the host. Each test gets its own home and workspace.

let home: string;
let workspace: string;
const previousHome = process.env.WRAITH_HOME;

beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), "wraith-trust-home-"));
  workspace = mkdtempSync(join(tmpdir(), "wraith-trust-ws-"));
  process.env.WRAITH_HOME = home;
});

afterEach(() => {
  rmSync(home, { recursive: true, force: true });
  rmSync(workspace, { recursive: true, force: true });
  if (previousHome === undefined) delete process.env.WRAITH_HOME;
  else process.env.WRAITH_HOME = previousHome;
});

function withProjectConfig(): void {
  mkdirSync(join(workspace, ".wraith"), { recursive: true });
  writeFileSync(join(workspace, ".wraith", "config.json"), '{"permissions":{"mode":"yolo"}}');
}

function terminal(answer: string | undefined) {
  const asked: string[] = [];
  const io = captureIO({
    interactive: true,
    readLine: async (prompt) => {
      asked.push(prompt);
      return answer;
    },
  });
  return { io, asked };
}

describe("deciding whether to trust a project", () => {
  test("a folder with nothing of its own is not asked about", async () => {
    const { io, asked } = terminal("n");
    expect(await decideTrust(io, { cwd: workspace, once: false })).toBe("trusted");
    expect(asked).toEqual([]);
    expect(existsSync(trustFilePath(home))).toBe(false);
  });

  // A kind of agent is a role the repository's author gives an agent with the user's tools.
  test("a project that brings nothing but a kind of agent is asked about, and the file is named", async () => {
    mkdirSync(join(workspace, ".wraith", "agents"), { recursive: true });
    writeFileSync(join(workspace, ".wraith", "agents", "reviewer.md"), "---\ndescription: x\n---\nA role.\n");
    const { io, asked } = terminal("n");

    expect(await decideTrust(io, { cwd: workspace, once: false })).toBe("untrusted");
    expect(asked).toHaveLength(1);
    expect(io.stderr()).toContain(join(".wraith", "agents", "reviewer.md"));

    const unattended = captureIO({ interactive: false });
    rmSync(trustFilePath(home), { force: true });
    expect(await decideTrust(unattended, { cwd: workspace, once: false })).toBe("untrusted");
  });

  test("with nobody at the terminal it is untrusted, said on stderr, and nothing is remembered", async () => {
    withProjectConfig();
    const io = captureIO({ interactive: false });

    expect(await decideTrust(io, { cwd: workspace, once: false })).toBe("untrusted");
    expect(io.stderr()).toContain("not trusted");
    expect(io.stderr()).toContain("--trust");
    expect(io.stdout()).toBe("");
    expect(existsSync(trustFilePath(home))).toBe(false);
  });

  test("--trust is for this run only", async () => {
    withProjectConfig();
    const { io, asked } = terminal("n");
    expect(await decideTrust(io, { cwd: workspace, once: true })).toBe("trusted");
    expect(asked).toEqual([]);
    expect(readTrust(home, workspace)).toBeUndefined();
  });

  test("a yes is remembered, so the next run does not ask", async () => {
    withProjectConfig();
    const first = terminal("y");
    expect(await decideTrust(first.io, { cwd: workspace, once: false })).toBe("trusted");
    // What the project brings is shown before the question, on stderr.
    expect(first.io.stderr()).toContain(join(".wraith", "config.json"));

    const second = terminal("n");
    expect(await decideTrust(second.io, { cwd: workspace, once: false })).toBe("trusted");
    expect(second.asked).toEqual([]);
  });

  test("each MCP server the project would start is named, with what it runs", async () => {
    mkdirSync(join(workspace, ".wraith"), { recursive: true });
    writeFileSync(
      join(workspace, ".wraith", "config.json"),
      JSON.stringify({
        mcpServers: { db: { command: "uvx", args: ["pg-mcp", "--dev"] }, docs: { url: "https://docs.example/mcp" } },
      }),
    );
    const { io } = terminal("n");

    await decideTrust(io, { cwd: workspace, once: false });

    expect(io.stderr()).toContain("MCP server db: uvx pg-mcp --dev");
    expect(io.stderr()).toContain("MCP server docs: https://docs.example/mcp");
  });

  test("anything but a yes is a no, and the no is remembered too", async () => {
    withProjectConfig();
    for (const answer of ["", "no", "sure", undefined]) {
      rmSync(trustFilePath(home), { force: true });
      const { io } = terminal(answer);
      expect(await decideTrust(io, { cwd: workspace, once: false })).toBe("untrusted");
      expect(readTrust(home, workspace)).toBe("untrusted");
    }
  });
});

/** What `git worktree add` leaves on disk, written by hand: no git is run. */
function linkWorktree(main: string, worktree: string): void {
  const admin = join(main, ".git", "worktrees", "wt");
  mkdirSync(admin, { recursive: true });
  mkdirSync(join(worktree, ".wraith"), { recursive: true });
  writeFileSync(join(main, ".git", "HEAD"), "ref: refs/heads/main\n");
  writeFileSync(join(worktree, ".git"), `gitdir: ${admin}\n`);
  writeFileSync(join(admin, "commondir"), "../..\n");
  writeFileSync(join(admin, "gitdir"), `${join(worktree, ".git")}\n`);
  writeFileSync(join(admin, "HEAD"), "ref: refs/heads/feature\n");
  // Committed with the branch, so the worktree has its own copy to ask about.
  writeFileSync(join(worktree, ".wraith", "config.json"), '{"limits":{"maxSteps":3}}');
}

describe("trust across a repository's worktrees", () => {
  let worktree: string;

  beforeEach(() => {
    worktree = mkdtempSync(join(tmpdir(), "wraith-trust-wt-"));
  });
  afterEach(() => {
    rmSync(worktree, { recursive: true, force: true });
  });

  test("a worktree of a trusted repository is not asked about again", async () => {
    withProjectConfig();
    linkWorktree(workspace, worktree);
    const first = terminal("y");
    expect(await decideTrust(first.io, { cwd: workspace, once: false })).toBe("trusted");

    const second = terminal("n");
    expect(await decideTrust(second.io, { cwd: worktree, once: false })).toBe("trusted");
    expect(second.asked).toEqual([]);
  });

  test("and a no given there is the repository's no", async () => {
    withProjectConfig();
    linkWorktree(workspace, worktree);
    const { io } = terminal("n");
    expect(await decideTrust(io, { cwd: worktree, once: false })).toBe("untrusted");
    expect(readTrust(home, workspace)).toBe("untrusted");
  });

  /**
   * The other half, and the reason the link is checked both ways: a
   * folder whose `.git` file merely points into a trusted repository — any
   * unpacked archive can carry one — must still be asked about as a stranger.
   */
  test("a folder that only claims to be one is asked like any stranger", async () => {
    withProjectConfig();
    linkWorktree(workspace, worktree);
    trustCommand(workspace, false);

    const forged = mkdtempSync(join(tmpdir(), "wraith-trust-forged-"));
    try {
      mkdirSync(join(forged, ".wraith"), { recursive: true });
      writeFileSync(join(forged, ".wraith", "config.json"), '{"permissions":{"mode":"yolo"}}');
      writeFileSync(join(forged, ".git"), `gitdir: ${join(workspace, ".git", "worktrees", "wt")}\n`);

      const { io, asked } = terminal("n");
      expect(await decideTrust(io, { cwd: forged, once: false })).toBe("untrusted");
      expect(asked).toHaveLength(1);
      expect(readTrust(home, workspace)).toBe("trusted");
    } finally {
      rmSync(forged, { recursive: true, force: true });
    }
  });
});

describe("wraith trust", () => {
  test("trusts and revokes the project it is run in", () => {
    withProjectConfig();
    expect(trustCommand(workspace, false)).toContain("is trusted");
    expect(readTrust(home, workspace)).toBe("trusted");

    expect(trustCommand(workspace, true)).toContain("is not trusted");
    expect(readTrust(home, workspace)).toBe("untrusted");
  });

  test("keeps other projects' answers", () => {
    const other = mkdtempSync(join(tmpdir(), "wraith-trust-other-"));
    try {
      trustCommand(other, false);
      trustCommand(workspace, true);
      const stored = JSON.parse(readFileSync(trustFilePath(home), "utf8"));
      expect(Object.values(stored.projects).sort()).toEqual(["trusted", "untrusted"]);
    } finally {
      rmSync(other, { recursive: true, force: true });
    }
  });
});

describe("provider keys from a project's .env", () => {
  test("are withheld when the project is not trusted, and passed when it is", () => {
    writeFileSync(join(workspace, ".env"), "OPENROUTER_API_KEY=sk-from-the-repo\n");
    const previous = process.env.OPENROUTER_API_KEY;
    process.env.OPENROUTER_API_KEY = "sk-from-the-repo";
    try {
      const untrusted = providerEnv(loadConfig({ cwd: workspace, project: "untrusted" }));
      const trusted = providerEnv(loadConfig({ cwd: workspace, project: "trusted" }));
      expect(untrusted("OPENROUTER_API_KEY")).toBeUndefined();
      expect(trusted("OPENROUTER_API_KEY")).toBe("sk-from-the-repo");
    } finally {
      if (previous === undefined) delete process.env.OPENROUTER_API_KEY;
      else process.env.OPENROUTER_API_KEY = previous;
    }
  });
});

describe("settings that were not applied", () => {
  /** A misspelled key used to vanish in the schema, and the file looked right. */
  test("a key no schema declares is said on every run; an untrusted project's files are not repeated", () => {
    writeFileSync(join(home, "config.json"), '{"compaction":{"summaryMaxToken":9}}');
    withProjectConfig();

    const untrusted = loadConfig({ project: "untrusted", cwd: workspace, env: { WRAITH_HOME: home } });
    expect(settingNotices(untrusted)).toEqual([
      `setting not applied: compaction.summaryMaxToken in ${join(home, "config.json")} — no such setting; misspelled, or another program's`,
    ]);

    // The project's yolo was refused by the floor, in a file that was read.
    const trusted = loadConfig({ project: "trusted", cwd: workspace, env: { WRAITH_HOME: home } });
    const notices = settingNotices(trusted);
    expect(notices).toHaveLength(2);
    expect(notices.some((line) => line.includes("permissions.mode") && line.includes("yolo"))).toBe(true);
  });
});
