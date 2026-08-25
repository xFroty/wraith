import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync, mkdirSync } from "node:fs";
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

async function harness(script: readonly ScriptedTurn[]): Promise<Harness> {
  const workspace = mkdtempSync(join(tmpdir(), "wraith-run-"));
  const home = mkdtempSync(join(tmpdir(), "wraith-run-home-"));
  const provider = await startFakeProvider(script);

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
