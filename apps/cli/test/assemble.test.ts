import { afterEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createSession, type ApprovalRequest, type ApprovalResolution } from "@wraith-ai/core";
import {
  buildAgent,
  openWorkspace,
  type Build,
  type SessionPermissions,
  type Workspace,
} from "../src/assemble";

/**
 * Permission settings a session changes without being rebuilt (§8.2.3).
 *
 * Everything here asks the same question twice with one build in between
 * nothing at all — because "without a rebuild" is the entire claim. A test that
 * built a second agent would pass against the mechanism this replaces, and the
 * card's "allow this command from now on" is answered mid-turn, when a rebuild
 * is exactly what cannot happen.
 */

interface Harness {
  workspace: Workspace;
  build: Build;
  /** What this session has changed, replaced wholesale like the real state. */
  set(overrides: SessionPermissions): void;
  /** Runs a tool through the policy; answers who was asked and what happened. */
  call(toolName: string, input: unknown): Promise<{ asked: boolean; failed: boolean }>;
  dir: string;
  cleanup(): Promise<void>;
}

async function harness(permissions: Record<string, unknown> = {}): Promise<Harness> {
  const dir = mkdtempSync(join(tmpdir(), "wraith-assemble-"));
  const home = mkdtempSync(join(tmpdir(), "wraith-assemble-home-"));
  mkdirSync(join(dir, ".wraith"), { recursive: true });
  writeFileSync(
    join(dir, ".wraith", "config.json"),
    JSON.stringify({
      providers: { local: { type: "openai-compatible", baseURL: "http://127.0.0.1:1/v1" } },
      defaultModel: "local:test-model",
      // No catalog and no calls: the model is resolved, never asked anything.
      capabilities: { source: "off" },
      compaction: { enabled: false },
      permissions,
    }),
    "utf8",
  );

  const previousHome = process.env.WRAITH_HOME;
  const previousKey = process.env.LOCAL_API_KEY;
  process.env.WRAITH_HOME = home;
  process.env.LOCAL_API_KEY = "not-checked";

  let overrides: SessionPermissions = {};
  let asked = false;

  const workspace = await openWorkspace({ cwd: dir, project: "trusted" });
  const build = await buildAgent(workspace, {
    session: createSession("s1"),
    mode: () => "ask",
    modes: ["ask"],
    permissions: () => overrides,
    human: (_request: ApprovalRequest): Promise<ApprovalResolution> => {
      asked = true;
      return Promise.resolve({ decision: "denied", reason: "the test refuses" });
    },
  });

  return {
    workspace,
    build,
    dir,
    set: (next) => {
      overrides = next;
    },
    call: async (toolName, input) => {
      asked = false;
      const outcome = await build.tools.execute(
        { toolCallId: `c-${toolName}`, toolName, input },
        { signal: new AbortController().signal, sessionId: "s1", runId: "r1" },
      );
      return { asked, failed: outcome.error !== undefined };
    },
    async cleanup() {
      await build.close();
      if (previousHome === undefined) delete process.env.WRAITH_HOME;
      else process.env.WRAITH_HOME = previousHome;
      if (previousKey === undefined) delete process.env.LOCAL_API_KEY;
      else process.env.LOCAL_API_KEY = previousKey;
      rmSync(dir, { recursive: true, force: true });
      rmSync(home, { recursive: true, force: true });
    },
  };
}

describe("session permissions", () => {
  const open: Harness[] = [];
  afterEach(async () => {
    for (const instance of open.splice(0)) await instance.cleanup();
  });

  const start = async (permissions?: Record<string, unknown>): Promise<Harness> => {
    const instance = await harness(permissions);
    open.push(instance);
    return instance;
  };

  test("workspaceWrites takes effect on the very next call, with no rebuild", async () => {
    const harnessed = await start();
    const file = join(harnessed.dir, "note.txt");

    const before = await harnessed.call("write_file", { path: file, content: "first" });
    expect(before.asked).toBe(true);
    expect(before.failed).toBe(true);

    harnessed.set({ workspaceWrites: "allow" });

    const after = await harnessed.call("write_file", { path: file, content: "second" });
    expect(after.asked).toBe(false);
    expect(after.failed).toBe(false);
    expect(readFileSync(file, "utf8")).toBe("second");
  });

  test("a rule granted mid-turn answers the next call of the same command", async () => {
    const harnessed = await start();

    const before = await harnessed.call("bash", { command: "echo one" });
    expect(before.asked).toBe(true);

    harnessed.set({ rules: [{ command: "echo*", decision: "allow" }] });

    const after = await harnessed.call("bash", { command: "echo two" });
    expect(after.asked).toBe(false);
    expect(after.failed).toBe(false);
  });

  test("a deny written in the file survives a session rule that allows it", async () => {
    const harnessed = await start({ rules: [{ command: "echo*", decision: "deny" }] });

    harnessed.set({ rules: [{ command: "echo*", decision: "allow" }] });

    const outcome = await harnessed.call("bash", { command: "echo one" });
    // Refused outright rather than put to the human: a session may widen what
    // it is asked about, never what it may do (§5.6).
    expect(outcome.asked).toBe(false);
    expect(outcome.failed).toBe(true);
  });

  test("settings the session never touched keep coming from the file", async () => {
    const harnessed = await start({ workspaceWrites: "allow" });

    harnessed.set({ rules: [{ command: "echo*", decision: "allow" }] });

    const outcome = await harnessed.call("write_file", {
      path: join(harnessed.dir, "note.txt"),
      content: "hello",
    });
    expect(outcome.asked).toBe(false);
    expect(outcome.failed).toBe(false);
  });
});
