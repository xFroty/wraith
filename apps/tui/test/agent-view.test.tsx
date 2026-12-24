import { describe, expect, test } from "bun:test";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createCompactor, createInbox, createMemorySessionStore, createTaskRegistry } from "@wraith-ai/core";
import { fakeTerminal, plainText, screenOf, type FakeTerminal } from "@wraith-ai/testing";
import { startTui } from "../src/main";
import { fakeAgent } from "./fake-agent";
import { fakeDeps } from "./fake-deps";

/**
 * An agent's conversation in the full-screen frame, reached from `/tasks`. The
 * controller tests prove what is drawn where; these prove the keys: that the
 * composer is gone while an agent is shown, and that `Esc` gives it back.
 */

const ESC = String.fromCharCode(27);
const ETX = String.fromCharCode(3);
const RETURN = "\r";

interface Running {
  terminal: FakeTerminal;
  exit: Promise<number>;
  screen(): string;
  mark(): number;
  since(mark: number): string;
}

async function until(predicate: () => boolean, what: string, screen: () => string): Promise<void> {
  for (let attempt = 0; attempt < 600; attempt += 1) {
    if (predicate()) return;
    await new Promise((resolve) => setTimeout(resolve, 2));
  }
  throw new Error(`timed out waiting for ${what}\n--- last frame ---\n${screen()}`);
}

async function press(running: Running, ...keys: readonly string[]): Promise<void> {
  for (const key of keys) {
    running.terminal.type(key);
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
}

async function withAgent() {
  const inbox = createInbox();
  const tasks = createTaskRegistry({ dir: join(tmpdir(), "wraith-tui-agent-view"), inbox });
  const task = tasks.open({ toolName: "subagent", toolCallId: "c1", label: "explore: read the parser", log: false });
  let finish!: (output: string) => void;
  task.background(
    new Promise<string>((resolve) => {
      finish = resolve;
    }),
  );
  const store = createMemorySessionStore();
  const session = await store.create({ meta: { source: "chat" } });
  const agent = await fakeAgent({ store, parent: session.id, steps: [{ text: "The parser is fine." }], id: task.id });
  const workspace = await fakeDeps({ store, session, runtime: () => ({ inbox, tasks, subagents: agent.subagents }) });

  const terminal = fakeTerminal({ columns: 80, rows: 24 });
  const exit = startTui({ ...workspace.deps, mode: "fullscreen", stdin: terminal.stdin, stdout: terminal.stdout });
  const running: Running = {
    terminal,
    exit,
    screen: () => plainText(terminal.output()),
    mark: () => terminal.frames().length,
    since: (mark) => plainText(terminal.frames().slice(mark).join("")),
  };
  await until(() => running.screen().includes("/help for commands"), "the first frame", running.screen);
  return { running, agent, finish };
}

describe("an agent's conversation", () => {
  test("the main transcript warns once for a task with several turns, without opening /tasks", async () => {
    const { running, agent, finish } = await withAgent();
    try {
      const current = agent.conversation.agent;
      if (current === undefined) throw new Error("expected a scripted agent");
      agent.conversation.use({ ...current, compactor: createCompactor() });
      await agent.conversation.send("read the parser");
      await agent.conversation.send("check the tests too");

      const warning = `⚠ ${agent.id} · compaction unavailable · unknown context window`;
      const screen = () => screenOf(running.terminal.output(), { columns: 80, rows: 24 }).text;
      await until(() => screen().includes(warning), "the compaction warning", screen);
      finish("The parser is fine.");
      const done = `task ${agent.id} finished`;
      await until(() => screen().includes(done) && screen().includes("Ctrl+C:quit"), "the parent to finish", screen);
      const frame = screen();
      expect(frame.split(warning)).toHaveLength(2);
      expect(frame.indexOf(warning)).toBeLessThan(frame.indexOf(done));
      expect(frame).not.toContain("The parser is fine.");
    } finally {
      await press(running, ETX, ETX);
      await running.exit;
    }
  });

  test("opens from /tasks without a composer, and Esc gives the composer back", async () => {
    const { running, agent } = await withAgent();
    await agent.conversation.send("read the parser");

    await press(running, "/tasks", RETURN);
    await until(() => running.screen().includes("Enter opens an agent"), "the tasks panel", running.screen);
    const opened = running.mark();
    await press(running, RETURN);
    await until(
      () => running.since(opened).includes("The parser is fine."),
      "the agent's answer",
      () => running.since(opened),
    );
    expect(running.since(opened)).toContain("explore · read the parser");
    expect(running.since(opened)).toContain("Esc:back");

    // Nothing typed reaches the session's agent while another one is on screen.
    const typed = running.mark();
    await press(running, "z");
    await new Promise((resolve) => setTimeout(resolve, 60));
    expect(running.since(typed)).not.toContain("› z");

    const closed = running.mark();
    await press(running, ESC);
    // An `Esc` and the key after it in one read is how a terminal says `Alt+key`.
    await new Promise((resolve) => setTimeout(resolve, 60));
    await press(running, "hello");
    await until(() => running.since(closed).includes("hello"), "the composer", () => running.since(closed));
    expect(running.since(closed)).not.toContain("Esc:back");

    await press(running, ETX, ETX);
    expect(await running.exit).toBe(0);
  });
});
