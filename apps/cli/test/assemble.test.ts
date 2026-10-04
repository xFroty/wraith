import { afterEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  createFileSessionStore,
  createSession,
  userMessage,
  type ApprovalRequest,
  type ApprovalResolution,
} from "@wraith-ai/core";
import {
  buildAgent,
  openSession,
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
  call(
    toolName: string,
    input: unknown,
  ): Promise<{ asked: boolean; failed: boolean; output?: unknown; error?: string }>;
  dir: string;
  cleanup(): Promise<void>;
}

async function harness(
  permissions: Record<string, unknown> = {},
  config: Record<string, unknown> = {},
): Promise<Harness> {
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
      ...config,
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
      return {
        asked,
        failed: outcome.error !== undefined,
        output: outcome.output,
        ...(outcome.error === undefined ? {} : { error: outcome.error.message }),
      };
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

/**
 * §5.18, through the assembled agent: the policy and the registry are built
 * here from the same roots, and that agreement is the thing under test.
 */
describe("a result too big to return", () => {
  const open: Harness[] = [];
  afterEach(async () => {
    for (const instance of open.splice(0)) await instance.cleanup();
  });

  const seqAllowed = { rules: [{ command: "seq*", decision: "allow" }] };
  interface BashResult {
    truncated: boolean;
    outputPath?: string;
    notice?: string;
  }

  test("is kept beside the session's log, readable and not writable", async () => {
    const harnessed = await harness(seqAllowed);
    open.push(harnessed);

    const ran = await harnessed.call("bash", { command: "seq 1 20000" });
    const result = ran.output as BashResult;

    expect(result.truncated).toBe(true);
    // `s1` is the session this agent was built for.
    expect(result.outputPath).toContain("/sessions/s1/tool-results/bash-");

    const read = await harnessed.call("read_file", { path: result.outputPath, offset: 20_000 });
    expect(read.asked).toBe(false);
    expect((read.output as { content: string }).content).toBe("20000\t20000");

    // Refused by the policy outright: nobody is asked whether to edit a saved result.
    const write = await harnessed.call("write_file", { path: result.outputPath, content: "x" });
    expect(write.asked).toBe(false);
    expect(write.error).toContain("read-only");
  });

  test("a store with no directory has nowhere to keep it, and says the rest is gone", async () => {
    const harnessed = await harness(seqAllowed, { session: { store: "memory" } });
    open.push(harnessed);

    const result = (await harnessed.call("bash", { command: "seq 1 20000" })).output as BashResult;

    expect(result.truncated).toBe(true);
    expect(result.outputPath).toBeUndefined();
    expect(result.notice).toContain("was not kept");
  });
});

describe("--continue", () => {
  /**
   * A chat started and left without a word used to be the newest session of
   * its kind, so the next `--continue` resumed nothing instead of the last real
   * conversation (§5.7).
   */
  test("resumes the last conversation, not a chat that was left without a word", async () => {
    const dir = mkdtempSync(join(tmpdir(), "wraith-continue-"));
    // A clock that moves, or the empty chat and the real one tie on the
    // millisecond and the listing order is left to chance.
    let clock = 1_000;
    const now = (): number => (clock += 10);
    try {
      const earlier = createFileSessionStore({ dir, now });
      const real = await earlier.create({ meta: { source: "chat" } });
      await earlier.append(real.id, [{ type: "message", message: userMessage("the real one") }]);
      await earlier.create({ meta: { source: "chat" } });

      // The next process, with nothing in memory.
      const opened = await openSession(createFileSessionStore({ dir, now }), {
        source: "chat",
        place: { checkoutRoot: "/work/project", repoRoot: "/work/project" },
        continueSession: true,
      });
      expect(opened.startedFresh).toBe(false);
      expect(opened.session.id).toBe(real.id);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  /**
   * Worktrees of one repository share a session directory (§5.7), and the
   * newest conversation in it may be about files that exist only in another
   * checkout. The assertion is on *which* session, never on "one was resumed".
   */
  test("stays in its own checkout when worktrees share the directory", async () => {
    const dir = mkdtempSync(join(tmpdir(), "wraith-continue-"));
    let clock = 1_000;
    const now = (): number => (clock += 10);
    const repoRoot = join(dir, "project");
    const main = { checkoutRoot: repoRoot, repoRoot };
    const worktree = { checkoutRoot: join(dir, "project-feature"), repoRoot };
    const said = [{ type: "message" as const, message: userMessage("hello") }];

    try {
      const store = createFileSessionStore({ dir: join(dir, "sessions"), now });
      const inMain = await openSession(store, { source: "chat", place: main, continueSession: false });
      await store.append(inMain.session.id, said);
      const inWorktree = await openSession(store, {
        source: "chat",
        place: worktree,
        continueSession: false,
      });
      await store.append(inWorktree.session.id, said);

      // The worktree's is the newer one, and the main checkout still gets its own.
      const again = await openSession(store, { source: "chat", place: main, continueSession: true });
      expect(again.session.id).toBe(inMain.session.id);

      const there = await openSession(store, { source: "chat", place: worktree, continueSession: true });
      expect(there.session.id).toBe(inWorktree.session.id);

      // A checkout with no conversation of its own starts one, rather than borrowing.
      const third = await openSession(store, {
        source: "chat",
        place: { checkoutRoot: join(dir, "project-other"), repoRoot },
        continueSession: true,
      });
      expect(third.startedFresh).toBe(true);
      expect(third.session.meta.checkout).toBe(join(dir, "project-other"));
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("a session from before checkouts were recorded belongs to the main one", async () => {
    const dir = mkdtempSync(join(tmpdir(), "wraith-continue-"));
    const repoRoot = join(dir, "project");
    try {
      const store = createFileSessionStore({ dir: join(dir, "sessions") });
      const old = await store.create({ meta: { source: "chat" } });
      await store.append(old.id, [{ type: "message", message: userMessage("from before") }]);

      const main = await openSession(store, {
        source: "chat",
        place: { checkoutRoot: repoRoot, repoRoot },
        continueSession: true,
      });
      expect(main.session.id).toBe(old.id);

      const worktree = await openSession(store, {
        source: "chat",
        place: { checkoutRoot: join(dir, "project-feature"), repoRoot },
        continueSession: true,
      });
      expect(worktree.startedFresh).toBe(true);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
