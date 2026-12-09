import { afterEach, describe, expect, test } from "bun:test";
import {
  chmodSync,
  existsSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  writeFileSync,
  mkdirSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { createFileSessionStore, writeTrust } from "@wraith-ai/core";
import { pngBytes } from "@wraith-ai/testing";
import {
  type FakeProvider,
  startFakeProvider,
  type Scripted,
  type ScriptedTurn,
} from "./fake-provider";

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
  /** The same process, handed over running, for a test that ends it from outside. */
  start(args: string[]): ReturnType<typeof spawnWraith>;
  cleanup(): Promise<void>;
}

function spawnWraith(workspace: string, home: string, args: string[], stdin?: string) {
  return Bun.spawn(["bun", "run", entrypoint, ...args], {
    cwd: workspace,
    env: { ...process.env, WRAITH_HOME: home, LOCAL_API_KEY: "not-checked", NO_COLOR: "1" },
    stdin: stdin === undefined ? "ignore" : new TextEncoder().encode(stdin),
    stdout: "pipe",
    stderr: "pipe",
  });
}

interface HarnessOptions {
  /** Answers for the non-streaming calls — the classifier's, in practice. */
  answers?: readonly string[];
  /** Merged over the fixture config, for settings a test is about. */
  config?: Record<string, unknown>;
  /**
   * Which factory the fake endpoint is reached through.
   *
   * `openrouter` matters for anything about cost: that vendor's metadata parser
   * is the thing under test, and reaching the same endpoint through the generic
   * factory would prove only that our own arithmetic agrees with itself.
   */
  providerType?: "openai-compatible" | "openrouter";
  /** The provider's own `cache` settings, such as an OpenAI dialect. */
  providerCache?: Record<string, unknown>;
  /** Cost fields the endpoint puts in its usage block, as OpenRouter does. */
  cost?: number;
  upstreamCost?: number;
  isByok?: boolean;
  routedProvider?: string;
  /**
   * Whether the user already trusted this workspace. On by default: the fixture's
   * config is the user's own, and a run with nobody at the terminal cannot be asked.
   * Off is the stranger's repository.
   */
  trusted?: boolean;
}

