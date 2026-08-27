import { afterEach, describe, expect, test } from "bun:test";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync, mkdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { type FakeProvider, startFakeProvider, type ScriptedTurn } from "./fake-provider";

/**
 * L5 — `wraith run` as a user runs it: a spawned process, the real SDK, the
 * real loop, and a scripted HTTP endpoint standing in for a vendor.
 *
 * Mocking the model object would have been easier and would have proved less:
 * the request body, the streaming format, the provider factory and the session
 * written to disk are all outside a mock's reach, and all four are where a
 * command like this actually breaks.
 */

const entrypoint = resolve(import.meta.dir, "..", "src", "main.ts");

interface Harness {
  workspace: string;
  home: string;
  provider: FakeProvider;
  run(args: string[], stdin?: string): Promise<{ stdout: string; stderr: string; code: number }>;
  cleanup(): Promise<void>;
}

interface HarnessOptions {
  /** Answers for the non-streaming calls — the classifier's, in practice. */
  answers?: readonly string[];
  /** Merged over the fixture config, for settings a test is about. */
  config?: Record<string, unknown>;
}

async function harness(
  script: readonly ScriptedTurn[],
  options: HarnessOptions = {},
): Promise<Harness> {
  const workspace = mkdtempSync(join(tmpdir(), "wraith-run-"));
  const home = mkdtempSync(join(tmpdir(), "wraith-run-home-"));
  const provider = await startFakeProvider(
    script,
    options.answers === undefined ? {} : { answers: options.answers },
  );

  writeFileSync(join(workspace, "package.json"), JSON.stringify({ name: "fixture" }), "utf8");
  mkdirSync(join(workspace, ".wraith"), { recursive: true });
  writeFileSync(
    join(workspace, ".wraith", "config.json"),
    JSON.stringify({
      providers: { local: { type: "openai-compatible", baseURL: provider.baseURL } },
      defaultModel: "local:test-model",
      // Off: the catalog is a network call and this test is about the run.
      capabilities: { source: "off" },
      compaction: { enabled: false },
      ...options.config,
    }),
    "utf8",
  );

  return {
    workspace,
    home,
    provider,
    async run(args, stdin) {
      const proc = Bun.spawn(["bun", "run", entrypoint, ...args], {
        cwd: workspace,
        env: { ...process.env, WRAITH_HOME: home, LOCAL_API_KEY: "not-checked", NO_COLOR: "1" },
        stdin: stdin === undefined ? "ignore" : new TextEncoder().encode(stdin),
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
    async cleanup() {
      await provider.close();
      rmSync(workspace, { recursive: true, force: true });
      rmSync(home, { recursive: true, force: true });
    },
  };
}

let active: Harness | undefined;
afterEach(async () => {
  await active?.cleanup();
  active = undefined;
});

describe("wraith run", () => {
  test("streams the model's answer to stdout and the session id to stderr", async () => {
    active = await harness([{ text: "hello from the fake" }]);

    const { stdout, stderr, code } = await active.run(["run", "say hi"]);

    expect(stdout).toContain("hello from the fake");
    // stdout is the document, stderr is the metadata: redirecting one must not
    // swallow the other (§8.2.2).
    expect(stdout).not.toContain("session ");
    expect(stderr).toMatch(/session \S+/);
    expect(code).toBe(0);
  });

  test("--json emits one parsable AgentEvent per line", async () => {
    active = await harness([{ text: "ok" }]);

    const { stdout, code } = await active.run(["run", "say hi", "--json"]);
    const events = stdout
      .split("\n")
      .filter((line) => line.trim() !== "")
      .map((line) => JSON.parse(line) as { type: string; sessionId?: string });

    expect(code).toBe(0);
    expect(events.at(0)?.type).toBe("run-start");
    expect(events.at(-1)?.type).toBe("run-finish");
    // The id has to be reachable from the first invocation or a script can
    // never come back to the session it just created.
    expect(events.at(0)?.sessionId).toBeString();
  });

  test("takes the prompt from stdin when there is no argument", async () => {
    active = await harness([{ text: "piped" }]);

    const { stdout, code } = await active.run(["run"], "what is this\n");

    expect(stdout).toContain("piped");
    expect(code).toBe(0);
  });

  test("--continue carries the conversation into the next invocation", async () => {
    active = await harness([{ text: "first" }, { text: "second" }]);

    const first = await active.run(["run", "one", "--json"]);
    const firstId = (JSON.parse(first.stdout.split("\n")[0] ?? "{}") as { sessionId?: string })
      .sessionId;

    const second = await active.run(["run", "two", "--continue", "--json"]);
    const secondId = (JSON.parse(second.stdout.split("\n")[0] ?? "{}") as { sessionId?: string })
      .sessionId;

    expect(secondId).toBe(firstId);

    // The proof is in what the provider received: the second request has to
    // carry the first exchange, otherwise "continue" only reused a file name.
    const lastBody = active.provider.requests.at(-1);
    expect(JSON.stringify(lastBody)).toContain("one");
    expect(JSON.stringify(lastBody)).toContain("first");
  });

  test("a fresh run does not pick up the previous session", async () => {
    active = await harness([{ text: "first" }, { text: "second" }]);

    const first = await active.run(["run", "one", "--json"]);
    const second = await active.run(["run", "two", "--json"]);

    const idOf = (output: string): string | undefined =>
      (JSON.parse(output.split("\n")[0] ?? "{}") as { sessionId?: string }).sessionId;

    expect(idOf(second.stdout)).not.toBe(idOf(first.stdout));
  });

  test("--session with an unknown id fails as a usage error", async () => {
    active = await harness([{ text: "unused" }]);

    const { stderr, code } = await active.run(["run", "hi", "--session", "no-such-session"]);

    expect(stderr).toContain("session/not-found");
    expect(code).toBe(2);
  });

  test("the session it wrote is readable afterwards, and marked as a run", async () => {
    active = await harness([{ text: "recorded" }]);

    await active.run(["run", "remember this"]);
    const listed = await active.run(["sessions"]);

    expect(listed.stdout).toContain("run");
    expect(listed.stdout).toContain("messages");

    const filtered = await active.run(["sessions", "--source", "chat"]);
    expect(filtered.stdout).toContain("No sessions yet");
  });

  /**
   * With stdin not a terminal there is nobody to answer, so no handler is
   * installed and the core refuses on its own — with a message that says
   * nobody was asked rather than blaming the user (§8.2.3).
   */
  test("a tool needing approval is refused when nothing can ask", async () => {
    active = await harness([
      { toolCall: { name: "write_file", arguments: { path: "out.txt", content: "x" } } },
      { text: "understood" },
    ]);

    const { stdout, code } = await active.run(["run", "write a file", "--json"]);
    const events = stdout
      .split("\n")
      .filter((line) => line.trim() !== "")
      .map((line) => JSON.parse(line) as { type: string; decidedBy?: string; error?: { message: string } });

    const resolved = events.find((event) => event.type === "tool-approval-resolved");
    expect(resolved?.decidedBy).toBe("unattended");

    const failed = events.find((event) => event.type === "tool-error");
    expect(failed?.error?.message).toContain("nobody to ask");
    expect(code).toBe(0);
  });

  /**
   * The fix for an agent that spent three steps working out which shell it was
   * in. Asserted on the request body rather than on the prompt file, because
   * the only thing that matters is what actually reached the model.
   */
  test("tells the model where it is before it has to ask", async () => {
    active = await harness([{ text: "ok" }]);
    await active.run(["run", "hello"]);

    const system = JSON.stringify(active.provider.requests.at(0));

    expect(system).toContain("## Environment");
    expect(system).toContain(process.platform);
    expect(system).toContain("POSIX syntax on every platform");
    // The workspace listing: the fixture writes a package.json into it.
    expect(system).toContain("package.json");
  });

  test("--yolo lets the same call through", async () => {
    active = await harness([
      { toolCall: { name: "write_file", arguments: { path: "out.txt", content: "x" } } },
      { text: "written" },
    ]);

    const { stdout } = await active.run(["run", "write a file", "--yolo", "--json"]);
    const types = stdout
      .split("\n")
      .filter((line) => line.trim() !== "")
      .map((line) => (JSON.parse(line) as { type: string }).type);

    expect(types).toContain("tool-result");
    expect(types).not.toContain("tool-approval-request");
  });
});

/**
 * L5 for the classifier: the real SDK asking a real HTTP endpoint, in a spawned
 * process with no terminal. The judge answers over the same connection as the
 * conversation, which is the arrangement that would break first — it is a
 * non-streaming call where everything else streams.
 */
describe("wraith run --auto", () => {
  interface Event {
    type: string;
    decidedBy?: string;
    reason?: string;
    usage?: { inputTokens?: number };
    error?: { message: string };
  }

  const eventsOf = (stdout: string): Event[] =>
    stdout
      .split("\n")
      .filter((line) => line.trim() !== "")
      .map((line) => JSON.parse(line) as Event);

  const writingNote: readonly ScriptedTurn[] = [
    { toolCall: { name: "write_file", arguments: { path: "note.txt", content: "hi\n" } } },
    { text: "done" },
  ];

  test("an approval from the classifier runs the tool with nobody at the terminal", async () => {
    active = await harness(writingNote, { answers: ["allow"] });

    const { stdout, code } = await active.run(["run", "write note.txt", "--auto", "--json"]);
    const resolved = eventsOf(stdout).find((event) => event.type === "tool-approval-resolved");

    expect(resolved).toMatchObject({ decidedBy: "classifier" });
    expect(readFileSync(join(active.workspace, "note.txt"), "utf8")).toBe("hi\n");
    expect(code).toBe(0);
  });

  test("what the judge cost is recorded, not just what it decided", async () => {
    active = await harness(writingNote, { answers: ["allow"] });

    const { stdout } = await active.run(["run", "write note.txt", "--auto", "--json"]);
    const resolved = eventsOf(stdout).find((event) => event.type === "tool-approval-resolved");

    expect(resolved?.usage?.inputTokens).toBeGreaterThan(0);
  });

  /**
   * The half of that record which has to outlive the process. A verdict that
   * only ever reaches the stream leaves an unattended run unauditable: the
   * session shows the write and not the decision that allowed it. Nothing in
   * the layers below catches this — the event carries the fields, the log has
   * its own record types, and the gap is the road between them.
   */
  test("and the decision is still there when the session is read back", async () => {
    active = await harness(writingNote, { answers: ["allow"] });

    const { stdout } = await active.run(["run", "write note.txt", "--auto", "--json"]);
    const sessionId = (JSON.parse(stdout.split("\n")[0] ?? "{}") as { sessionId?: string })
      .sessionId;

    const shown = await active.run(["sessions", "show", sessionId ?? ""]);
    expect(shown.stdout).toContain("write_file: approved by classifier");
    expect(shown.stdout).toMatch(/cost: in \d+/);

    const raw = await active.run(["sessions", "show", sessionId ?? "", "--raw"]);
    expect(raw.stdout).toContain("approval");
  });

  test("a refusal stops the write and tells the model why", async () => {
    active = await harness(writingNote, {
      answers: ["block", "VERDICT: block\nREASON: the file was not part of the request"],
    });

    const { stdout, code } = await active.run(["run", "look around", "--auto", "--json"]);
    const events = eventsOf(stdout);
    const resolved = events.find((event) => event.type === "tool-approval-resolved");

    expect(resolved).toMatchObject({ decidedBy: "classifier", decision: "denied" });
    expect(resolved?.reason).toContain("not part of the request");
    expect(events.find((event) => event.type === "tool-error")?.error?.message).toContain(
      "not part of the request",
    );
    expect(existsSync(join(active.workspace, "note.txt"))).toBe(false);
    expect(code).toBe(0);
  });

  /**
   * The failure mode that keeps other people's agents stuck for days: the judge
   * is unreachable, and its silence is read as a refusal of everything. Here it
   * has to stay a refusal that says nobody was asked — the same as having no
   * handler — so the run reports honestly instead of blaming a user.
   */
  test("a classifier that cannot answer does not pretend to have decided", async () => {
    active = await harness(writingNote, { answers: ["not a verdict at all"] });

    const { stdout } = await active.run(["run", "write note.txt", "--auto", "--json"]);
    const resolved = eventsOf(stdout).find((event) => event.type === "tool-approval-resolved");

    expect(resolved).toMatchObject({ decidedBy: "unattended" });
    expect(resolved?.reason).toContain("did not answer");
  });

  test("config can turn it on without the flag, and off again for writes", async () => {
    active = await harness(writingNote, {
      answers: ["allow"],
      config: { permissions: { classifier: { enabled: true, decides: ["exec"] } } },
    });

    const { stdout } = await active.run(["run", "write note.txt", "--json"]);
    const resolved = eventsOf(stdout).find((event) => event.type === "tool-approval-resolved");

    // `decides` excludes write, so the classifier stays out of it and the call
    // falls through to a terminal that is not there.
    expect(resolved).toMatchObject({ decidedBy: "unattended" });
    expect(existsSync(join(active.workspace, "note.txt"))).toBe(false);
  });

  /**
   * `--explain` is the only way to see a verdict without spending a run on it,
   * and the awkward half is the part that must not be quiet: with no session
   * there is no conversation, and judging a bare command is precisely what this
   * design says cannot be done.
   */
  test("tools call --explain shows a verdict and says what it judged on", async () => {
    active = await harness([{ text: "unused" }], {
      answers: ["block", "VERDICT: block\nREASON: nothing here asked for a force push"],
    });

    const { stdout, code } = await active.run([
      "tools",
      "call",
      "bash",
      '{"command":"git push --force"}',
      "--explain",
    ]);

    expect(stdout).toContain("verdict:   block");
    expect(stdout).toContain("nothing here asked for a force push");
    expect(stdout).toContain("no conversation given");
    expect(code).toBe(0);
  });

  test("workspaceWrites: allow skips the question and the model call alike", async () => {
    active = await harness(writingNote, {
      config: { permissions: { workspaceWrites: "allow" } },
    });

    const { stdout } = await active.run(["run", "write note.txt", "--auto", "--json"]);
    const types = eventsOf(stdout).map((event) => event.type);

    expect(types).not.toContain("tool-approval-request");
    expect(readFileSync(join(active.workspace, "note.txt"), "utf8")).toBe("hi\n");
    // Only the two conversation turns; nothing was asked of a judge.
    expect(active.provider.requests.every((body) => body.stream === true)).toBe(true);
  });
});
