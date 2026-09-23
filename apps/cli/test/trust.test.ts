import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { loadConfig } from "@wraith-ai/core";
import { captureIO } from "../src/io";
import { decideTrust, providerEnv, readTrust, trustCommand, trustFilePath } from "../src/trust";

// §5.10.3: the question lives here, in the host. Each test gets its own home and workspace.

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