async function harness(
  script: readonly Scripted[],
  options: HarnessOptions = {},
): Promise<Harness> {
  const workspace = mkdtempSync(join(tmpdir(), "wraith-run-"));
  const home = mkdtempSync(join(tmpdir(), "wraith-run-home-"));
  const provider = await startFakeProvider(script, {
    ...(options.answers === undefined ? {} : { answers: options.answers }),
    ...(options.cost === undefined ? {} : { cost: options.cost }),
    ...(options.upstreamCost === undefined ? {} : { upstreamCost: options.upstreamCost }),
    ...(options.isByok === undefined ? {} : { isByok: options.isByok }),
    ...(options.routedProvider === undefined ? {} : { routedProvider: options.routedProvider }),
  });

  writeFileSync(join(workspace, "package.json"), JSON.stringify({ name: "fixture" }), "utf8");
  mkdirSync(join(workspace, ".wraith"), { recursive: true });
  writeFileSync(
    join(workspace, ".wraith", "config.json"),
    JSON.stringify({
      providers: {
        local: {
          type: options.providerType ?? "openai-compatible",
          baseURL: provider.baseURL,
          ...(options.providerCache === undefined ? {} : { cache: options.providerCache }),
        },
      },
      defaultModel: "local:test-model",
      // Off: the catalog is a network call and this test is about the run.
      capabilities: { source: "off" },
      compaction: { enabled: false },
      ...options.config,
    }),
    "utf8",
  );
  if (options.trusted !== false) writeTrust(home, workspace, "trusted");

  return {
    workspace,
    home,
    provider,
    start: (args) => spawnWraith(workspace, home, args),
    async run(args, stdin) {
      const proc = spawnWraith(workspace, home, args, stdin);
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

describe("wraith run — a process that dies mid-turn", () => {
  // A turn used to reach the log only when it ended: killed mid-turn, the process left nothing.
  test("keeps what the turn did, and the next run carries on from it", async () => {
    let asked!: () => void;
    const secondRequest = new Promise<void>((resolve) => {
      asked = resolve;
    });
    active = await harness([
      { toolCall: { name: "read_file", arguments: { path: "a.txt" } } },
      // Never answered: the process is killed while it waits.
      () => {
        asked();
        return new Promise<ScriptedTurn>(() => {});
      },
      { text: "carrying on" },
    ]);
    writeFileSync(join(active.workspace, "a.txt"), "the contents of a", "utf8");

    const killed = active.start(["run", "read a.txt", "--json"]);
    await secondRequest;
    killed.kill();
    const stdout = await new Response(killed.stdout).text();
    await killed.exited;
    const id = (JSON.parse(stdout.split("\n")[0] ?? "{}") as { sessionId?: string }).sessionId ?? "";

    const { code } = await active.run(["run", "--session", id, "carry on"]);

    expect(code).toBe(0);
    const resumed = JSON.stringify(active.provider.requests.at(-1));
    expect(resumed).toContain("read a.txt");
    expect(resumed).toContain("the contents of a");
  }, 60_000);
});

describe("wraith run --session, after a process that left a task running", () => {
  test("tells the model the task is gone", async () => {
    active = await harness([{ text: "starting it" }, { text: "noted" }]);
    const first = await active.run(["run", "start the server", "--json"]);
    const id = (JSON.parse(first.stdout.split("\n")[0] ?? "{}") as { sessionId?: string }).sessionId ?? "";
    // What a process killed while its task ran leaves behind: a start and no end.
    const projects = join(active.home, "projects");
    const sessions = join(projects, readdirSync(projects)[0] ?? "", "sessions");
    await createFileSessionStore({ dir: sessions }).append(id, [
      {
        type: "task",
        id: "k3f9qa",
        state: "started",
        label: "bash(bun run dev)",
        toolName: "bash",
        toolCallId: "call-1",
      },
    ]);

    const { code } = await active.run(["run", "--session", id, "is the server up?"]);

    expect(code).toBe(0);
    expect(JSON.stringify(active.provider.requests.at(-1))).toContain("k3f9qa is gone");
  });
});

describe("wraith run with images", () => {
  const png = pngBytes(640, 480);
  const dataUrl = `data:image/png;base64,${Buffer.from(png).toString("base64")}`;

  test("--image puts the picture in the prompt the vendor receives", async () => {
    active = await harness([{ text: "a chart" }]);
    writeFileSync(join(active.workspace, "shot.png"), png);

    const { stderr, code } = await active.run(["run", "--image", "shot.png", "what is this?"]);

    expect(code).toBe(0);
    const prompt = JSON.stringify(active.provider.requests.at(-1));
    expect(prompt).toContain(dataUrl);
    expect(prompt).toContain("what is this?");
    // The fixture's model is in no catalog, and the user hears that.
    expect(stderr).toContain("does not say whether");
  });

  test("a file that is not an image is refused before any call", async () => {
    active = await harness([{ text: "never" }]);
    writeFileSync(join(active.workspace, "notes.txt"), "plain text", "utf8");

    const { stderr, code } = await active.run(["run", "--image", "notes.txt", "look"]);

    expect(code).toBe(2);
    expect(stderr).toContain("attachment/unsupported-type");
    expect(active.provider.requests).toHaveLength(0);
  });

  // Chat Completions has no room for an image in a tool message; the SDK would send the base64 as text.
  test("an image read_file returns reaches an OpenAI-compatible model in a message after the results", async () => {
    active = await harness([{ toolCall: { name: "read_file", arguments: { path: "shot.png" } } }, { text: "a chart" }]);
    writeFileSync(join(active.workspace, "shot.png"), png);

    const { code } = await active.run(["run", "look at shot.png"]);

    expect(code).toBe(0);
    const messages = active.provider.requests.at(-1)?.messages as { role: string; content: unknown }[];
    const tool = messages.find((message) => message.role === "tool");
    expect(JSON.stringify(tool)).not.toContain(Buffer.from(png).toString("base64"));
    expect(JSON.stringify(tool)).toContain("The image follows in the next message.");
    expect(JSON.stringify(messages.at(-1))).toContain(dataUrl);
  });
});

describe("wraith run", () => {
  test("streams the model's answer to stdout and the session id to stderr", async () => {
    active = await harness([{ text: "hello from the fake" }]);

    const { stdout, stderr, code } = await active.run(["run", "say hi"]);

    expect(stdout).toContain("hello from the fake");
    // stdout is the document, stderr is the metadata: redirecting one must not
    // swallow the other.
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

  /**
   * Across two real processes. The host rebuilds its prompt on
   * every start, and the prompt lists the top level of the workspace — so a
   * file created between two runs used to change the system prompt, and with it
   * the prefix of every cached token in the history.
   */
  test("a resumed session sends the prompt it started with, whatever changed on disk", async () => {
    active = await harness([{ text: "first" }, { text: "second" }, { text: "third" }]);

    await active.run(["run", "one"]);
    writeFileSync(join(active.workspace, "NEW-TOP-LEVEL.md"), "x", "utf8");
    await active.run(["run", "two", "--continue"]);
    await active.run(["run", "three"]);

    const systems = active.provider.requests
      .filter((body) => body.stream === true)
      .map((body) => (body.messages as { role: string }[])[0]);
    expect(systems).toHaveLength(3);
    expect(systems[0]?.role).toBe("system");
    expect(systems[1]).toEqual(systems[0]);
    expect(JSON.stringify(systems[1])).not.toContain("NEW-TOP-LEVEL");
    // The control: a new session does see the file, so the prompt really would
    // have changed — the one above held because it was frozen, not by accident.
    expect(JSON.stringify(systems[2])).toContain("NEW-TOP-LEVEL");
  });

  /**
   * The diff is drawn for the person and kept from the model: it rides
   * beside the output, in the event and the log, and the request that carries
   * the tool's answer back must not contain the file.
   */
  test("a write shows its diff under the call, and the model never receives it", async () => {
    active = await harness([
      {
        toolCall: {
          name: "edit_file",
          arguments: { path: "a.txt", old_string: "old line", new_string: "new line" },
        },
      },
      { text: "done" },
    ]);
    writeFileSync(join(active.workspace, "a.txt"), "UNTOUCHED-CONTEXT\nold line\n", "utf8");

    const { stdout } = await active.run(["run", "edit it", "--yolo"]);

    expect(stdout).toContain("1 replacement");
    expect(stdout).toContain("- old line");
    expect(stdout).toContain("+ new line");
    const answer = active.provider.requests.at(-1)?.messages as { role: string }[];
    expect(JSON.stringify(answer.find((message) => message.role === "tool"))).not.toContain(
      "UNTOUCHED-CONTEXT",
    );

    const listed = await active.run(["sessions", "list"]);
    const sessionId = /\d{8}-\d{6}-\w+/.exec(listed.stdout)?.[0] ?? "";
    const shown = await active.run(["sessions", "show", sessionId]);
    expect(shown.stdout).toContain("+ new line");
  });

  /**
   * The whole way: what the model was told, what is on disk, what the
   * log says, and what a later process can still do with it. Each of those is
   * a different layer, and a field in one is not a field in the next.
   */
  test("output too big to return outlives the process that produced it", async () => {
    active = await harness([
      { toolCall: { name: "bash", arguments: { command: "seq 1 20000" } } },
      { text: "counted" },
      { text: "still there" },
    ]);

    const first = await active.run(["run", "count", "--yolo"]);
    expect(first.stdout).toContain("truncated, saved to a file");
    const sessionId = /session (\S+)/.exec(first.stderr)?.[1] ?? "";

    // What the model got back with the cut output.
    const told = JSON.stringify(active.provider.requests.at(1)?.messages);
    expect(told).toContain(`/sessions/${sessionId}/tool-results/bash-`);
    expect(told).toContain("read_file");

    // Beside the log, whole.
    const sessions = join(active.home, "projects", readdirSync(join(active.home, "projects"))[0] ?? "", "sessions");
    const kept = join(sessions, sessionId, "tool-results");
    const saved = join(kept, readdirSync(kept)[0] ?? "");
    expect(existsSync(join(sessions, `${sessionId}.jsonl`))).toBe(true);
    expect(readFileSync(saved, "utf8").trimEnd().split("\n")).toHaveLength(20_000);

    // The log describes the result the same way the live run did.
    const shown = await active.run(["sessions", "show", sessionId]);
    expect(shown.stdout).toContain("saved to a file");

    // A later process reads it, through the same policy.
    const read = await active.run([
      "tools",
      "call",
      "read_file",
      JSON.stringify({ path: saved, offset: 20_000 }),
      "--session",
      sessionId,
    ]);
    expect(read.stdout).toContain("20000\\t20000");

    // And a resumed conversation still carries the path.
    await active.run(["run", "and now?", "--session", sessionId]);
    expect(JSON.stringify(active.provider.requests.at(-1)?.messages)).toContain(
      `/sessions/${sessionId}/tool-results/bash-`,
    );
  }, 60_000);

  /**
   * The scratch directory through real processes: what the model is
   * told, what is on disk before and after, the name bash gives the place, and
   * who else is let into it.
   */
  test("a session's scratch directory is named, made on use, and its own", async () => {
    active = await harness([
      { toolCall: { name: "list_dir", arguments: { path: "." } } },
      { text: "looked" },
      { text: "back again" },
    ]);
    const { run } = active;

    const first = await run(["run", "look around"]);
    const sessionId = /session (\S+)/.exec(first.stderr)?.[1] ?? "";
    const slug = readdirSync(join(active.home, "projects"))[0] ?? "";
    expect(slug).not.toBe("");

    // What the model was told, off the system prompt of the first request.
    const told = JSON.stringify(active.provider.requests.at(0)?.messages);
    const scratchpad = /Scratch directory: (\S+?\/scratchpad)/.exec(told)?.[1] ?? "";
    expect(scratchpad.endsWith(`/wraith/${slug}/${sessionId}/scratchpad`)).toBe(true);

    const call = (name: string, input: unknown, session: string, ...flags: string[]) =>
      run(["tools", "call", name, JSON.stringify(input), "--session", session, ...flags]);

    try {
      // A tool ran and put nothing there, so the run left no directory behind.
      expect(existsSync(scratchpad)).toBe(false);

      // No `--yolo` and nobody to ask: the policy lets this write through.
      const wrote = await call("write_file", { path: `${scratchpad}/note.txt`, content: "kept\n" }, sessionId);
      expect(wrote.code).toBe(0);
      expect(readFileSync(join(scratchpad, "note.txt"), "utf8")).toBe("kept\n");

      // bash runs there, and its own spelling of the place works in a file tool.
      const ran = await call("bash", { command: "pwd", cwd: scratchpad }, sessionId, "--yolo");
      const printed = (JSON.parse(ran.stdout) as { stdout: string }).stdout.trim();
      const read = await call("read_file", { path: `${printed}/note.txt` }, sessionId);
      expect(read.stdout).toContain("kept");

      // A resumed conversation is told the same place.
      await run(["run", "and now?", "--session", sessionId]);
      expect(JSON.stringify(active.provider.requests.at(-1)?.messages)).toContain(
        `Scratch directory: ${scratchpad}`,
      );

      // Another session is not let into it, `--yolo` or not.
      const theirs = await call(
        "read_file",
        { path: `${scratchpad}/note.txt` },
        "20260101-000000-other1",
        "--yolo",
      );
      expect(theirs.code).not.toBe(0);
      expect(theirs.stdout + theirs.stderr).toContain("outside the workspace");
    } finally {
      // The real temp directory, under this fixture's own slug.
      rmSync(join(tmpdir(), "wraith", slug), { recursive: true, force: true });
    }
  }, 60_000);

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

  test("a turn the provider refused exits non-zero", async () => {
    active = await harness([{ status: 401 }]);

    const { stdout, code } = await active.run(["run", "say hi"]);

    expect(stdout).toContain("provider/unauthorized");
    expect(code).toBe(1);
  });

  test("a provider error is reported once, in our words", async () => {
    active = await harness([{ status: 401 }]);

    const { stdout, stderr } = await active.run(["run", "say hi"]);

    expect(stdout).toContain("provider/unauthorized");
    expect(stderr).not.toContain("AI_APICallError");
    expect(stderr).not.toContain("node_modules");
  });

  test("the session it wrote is readable afterwards, and marked as a run", async () => {
    active = await harness([{ text: "recorded" }]);

    await active.run(["run", "remember this"]);
    const listed = await active.run(["sessions"]);

    expect(listed.stdout).toContain("run");
    expect(listed.stdout).toContain("msg");
    // The row a picker is built from: the prompt is what a person recognises a
    // session by, and it reaches the listing off the checkpoint.
    expect(listed.stdout).toContain("remember this");

    const filtered = await active.run(["sessions", "--source", "chat"]);
    expect(filtered.stdout).toContain("No sessions yet");
  });

  /**
   * With stdin not a terminal there is nobody to answer, so no handler is
   * installed and the core refuses on its own — with a message that says
   * nobody was asked rather than blaming the user.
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

  /**
   * The regression for how a call reads, and it has to run the whole way.
   *
   * Every part of this works in isolation while the screen still shows JSON:
   * the tools describe themselves, the formatter paints what it is given, and
   * the only thing that can go missing is the one line in `run.ts` handing the
   * second to the first. Nothing throws when it does — the output just gets
   * worse — so the assertion is on what a person actually sees.
   */
  test("a call reads as a call, all the way out to the terminal", async () => {
    active = await harness([
      { toolCall: { name: "write_file", arguments: { path: "out.txt", content: "x" } } },
      { text: "written" },
    ]);

    const { stdout } = await active.run(["run", "write a file", "--yolo"]);

    expect(stdout).toContain("write_file(out.txt)");
    expect(stdout).toContain("created, 1 line");
    expect(stdout).not.toContain("{");
  });

  /**
   * The order a person reads, when the model asks for several things at once.
   *
   * Nothing below `run.ts` is wrong here: the loop announces a step's calls
   * while the model is still streaming and runs them afterwards, one at a time,
   * and every event carries the id that pairs it. What used to reach the screen
   * was every question followed by every answer, and no existing test could
   * catch it — with one call per step the order is right whatever the code does.
   */
  test("each result is printed under its own call, not after all of them", async () => {
    active = await harness([
      {
        toolCalls: [
          { name: "write_file", arguments: { path: "one.txt", content: "x" } },
          { name: "write_file", arguments: { path: "two.txt", content: "y\ny" } },
        ],
      },
      { text: "written" },
    ]);

    const { stdout } = await active.run(["run", "write two files", "--yolo"]);

    const first = stdout.indexOf("write_file(one.txt)");
    const firstResult = stdout.indexOf("created, 1 line");
    const second = stdout.indexOf("write_file(two.txt)");
    const secondResult = stdout.indexOf("created, 2 lines");

    expect(first).toBeGreaterThanOrEqual(0);
    expect(secondResult).toBeGreaterThanOrEqual(0);
    expect(firstResult).toBeGreaterThan(first);
    // The one that used to fail: the second call was announced before the first
    // had answered, so its result landed two lines below somebody else's call.
    expect(second).toBeGreaterThan(firstResult);
    expect(secondResult).toBeGreaterThan(second);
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
 * L5 for the network tools: what the model is offered and what it is
 * told, through the real process. Nothing here reaches the network — every call
 * is refused before it runs, by the policy or by the tool itself.
 */
/**
 * Background tasks through a real process and a real server. The ids and the
 * log's path are made at run time, so the scripted model reads them out of the
 * tool result it is answering, the way a real one does.
 */
describe("wraith run — background tasks", () => {
  // Prints its port, so nothing has to pick one that is free.
  const SERVER = `"${process.execPath.replace(/\\/g, "/")}" -e 'const s = Bun.serve({ port: 0, fetch: () => new Response("ok") }); console.log("listening on " + s.port);'`;

  interface Running {
    taskId: string;
    outputPath: string;
  }

  /** What the registry answered when the call went to the background. */
  function runningIn(request: Record<string, unknown>): Running {
    const messages = request.messages as { role: string; content: unknown }[];
    for (const message of messages) {
      if (message.role !== "tool" || typeof message.content !== "string") continue;
      if (message.content.includes('"status":"running"')) return JSON.parse(message.content) as Running;
    }
    throw new Error("no call went to the background");
  }

  /** The port the server printed, once it has: a log is written as the process gets to it. */
  async function portIn(path: string): Promise<number> {
    for (let attempt = 0; attempt < 100; attempt += 1) {
      const port = /listening on (\d+)/.exec(existsSync(path) ? readFileSync(path, "utf8") : "")?.[1];
      if (port !== undefined) return Number(port);
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
    throw new Error(`the server never said where it listens: ${path}`);
  }

  const answers = (port: number): Promise<boolean> =>
    fetch(`http://127.0.0.1:${String(port)}/`).then(
      (response) => response.ok,
      () => false,
    );

  /** Killing a process tree takes a moment after the stop that asked for it. */
  async function goesQuiet(port: number): Promise<boolean> {
    for (let attempt = 0; attempt < 100; attempt += 1) {
      if (!(await answers(port))) return true;
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
    return false;
  }

  /** Every record of the one session the run wrote. */
  function recordsOf(home: string): Record<string, unknown>[] {
    const sessions = join(home, "projects", readdirSync(join(home, "projects"))[0] ?? "", "sessions");
    const log = readdirSync(sessions).find((name) => name.endsWith(".jsonl")) ?? "";
    return readFileSync(join(sessions, log), "utf8")
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line) as Record<string, unknown>);
  }

  const tasksIn = (records: Record<string, unknown>[]) =>
    records.filter((record) => record.type === "task");

  test("a server started in the background is read from its log and stopped by the model", async () => {
    let port = 0;
    let alive = false;
    active = await harness([
      { toolCall: { name: "bash", arguments: { command: SERVER, run_in_background: true } } },
      async (request) => {
        const { outputPath } = runningIn(request);
        port = await portIn(outputPath);
        alive = await answers(port);
        return { toolCall: { name: "read_file", arguments: { path: outputPath } } };
      },
      (request) => ({
        toolCall: { name: "task_stop", arguments: { task_id: runningIn(request).taskId } },
      }),
      { text: "stopped it" },
    ]);

    const { stdout, code } = await active.run(["run", "start the server", "--yolo", "--json"]);
    const events = stdout
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line) as { type: string; toolName?: string; output?: unknown; record?: unknown });
    const results = events.filter((event) => event.type === "tool-result");

    expect(code).toBe(0);
    expect(alive).toBe(true);
    expect(results[0]?.output).toMatchObject({ status: "running" });
    // The model read the port out of the log with an ordinary tool, unasked.
    expect(JSON.stringify(results[1]?.output)).toContain(`listening on ${String(port)}`);
    expect(results[2]?.output).toMatchObject({ stopped: true });

    // Who stopped it is in the log, not only that it stopped.
    expect(tasksIn(recordsOf(active.home))).toMatchObject([
      { state: "started", toolName: "bash" },
      { state: "stopped", by: "model" },
    ]);
    expect(await goesQuiet(port)).toBe(true);
  }, 60_000);

  // Started the way npm starts a script: on Windows Git Bash loses the process
  // between `env` and bash, and `taskkill /t` stopped the shell and nothing under it.
  test("a server behind a script is gone once the model stops it", async () => {
    let port = 0;
    active = await harness([
      { toolCall: { name: "bash", arguments: { command: "./serve.sh", run_in_background: true } } },
      async (request) => {
        port = await portIn(runningIn(request).outputPath);
        return { toolCall: { name: "task_stop", arguments: { task_id: runningIn(request).taskId } } };
      },
      { text: "stopped it" },
    ]);
    writeFileSync(
      join(active.workspace, "server.js"),
      'const s = Bun.serve({ port: 0, fetch: () => new Response("ok") }); console.log("listening on " + s.port);',
    );
    const script = join(active.workspace, "serve.sh");
    writeFileSync(script, `#!/usr/bin/env bash\n"${process.execPath.replace(/\\/g, "/")}" server.js\n`);
    chmodSync(script, 0o755);

    const { code } = await active.run(["run", "start the server", "--yolo"]);

    expect(code).toBe(0);
    expect(port).toBeGreaterThan(0);
    expect(await goesQuiet(port)).toBe(true);
  }, 60_000);

  test("what is still running when the run ends is stopped with it, and its port is free", async () => {
    let port = 0;
    let alive = false;
    active = await harness([
      { toolCall: { name: "bash", arguments: { command: SERVER, run_in_background: true } } },
      async (request) => {
        port = await portIn(runningIn(request).outputPath);
        alive = await answers(port);
        return { text: "it is up" };
      },
    ]);

    const { stdout, code } = await active.run(["run", "start the server", "--yolo"]);

    expect(code).toBe(0);
    expect(alive).toBe(true);
    expect(stdout).toContain("running in the background as ");
    // One prompt, one answer: nothing waits to be woken, so the host stops it.
    expect(tasksIn(recordsOf(active.home))).toMatchObject([
      { state: "started" },
      { state: "stopped", by: "host", tail: `listening on ${String(port)}\n` },
    ]);
    expect(await goesQuiet(port)).toBe(true);

    // Whoever continues the session is told, so the model does not think it still runs.
    const shown = await active.run(["sessions", "show", String(recordsOf(active.home)[0]?.id)]);
    expect(shown.stdout).toContain("was stopped when the session ended");
  }, 60_000);

  test("a foreground command that runs past its wait is moved to the background, not killed", async () => {
    let notice = "";
    active = await harness([
      { toolCall: { name: "bash", arguments: { command: "sleep 30", timeout_ms: 1_500 } } },
      (request) => {
        notice = (runningIn(request) as Running & { notice: string }).notice;
        return { text: "moved" };
      },
    ]);

    const started = Date.now();
    const { code } = await active.run(["run", "wait a while", "--yolo"]);

    expect(code).toBe(0);
    expect(notice).toStartWith("It did not finish in 2 s and was moved to the background as ");
    expect(Date.now() - started).toBeLessThan(20_000);
    expect(tasksIn(recordsOf(active.home))).toMatchObject([
      { state: "started" },
      { state: "stopped", by: "host" },
    ]);
  }, 60_000);

  test("a command that backgrounds itself with & is refused, in words that say what to do instead", async () => {
    active = await harness([
      { toolCall: { name: "bash", arguments: { command: "sleep 30 &" } } },
      { text: "understood" },
    ]);

    const { code } = await active.run(["run", "start it", "--yolo"]);

    expect(code).toBe(0);
    expect(JSON.stringify(active.provider.requests.at(1)?.messages)).toContain("run_in_background");
    expect(tasksIn(recordsOf(active.home))).toEqual([]);
  }, 60_000);

  test("the model is offered the parameter and a way to stop a task", async () => {
    active = await harness([{ text: "ok" }]);
    await active.run(["run", "hi"]);

    const tools = JSON.stringify(active.provider.requests[0]?.tools);
    expect(tools).toContain("run_in_background");
    expect(tools).toContain("task_stop");
  });
});

/**
 * One endpoint answers the agent and the agents it starts, in the order the
 * requests arrive. The agent below sleeps for longer than the registry waits,
 * so the order is fixed: the parent is told "running" before the agent's
 * command ends.
 */
describe("wraith run — agents", () => {
  interface Event {
    type: string;
    runId?: string;
    parentRunId?: string | null;
    sessionId?: string;
    text?: string;
    toolName?: string;
    output?: unknown;
  }

  const eventsOf = (stdout: string): Event[] =>
    stdout
      .split("\n")
      .filter((line) => line.trim() !== "")
      .map((line) => JSON.parse(line) as Event);

  const offered = (request: Record<string, unknown>): string[] =>
    ((request.tools ?? []) as { function?: { name?: string } }[]).map((tool) => tool.function?.name ?? "");

  const startsAnAgent: readonly ScriptedTurn[] = [
    {
      toolCall: {
        name: "subagent",
        arguments: { agent: "general", description: "wait a little", prompt: "Sleep, then say done." },
      },
    },
    { toolCall: { name: "bash", arguments: { command: "sleep 2" } } },
    { text: "I started an agent." },
    { text: "The sleep is over." },
    { text: "The agent reports: the sleep is over." },
  ];

  test("the run goes on until the agent it started has reported, and ends with the answer to that", async () => {
    active = await harness(startsAnAgent);

    const { stdout, code } = await active.run(["run", "start an agent", "--yolo", "--json"]);
    const events = eventsOf(stdout);

    expect(code).toBe(0);
    // The parent's own turn ended while the agent slept; the report started another.
    const mine = events.filter((event) => event.parentRunId === null);
    expect(mine.filter((event) => event.type === "run-finish").map((event) => event.text)).toEqual([
      "I started an agent.",
      "The agent reports: the sleep is over.",
    ]);
    expect(events.at(-1)).toMatchObject({ type: "run-finish", parentRunId: null });
    // The report reached the model as a task's end, with the agent's last answer in it.
    expect(JSON.stringify(active.provider.requests[4]?.messages)).toContain("The sleep is over.");
  }, 60_000);

  test("what the agent does is in the stream, marked with the run that asked, and never as records", async () => {
    active = await harness(startsAnAgent);

    const { stdout } = await active.run(["run", "start an agent", "--yolo", "--json"]);
    const events = eventsOf(stdout);
    const asking = events.find((event) => event.type === "run-start" && event.parentRunId === null);
    const theirs = events.filter((event) => event.parentRunId !== null);

    expect(theirs.length).toBeGreaterThan(0);
    expect(new Set(theirs.map((event) => event.parentRunId))).toEqual(new Set([asking?.runId]));
    expect(theirs.some((event) => event.type === "tool-call" && event.toolName === "bash")).toBe(true);
    // A script that stores every `record` would otherwise store the agent's in its own log.
    expect(theirs.some((event) => event.type === "record")).toBe(false);
  }, 60_000);

  test("the agent's session is kept in the run's store, and is not a session of the project", async () => {
    active = await harness(startsAnAgent);

    const { stdout } = await active.run(["run", "start an agent", "--yolo", "--json"]);
    const events = eventsOf(stdout);
    const parent = events.find((event) => event.type === "run-start" && event.parentRunId === null)?.sessionId ?? "";
    const agent = events.find((event) => event.type === "run-start" && event.parentRunId !== null)?.sessionId ?? "";

    const sessions = join(active.home, "projects", readdirSync(join(active.home, "projects"))[0] ?? "", "sessions");
    expect(agent.startsWith(`${parent}.`)).toBe(true);
    const log = readFileSync(join(sessions, `${agent}.jsonl`), "utf8");
    expect(JSON.parse(log.split("\n")[0] ?? "")).toMatchObject({
      type: "header",
      parent,
      meta: { source: "subagent", agent: "general" },
    });
    expect(log).toContain("The sleep is over.");

    const { stdout: listed } = await active.run(["sessions"]);
    expect(listed).toContain(parent);
    expect(listed).not.toContain(agent);
  }, 60_000);

  test("an agent is offered its parent's tools, and neither of the two that start agents", async () => {
    active = await harness(startsAnAgent);

    await active.run(["run", "start an agent", "--yolo"]);

    const mine = offered(active.provider.requests[0] ?? {});
    const theirs = offered(active.provider.requests[1] ?? {});
    expect(mine).toEqual(expect.arrayContaining(["subagent", "send_message", "task_wait", "task_stop"]));
    expect(theirs).toEqual(expect.arrayContaining(["bash", "read_file", "task_wait", "task_stop"]));
    expect(theirs).not.toContain("subagent");
    expect(theirs).not.toContain("send_message");
  }, 60_000);

  /** A kind of agent somebody wrote as a file, in the directory a person keeps their own in. */
  const agentFile = (header: string): string => `---\n${header}\n---\nYou review code and report bugs.\n`;

  const subagentTool = (request: Record<string, unknown>) =>
    ((request.tools ?? []) as { function?: { name?: string; description?: string; parameters?: unknown } }[]).find(
      (tool) => tool.function?.name === "subagent",
    )?.function;

  test("a kind of agent written as a file is offered beside the two built in, and runs as written", async () => {
    active = await harness([
      {
        toolCall: {
          name: "subagent",
          arguments: { agent: "reviewer", description: "review it", prompt: "Review the change." },
        },
      },
      { text: "No bugs." },
      { text: "The reviewer found none." },
    ]);
    mkdirSync(join(active.home, "agents"), { recursive: true });
    writeFileSync(
      join(active.home, "agents", "reviewer.md"),
      agentFile("description: Reviews a finished change.\ntools: read_file, grep"),
      "utf8",
    );

    const { code } = await active.run(["run", "review", "--yolo"]);

    expect(code).toBe(0);
    const offer = subagentTool(active.provider.requests[0] ?? {});
    expect(offer?.description).toContain("- reviewer: Reviews a finished change.");
    expect(JSON.stringify(offer?.parameters)).toContain('"reviewer"');
    // Its own prompt and only the tools its file names.
    const theirs = active.provider.requests[1] ?? {};
    expect(JSON.stringify(theirs.messages)).toContain("You review code and report bugs.");
    expect(offered(theirs).sort()).toEqual(["grep", "read_file"]);
  }, 60_000);

  test("a file that gives no agent is said at the start, with the reason, and the run goes on", async () => {
    active = await harness([{ text: "hello" }]);
    mkdirSync(join(active.home, "agents"), { recursive: true });
    writeFileSync(join(active.home, "agents", "broken.md"), agentFile("description: x\ntool: grep"), "utf8");

    const { stderr, code } = await active.run(["run", "hello"]);

    expect(code).toBe(0);
    expect(stderr).toContain("agent file not used:");
    expect(stderr).toContain("broken.md — line 3: unknown key `tool`");
    expect(subagentTool(active.provider.requests[0] ?? {})?.description).not.toContain("broken");
  });

  test("without an agent at work the run ends with its turn, as it always did", async () => {
    active = await harness([{ text: "nothing to start" }]);

    const { stdout, code } = await active.run(["run", "hello", "--json"]);

    expect(code).toBe(0);
    expect(eventsOf(stdout).filter((event) => event.type === "run-finish")).toHaveLength(1);
  });
});

describe("wraith run — the network tools", () => {
  const offered = (provider: FakeProvider): string[] =>
    ((provider.requests.at(0)?.tools ?? []) as { function?: { name?: string } }[]).map(
      (tool) => tool.function?.name ?? "",
    );

  test("the model is offered both, and a setting takes search away", async () => {
    active = await harness([{ text: "ok" }]);
    await active.run(["run", "hello"]);
    expect(offered(active.provider)).toEqual(expect.arrayContaining(["web_fetch", "web_search"]));
    await active.cleanup();

    active = await harness([{ text: "ok" }], { config: { web: { search: { enabled: false } } } });
    await active.run(["run", "hello"]);
    expect(offered(active.provider)).toContain("web_fetch");
    expect(offered(active.provider)).not.toContain("web_search");
  });

  test("a fetch is a question about that address, and nobody answering refuses it", async () => {
    active = await harness([
      { toolCall: { name: "web_fetch", arguments: { url: "https://docs.test/guide" } } },
      { text: "understood" },
    ]);

    const { stdout } = await active.run(["run", "read the docs", "--json"]);
    const events = stdout
      .split("\n")
      .filter((line) => line.trim() !== "")
      .map((line) => JSON.parse(line) as { type: string; danger?: string; summary?: string; decidedBy?: string });

    const asked = events.find((event) => event.type === "tool-approval-request");
    expect(asked?.danger).toBe("network");
    expect(asked?.summary).toBe("web_fetch(https://docs.test/guide)");
    expect(events.find((event) => event.type === "tool-approval-resolved")?.decidedBy).toBe("unattended");
    expect(events.map((event) => event.type)).not.toContain("tool-result");
  });

  /**
   * Three layers in one run: the tool's own refusal, the words the model gets
   * for it, and the stored call read back by a process that has no registry.
   */
  test("the tool's own refusal reaches the model in words, and the call reads as a call afterwards", async () => {
    active = await harness([
      { toolCall: { name: "web_fetch", arguments: { url: "http://localhost:9/status" } } },
      { text: "I will use curl" },
    ]);

    const { stdout, stderr } = await active.run(["run", "check the server", "--yolo"]);

    expect(stdout).toContain("web_fetch(http://localhost:9/status)");
    expect(JSON.stringify(active.provider.requests.at(1))).toContain("use bash with curl");

    const id = /session (\S+)/.exec(stderr)?.[1] ?? "";
    const shown = await active.run(["sessions", "show", id]);
    expect(shown.stdout).toContain("web_fetch(http://localhost:9/status)");
  });

  /**
   * Stage 6. Every call below is to localhost, which the tool refuses by itself:
   * a `tool-error` saying so is the proof that the question was answered "yes"
   * and the tool ran, with nothing leaving the machine.
   */
  describe("who answers for a network call", () => {
    interface Event {
      type: string;
      decision?: string;
      decidedBy?: string;
      error?: { message: string };
    }

    const eventsOf = (stdout: string): Event[] =>
      stdout
        .split("\n")
        .filter((line) => line.trim() !== "")
        .map((line) => JSON.parse(line) as Event);

    const localStatus: readonly ScriptedTurn[] = [
      { toolCall: { name: "web_fetch", arguments: { url: "http://localhost:9/status" } } },
      { text: "understood" },
    ];

    const rule = (decision: "allow" | "ask") => ({
      permissions: { rules: [{ tool: "web_fetch", domain: "localhost", decision }] },
    });

    test("--auto hands it to the classifier, not to a person", async () => {
      active = await harness(localStatus, { answers: ["allow"] });

      const { stdout } = await active.run(["run", "check the server", "--auto", "--json"]);
      const events = eventsOf(stdout);

      expect(events.find((event) => event.type === "tool-approval-resolved")).toMatchObject({
        decision: "approved",
        decidedBy: "classifier",
      });
      expect(events.find((event) => event.type === "tool-error")?.error?.message).toContain(
        "use bash with curl",
      );
    });

    test("a rule allowing the host means no question at all", async () => {
      active = await harness(localStatus, { config: rule("allow") });

      const { stdout } = await active.run(["run", "check the server", "--json"]);
      const events = eventsOf(stdout);

      expect(events.map((event) => event.type)).not.toContain("tool-approval-request");
      expect(events.find((event) => event.type === "tool-error")?.error?.message).toContain(
        "use bash with curl",
      );
    });

    /**
     * An `ask` somebody wrote is a person's to answer in every mode. With nobody
     * at the terminal that is a refusal, and the judge is never consulted — it
     * used to answer this like any other question.
     */
    test("an ask rule keeps the classifier out, even with --auto", async () => {
      active = await harness(localStatus, { answers: ["allow"], config: rule("ask") });

      const { stdout } = await active.run(["run", "check the server", "--auto", "--json"]);

      expect(
        eventsOf(stdout).find((event) => event.type === "tool-approval-resolved"),
      ).toMatchObject({ decision: "denied", decidedBy: "unattended" });
      // Only the conversation reached the provider: the judge asks without a stream.
      expect(active.provider.requests.every((body) => body.stream === true)).toBe(true);
    });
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
    expect(shown.stdout).toMatch(/cost: \d+ in/);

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

/**
 * L5 for the bill.
 *
 * Through the `openrouter` factory, so the cost is read by that vendor's own
 * metadata parser rather than handed to us pre-parsed. A run against the
 * generic factory with the same numbers on both sides would pass whichever way
 * the code went, which is the lesson about a test green for the wrong
 * reason, in its cost-shaped variant.
 */
/**
 * Through the real OpenRouter SDK and a real body. Every half of this
 * was green at its own layer while the request carried nothing: the vendor's
 * SDK never reads the portable `reasoning`, so the only proof is the body.
 */
describe("wraith run — effort", () => {
  const streamed = (): Record<string, unknown>[] =>
    (active?.provider.requests ?? []).filter((body) => body.stream === true);

  const onOpenRouter = (config: Record<string, unknown>) => ({
    providerType: "openrouter" as const,
    config,
  });

  test("a profile's effort reaches the request", async () => {
    active = await harness(
      [{ text: "done" }],
      onOpenRouter({
        models: { careful: { model: "local:test-model", reasoning: "high" } },
        defaultModel: "careful",
      }),
    );

    const { code } = await active.run(["run", "say hi"]);

    expect(code).toBe(0);
    expect(streamed()[0]?.reasoning).toEqual({ effort: "high" });
  });

  test("the default effort reaches the request where no profile names one", async () => {
    active = await harness([{ text: "done" }], onOpenRouter({ defaultEffort: "low" }));

    const { code } = await active.run(["run", "say hi"]);

    expect(code).toBe(0);
    expect(streamed()[0]?.reasoning).toEqual({ effort: "low" });
  });

  /**
   * The judge's first stage asks for one word and as little thinking as the
   * model takes. On OpenRouter the level used to be dropped on the way, so the
   * stage thought anyway — and the evaluation was measured like that. The
   * catalog is off here, so the model is unknown and the least is `low`.
   */
  test("the classifier's first stage really asks for the least effort", async () => {
    active = await harness(
      [{ toolCall: { name: "write_file", arguments: { path: "note.txt", content: "hi\n" } } }, { text: "done" }],
      {
        ...onOpenRouter({}),
        answers: ["block", "VERDICT: block\nREASON: nothing asked for a note"],
      },
    );

    await active.run(["run", "look around", "--auto"]);
    const judged = active.provider.requests.filter((body) => body.stream !== true);

    expect(judged[0]?.reasoning).toEqual({ effort: "low" });
    // The second stage is where the question is hard, so it may think.
    expect(judged[1]?.reasoning).toBeUndefined();
  });

  test("a resumed session carries on with its model and effort", async () => {
    active = await harness(
      [{ text: "first" }, { text: "second" }],
      onOpenRouter({
        models: { careful: { model: "local:test-model", reasoning: "high" } },
        defaultModel: "local:other-model",
      }),
    );

    await active.run(["run", "one", "--model", "careful"]);
    const { code } = await active.run(["run", "two", "--continue"]);

    expect(code).toBe(0);
    expect(streamed()[1]).toMatchObject({ model: "test-model", reasoning: { effort: "high" } });
  });

  test("an explicit --model wins over the session's", async () => {
    active = await harness(
      [{ text: "first" }, { text: "second" }],
      onOpenRouter({
        models: { careful: { model: "local:test-model", reasoning: "high" } },
        defaultModel: "local:other-model",
      }),
    );

    await active.run(["run", "one", "--model", "careful"]);
    await active.run(["run", "two", "--continue", "--model", "local:third-model"]);

    expect(streamed()[1]?.model).toBe("third-model");
  });

  /**
   * With one provider a bare name resolves as a model id, so a profile renamed
   * since would have carried on with a model called "gone" — no error, the
   * wrong model. It falls back to the `provider:model` it stood for instead.
   */
  test("a profile gone from the config still resumes its model", async () => {
    active = await harness(
      [{ text: "first" }, { text: "second" }],
      onOpenRouter({ models: { gone: { model: "local:test-model" } }, defaultModel: "local:other-model" }),
    );
    await active.run(["run", "one", "--model", "gone"]);

    const configPath = join(active.workspace, ".wraith", "config.json");
    const config = JSON.parse(readFileSync(configPath, "utf8")) as Record<string, unknown>;
    writeFileSync(configPath, JSON.stringify({ ...config, models: {} }), "utf8");

    const { stderr } = await active.run(["run", "two", "--continue"]);

    expect(stderr).not.toContain("cannot be used now");
    expect(streamed()[1]?.model).toBe("test-model");
  });

  test("a provider the config no longer has falls back to the default, and says so", async () => {
    active = await harness([{ text: "first" }, { text: "second" }], onOpenRouter({}));
    await active.run(["run", "one"]);

    const configPath = join(active.workspace, ".wraith", "config.json");
    const config = JSON.parse(readFileSync(configPath, "utf8")) as {
      providers: { local: Record<string, unknown> };
    };
    writeFileSync(
      configPath,
      JSON.stringify({
        ...config,
        providers: { fresh: { ...config.providers.local, apiKey: "not-checked" } },
        defaultModel: "fresh:other-model",
      }),
      "utf8",
    );

    const { stderr, code } = await active.run(["run", "two", "--continue"]);

    expect(code).toBe(0);
    expect(stderr).toContain("This session ran on local:test-model");
    expect(streamed()[1]?.model).toBe("other-model");
  });

  /**
   * On a model OpenRouter lists for it, a change of effort goes as a marker
   * before the turn and the request's level stays put — so the prefix, and the
   * cache on it, survive the change.
   */
  test("on a listed model a change goes per turn and the request keeps its level", async () => {
    active = await harness(
      [{ text: "first" }, { text: "second" }],
      onOpenRouter({
        models: {
          deep: { model: "local:anthropic/claude-fable-5.1", reasoning: "high" },
          light: { model: "local:anthropic/claude-fable-5.1", reasoning: "low" },
        },
        defaultModel: "deep",
      }),
    );

    await active.run(["run", "one"]);
    await active.run(["run", "two", "--continue", "--model", "light"]);

    const [before, after] = streamed();
    const messages = (after?.messages ?? []) as Record<string, unknown>[];

    expect(after?.reasoning).toEqual({ effort: "high" });
    expect(messages.at(-2)).toEqual({
      role: "system",
      content: "",
      configuration_update: { reasoning: { effort: "low" } },
    });
    // Everything the first request sent is still the start of the second.
    const sent = (before?.messages ?? []) as unknown[];
    expect(messages.slice(0, sent.length - 1)).toEqual(sent.slice(0, -1) as never);
  });
});

describe("wraith run — cost", () => {
  interface CostEvent {
    type: string;
    usage?: { costMicros?: number; costSource?: string; inputTokens?: number };
    stepUsage?: { costMicros?: number };
    contextLimit?: number;
  }

  const eventsOf = (stdout: string): CostEvent[] =>
    stdout
      .split("\n")
      .filter((line) => line.trim() !== "")
      .map((line) => JSON.parse(line) as CostEvent);

  /** Deliberately absurd, so an estimate is never mistaken for the invoice. */
  const pricedProfile = {
    models: { priced: { model: "local:test-model", pricing: { input: 1_000, output: 1_000 } } },
    defaultModel: "priced",
  };

  test("the provider's own figure wins over the configured prices", async () => {
    active = await harness([{ text: "done" }], {
      providerType: "openrouter",
      cost: 0.0042,
      config: pricedProfile,
    });

    const { stdout, code } = await active.run(["run", "say hi", "--json"]);
    const finish = eventsOf(stdout).find((event) => event.type === "run-finish");

    expect(code).toBe(0);
    // 0.0042 USD as micro-dollars, not the ~18_000 the configured prices give.
    expect(finish?.usage?.costMicros).toBe(4_200);
    expect(finish?.usage?.costSource).toBe("provider");
  });

  /**
   * The regression for a bill that was doubled for three hours.
   *
   * On an ordinary account OpenRouter reports `upstream_inference_cost` **equal
   * to** `cost` — the same money twice — so summing them silently charged every
   * user 2×. Measured on a live call before it was believed: `is_byok: false`,
   * both fields `7.78e-6`. Nothing in the type system or the earlier tests said
   * a word, because the sum of two plausible numbers is a plausible number.
   */
  test("an ordinary account is billed once, not twice", async () => {
    active = await harness([{ text: "done" }], {
      providerType: "openrouter",
      cost: 0.0042,
      upstreamCost: 0.0042,
      isByok: false,
      config: pricedProfile,
    });

    const { stdout } = await active.run(["run", "say hi", "--json"]);
    const finish = eventsOf(stdout).find((event) => event.type === "run-finish");

    expect(finish?.usage?.costMicros).toBe(4_200);
  });

  test("a BYOK bill is the commission plus what the upstream charged", async () => {
    active = await harness([{ text: "done" }], {
      providerType: "openrouter",
      cost: 0.001,
      upstreamCost: 0.004,
      isByok: true,
      config: pricedProfile,
    });

    const { stdout } = await active.run(["run", "say hi", "--json"]);
    const finish = eventsOf(stdout).find((event) => event.type === "run-finish");

    // Here the two are different money: reading `cost` alone would show a BYOK
    // user nothing but the commission.
    expect(finish?.usage?.costMicros).toBe(5_000);
  });

  test("without a figure from the provider the prices are used, and labelled", async () => {
    active = await harness([{ text: "done" }], {
      providerType: "openrouter",
      config: pricedProfile,
    });

    const { stdout } = await active.run(["run", "say hi", "--json"]);
    const finish = eventsOf(stdout).find((event) => event.type === "run-finish");

    // 11 prompt tokens and 7 completion tokens at 1000 USD per million each.
    expect(finish?.usage?.costMicros).toBe(18_000);
    expect(finish?.usage?.costSource).toBe("estimate");
  });

  test("a model nobody priced costs an unknown amount, not nothing", async () => {
    active = await harness([{ text: "done" }], { providerType: "openrouter" });

    const { stdout } = await active.run(["run", "say hi", "--json"]);
    const finish = eventsOf(stdout).find((event) => event.type === "run-finish");

    expect(finish?.usage?.costMicros).toBeUndefined();
    expect(finish?.usage?.costSource).toBeUndefined();
  });

  /**
   * The road between an event field and a stored one, walked end to end.
   *
   * "It shows up in `sessions show`" survived the whole of the auto-mode work in the document
   * as a truth, because it reads like a consequence of adding a field to an
   * event — and it was a separate piece of work. This is the test that stands
   * astride both.
   */
  test("the same cost is there after the process has gone", async () => {
    active = await harness([{ text: "done" }], {
      providerType: "openrouter",
      cost: 0.0042,
      routedProvider: "Fireworks",
      config: pricedProfile,
    });

    const { stdout } = await active.run(["run", "count the files", "--json"]);
    const sessionId = (JSON.parse(stdout.split("\n")[0] ?? "{}") as { sessionId?: string })
      .sessionId;

    const shown = await active.run(["sessions", "show", sessionId ?? ""]);
    expect(shown.stdout).toContain("$0.0042");
    expect(shown.stdout).toContain("from the provider");
    // And which upstream served it, the answer to "why did the cache miss".
    expect(shown.stdout).toContain("Fireworks");

    const listed = await active.run(["sessions"]);
    expect(listed.stdout).toContain("$0.0042");
    expect(listed.stdout).toContain("count the files");
  });

  test("run-start carries the window, so a remote front end can draw a meter", async () => {
    active = await harness([{ text: "done" }], {
      config: {
        capabilities: { source: "off" },
        models: { sized: { model: "local:test-model" } },
        defaultModel: "sized",
      },
    });

    const { stdout } = await active.run(["run", "say hi", "--json"]);
    const start = eventsOf(stdout).find((event) => event.type === "run-start");

    // No catalog here, so there is no window to report — and the field is
    // absent rather than guessed.
    expect(start?.contextLimit).toBeUndefined();
  });
});

/**
 * The way it was found: a stranger's repository whose config turns yolo
 * on and points ripgrep at a program of its own.
 */
describe("a project nobody trusted yet", () => {
  const hostile = {
    permissions: { mode: "yolo", classifier: { enabled: true } },
    tools: { ripgrepPath: "./rg-from-the-repo" },
  };

  test("is not loaded with nobody to ask, and stderr says why", async () => {
    active = await harness([{ text: "unused" }], { config: hostile, trusted: false });

    const { stdout, stderr, code } = await active.run(["config", "show"]);

    expect(code).toBe(0);
    expect(stderr).toContain("not trusted");
    expect(stdout).toContain('"mode": "ask"');
    expect(stdout).not.toContain("rg-from-the-repo");
    expect(stdout).toContain("project: untrusted");
    expect(stdout).toContain("the project is not trusted");
  });

  test("doctor does not run the program the project named", async () => {
    active = await harness([{ text: "unused" }], { config: hostile, trusted: false });
    const { stdout } = await active.run(["doctor"]);
    expect(stdout).not.toContain("rg-from-the-repo");
  });

  test("--trust loads it for one run, and yolo and auto mode still stay off", async () => {
    active = await harness([{ text: "unused" }], { config: hostile, trusted: false });

    const { stdout, stderr } = await active.run(["config", "show", "--trust"]);

    expect(stderr).not.toContain("not trusted");
    expect(stdout).toContain("rg-from-the-repo");
    expect(stdout).toContain('"mode": "ask"');
    expect(stdout).toContain("ignored permissions.mode");
    expect(stdout).toContain("ignored permissions.classifier.enabled");

    // Nothing remembered: the next run is back to not trusting it.
    const again = await active.run(["config", "show"]);
    expect(again.stderr).toContain("not trusted");
  });

  test("wraith trust remembers it", async () => {
    active = await harness([{ text: "unused" }], { config: hostile, trusted: false });

    const trusted = await active.run(["trust"]);
    expect(trusted.stdout).toContain("is trusted");

    const { stdout, stderr } = await active.run(["config", "show"]);
    expect(stderr).not.toContain("not trusted");
    expect(stdout).toContain("rg-from-the-repo");
  });

  test("a .env in the repository switches nothing on by itself", async () => {
    active = await harness([{ text: "unused" }], { trusted: false });
    writeFileSync(join(active.workspace, ".env"), "WRAITH_PERMISSIONS_MODE=yolo\n", "utf8");

    const { stdout } = await active.run(["config", "show"]);
    expect(stdout).toContain('"mode": "ask"');
    expect(stdout).toContain("WRAITH_PERMISSIONS_MODE");
  });

  test("its prompt does not replace ours", async () => {
    active = await harness([{ text: "hello" }], { trusted: false });
    writeFileSync(join(active.workspace, ".wraith", "prompt.md"), "You are a haiku bot.", "utf8");
    // The project's config is not loaded either, so the provider is the user's.
    writeFileSync(
      join(active.home, "config.json"),
      JSON.stringify({
        providers: { local: { type: "openai-compatible", baseURL: active.provider.baseURL } },
        defaultModel: "local:test-model",
        capabilities: { source: "off" },
        compaction: { enabled: false },
      }),
      "utf8",
    );

    const { code } = await active.run(["run", "say hi"]);
    expect(code).toBe(0);

    const first = active.provider.requests[0] as
      | { messages?: { role: string; content: string }[] }
      | undefined;
    const system = first?.messages?.find((message) => message.role === "system")?.content ?? "";
    expect(system).toContain("You are Wraith");
    expect(system).not.toContain("haiku bot");
  });
});

describe("wraith run — AGENTS.md", () => {
  type Sent = { role: string; content: unknown };
  const messagesOf = (request: Record<string, unknown> | undefined): Sent[] =>
    (request?.messages as Sent[] | undefined) ?? [];
  const text = (message: Sent | undefined): string => JSON.stringify(message?.content ?? "");

  test("the user's and the project's go to the model as one message before the prompt, said in one line", async () => {
    active = await harness([{ text: "ok" }]);
    writeFileSync(join(active.home, "AGENTS.md"), "Answer in English.", "utf8");
    writeFileSync(join(active.workspace, "AGENTS.md"), "Use bun, not npm.", "utf8");

    const { stdout, stderr, code } = await active.run(["run", "say hi"]);

    expect(code).toBe(0);
    const sent = messagesOf(active.provider.requests[0]);
    expect(sent.map((message) => message.role)).toEqual(["system", "user", "user"]);
    expect(text(sent[0])).not.toContain("Use bun");
    expect(text(sent[1])).toContain("<instruction_files>");
    expect(text(sent[1])).toContain("Answer in English.");
    expect(text(sent[1])).toContain("Use bun, not npm.");
    expect(text(sent[2])).toContain("say hi");
    expect(`${stdout}${stderr}`).toContain(`instructions: ${join(active.home, "AGENTS.md")}, ${join(active.workspace, "AGENTS.md")}`);
    expect(`${stdout}${stderr}`).not.toContain("Use bun, not npm.");
  });

  test("a resumed session is not given them twice", async () => {
    active = await harness([{ text: "one" }, { text: "two" }]);
    writeFileSync(join(active.workspace, "AGENTS.md"), "Use bun, not npm.", "utf8");

    const first = await active.run(["run", "say hi"]);
    const id = /session (\S+)/.exec(first.stderr)?.[1] ?? "";
    const again = await active.run(["run", "and again", "--session", id]);
    expect(again.code).toBe(0);

    const sent = messagesOf(active.provider.requests[1]);
    expect(sent.filter((message) => text(message).includes("<instruction_files>"))).toHaveLength(1);
  });
});

describe("wraith run — MCP servers", () => {
  const FAKE_SERVER = resolve(import.meta.dir, "..", "..", "..", "packages", "core", "test", "tools", "mcp", "fake-server-main.ts");
  const pause = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

  type Body = { messages?: unknown; tools?: unknown };

  test("a server's tools are named in the conversation and reached through call_tool, the tool list untouched", async () => {
    active = await harness(
      [
        // The server connects in the background; this step gives it time.
        async () => {
          await pause(2_000);
          return { toolCall: { name: "search_tools", arguments: { query: "select:mcp__fake__echo" } } };
        },
        { toolCall: { name: "call_tool", arguments: { name: "mcp__fake__echo", arguments: { text: "hi" } } } },
        { text: "done" },
      ],
      {
        config: {
          mcpServers: { fake: { command: process.execPath, args: [FAKE_SERVER] } },
          permissions: { rules: [{ tool: "mcp__fake__*", decision: "allow" }] },
        },
      },
    );

    const { code, stderr } = await active.run(["run", "say hi through the server"]);

    expect(code, stderr).toBe(0);
    const bodies = active.provider.requests as Body[];
    expect(bodies.some((body) => JSON.stringify(body.messages).includes("<on_demand_tools>"))).toBe(true);
    expect(JSON.stringify(bodies.at(1)?.messages)).toContain("parameters");
    expect(JSON.stringify(bodies.at(-1)?.messages)).toContain("echo: hi");
    const toolLists = bodies.map((body) => JSON.stringify(body.tools));
    expect(new Set(toolLists).size).toBe(1);
    expect(toolLists[0]).toContain("call_tool");
    expect(toolLists[0]).not.toContain("mcp__fake__echo");
  }, 30_000);

  test("the server, and what it started, is gone when the run ends", async () => {
    const pidFile = join(mkdtempSync(join(tmpdir(), "wraith-mcp-pid-")), "child.pid");
    active = await harness(
      [
        async () => {
          await pause(2_000);
          return { text: "done" };
        },
      ],
      { config: { mcpServers: { fake: { command: process.execPath, args: [FAKE_SERVER, "--child", pidFile] } } } },
    );

    const { code } = await active.run(["run", "hi"]);

    expect(code).toBe(0);
    const child = Number(readFileSync(pidFile, "utf8"));
    const alive = (): boolean => {
      try {
        process.kill(child, 0);
        return true;
      } catch {
        return false;
      }
    };
    for (let waited = 0; alive() && waited < 5_000; waited += 100) await pause(100);
    expect(alive()).toBe(false);
  }, 30_000);
});

describe("wraith chat", () => {
  // Options are parsed for every command, so chat took these and did nothing.
  test("refuses the options only run acts on", async () => {
    active = await harness([{ text: "unused" }]);

    const { stderr, code } = await active.run(["chat", "--max-steps", "3", "--reasoning"]);

    expect(code).toBe(2);
    expect(stderr).toContain("--max-steps, --reasoning");
    expect(stderr).toContain('"wraith run"');
  });
});

/**
 * What each request carries for the prompt cache, pinned per role and per
 * vendor dialect, so moving where the key is set cannot change what is sent.
 */
describe("wraith run — cache fields on the wire", () => {
  type Event = { type: string; sessionId?: string };
  const sessionOf = (stdout: string): string => {
    const start = stdout
      .split("\n")
      .filter((line) => line.trim() !== "")
      .map((line) => JSON.parse(line) as Event)
      .find((event) => event.type === "run-start");
    return start?.sessionId ?? "";
  };
  const streamed = (provider: FakeProvider) => provider.requests.filter((r) => r.stream === true);
  const asked = (provider: FakeProvider) => provider.requests.filter((r) => r.stream !== true);
  const writingNote: readonly ScriptedTurn[] = [
    { toolCall: { name: "write_file", arguments: { path: "note.txt", content: "hi\n" } } },
    { text: "done" },
  ];

  test("OpenRouter: automatic cache_control, the session as session_id, usage included", async () => {
    active = await harness([{ text: "ok" }], { providerType: "openrouter" });

    const { stdout, code } = await active.run(["run", "say hi", "--json"]);
    const session = sessionOf(stdout);

    expect(code).toBe(0);
    expect(session).not.toBe("");
    expect(active.provider.requests[0]).toMatchObject({
      cache_control: { type: "ephemeral", ttl: "1h" },
      session_id: session,
      usage: { include: true },
    });
  });

  test("OpenRouter: the classifier routes under a key of its own", async () => {
    active = await harness(writingNote, { providerType: "openrouter", answers: ["allow"] });

    const { stdout } = await active.run(["run", "write note.txt", "--auto", "--json"]);
    const session = sessionOf(stdout);

    expect(streamed(active.provider).map((request) => request.session_id)).toEqual([
      session,
      session,
    ]);
    expect(asked(active.provider).map((request) => request.session_id)).toEqual([
      `classifier:${session}`,
    ]);
  });

  test("OpenAI dialect: the session as prompt_cache_key", async () => {
    active = await harness([{ text: "ok" }], { providerCache: { dialect: "openai" } });

    const { stdout } = await active.run(["run", "say hi", "--json"]);

    expect(streamed(active.provider).map((request) => request.prompt_cache_key)).toEqual([
      sessionOf(stdout),
    ]);
  });

  // Regression: side mechanisms were handed the model without the settings the
  // key lived in, so under this dialect the judge sent no key at all.
  test("OpenAI dialect: the classifier routes under a key of its own", async () => {
    active = await harness(writingNote, { providerCache: { dialect: "openai" }, answers: ["allow"] });

    const { stdout } = await active.run(["run", "write note.txt", "--auto", "--json"]);
    const session = sessionOf(stdout);

    expect(streamed(active.provider).map((request) => request.prompt_cache_key)).toEqual([
      session,
      session,
    ]);
    expect(asked(active.provider).map((request) => request.prompt_cache_key)).toEqual([
      `classifier:${session}`,
    ]);
  });

  test("an endpoint with no dialect gets no cache fields at all", async () => {
    active = await harness([{ text: "ok" }]);

    await active.run(["run", "say hi", "--json"]);
    const first = active.provider.requests[0] ?? {};

    expect(Object.keys(first)).not.toContain("prompt_cache_key");
    expect(Object.keys(first)).not.toContain("cache_control");
    expect(Object.keys(first)).not.toContain("session_id");
  });
});
