import { describe, expect, test } from "bun:test";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  createInbox,
  createMemorySessionStore,
  createTaskRegistry,
  type TaskRegistry,
  userMessage,
} from "@wraith-ai/core";
import { fakeTerminal, plainText, type FakeTerminal } from "@wraith-ai/testing";
import type { McpHandle } from "../src/deps";
import { startTui } from "../src/main";
import { fakeDeps, type FakeWorkspace } from "./fake-deps";

/**
 * The frame, driven through streams that are not a terminal.
 *
 * `useInput` needs raw mode and raw mode needs a tty, so this either spawns a
 * pty — a native dependency we do not have here — or is handed its streams.
 * The second was the decision, and it buys assertions on the real
 * component tree rather than on a state object nobody can see.
 */

const RETURN = "\r";
const ETX = String.fromCharCode(3);
const ESCAPE = String.fromCharCode(27);
const SHIFT_TAB = `${ESCAPE}[Z`;
const UP = `${ESCAPE}[A`;
const DOWN = `${ESCAPE}[B`;
const TAB = "\t";
const BACKSPACE = String.fromCharCode(127);
const CTRL_X = String.fromCharCode(24);

async function until(predicate: () => boolean, what: string): Promise<void> {
  for (let attempt = 0; attempt < 600; attempt += 1) {
    if (predicate()) return;
    await new Promise((resolve) => setTimeout(resolve, 2));
  }
  throw new Error(`timed out waiting for ${what}`);
}

interface Running {
  terminal: FakeTerminal;
  workspace: FakeWorkspace;
  exit: Promise<number>;
  /** Everything written so far, with the escapes taken out. */
  screen(): string;
  /** Just the last few writes — what is on screen now, rather than ever. */
  frame(): string;
}

/**
 * One keystroke at a time, with a gap.
 *
 * Sending them back to back lets the stream hand Ink a single chunk, and a
 * terminal only does that for a paste — so without the gap the test would be
 * exercising the paste path while claiming to type.
 */
async function press(running: Running, ...keys: readonly string[]): Promise<void> {
  for (const key of keys) {
    running.terminal.type(key);
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
}

async function open(
  workspace: FakeWorkspace,
  terminal: FakeTerminal = fakeTerminal({ columns: 80, rows: 24 }),
): Promise<Running> {
  const exit = startTui({
    ...workspace.deps,
    stdin: terminal.stdin,
    stdout: terminal.stdout,
  });

  const running: Running = {
    terminal,
    workspace,
    exit,
    screen: () => plainText(terminal.output()),
    frame: () => plainText(terminal.frames().slice(-4).join("")),
  };
  await until(() => running.screen().includes("/help for commands"), "the first frame");
  return running;
}

async function leave(running: Running): Promise<number> {
  // A running turn takes the first `Ctrl+C` for itself, and the answer
  // on screen is not the end of the turn: the log is still being written.
  await until(() => running.frame().includes("· ready"), "the turn to finish");
  await press(running, ETX, ETX);
  return running.exit;
}

describe("the classic frame", () => {
  test("shows the session, the model and the permission mode", async () => {
    const running = await open(await fakeDeps());

    const screen = running.screen();
    expect(screen).toContain("stub:vendor/model");
    expect(screen).toContain("ask");

    expect(await leave(running)).toBe(0);
  });

  /**
   * Ink asks the terminal about the kitty protocol as it starts and takes raw
   * mode only once a component mounts. A console still echoing in between
   * printed the terminal's answer as typed text, ahead of the header.
   */
  test("the keyboard is in raw mode before anything is written", async () => {
    const terminal = fakeTerminal({ columns: 80, rows: 24 });
    const write = terminal.stdout.write.bind(terminal.stdout) as (data: string) => boolean;

    let rawAtFirstWrite: boolean | undefined;
    terminal.stdout.write = ((data: string): boolean => {
      rawAtFirstWrite ??= terminal.stdin.isRaw;
      return write(data);
    }) as typeof terminal.stdout.write;

    const running = await open(await fakeDeps(), terminal);

    expect(rawAtFirstWrite).toBe(true);
    expect(await leave(running)).toBe(0);
    // Given back on the way out, or the shell is left without echo.
    expect(terminal.stdin.isRaw).toBe(false);
  });

  // Ink reads the terminal's answer to its kitty query as input as well.
  test("the terminal's answer about the kitty protocol is not typed into the composer", async () => {
    const running = await open(await fakeDeps());

    await press(running, `${ESCAPE}[?0u`, "hi");
    await until(() => running.frame().includes("hi"), "the typed text");

    expect(running.screen()).not.toContain("[?0u");
    expect(await leave(running)).toBe(0);
  });

  test("types a prompt, sends it, and shows the answer", async () => {
    const running = await open(await fakeDeps({ steps: [{ text: "the answer" }] }));

    await press(running, "what is it");
    await until(() => running.screen().includes("what is it"), "the typed prompt");

    await press(running, RETURN);
    await until(() => running.screen().includes("the answer"), "the model's reply");

    expect(await leave(running)).toBe(0);
  });

  test("the card is drawn, and a key answers it", async () => {
    const running = await open(
      await fakeDeps({
        steps: [
          { toolCalls: [{ toolCallId: "c1", toolName: "probe", input: {} }] },
          { text: "all done" },
        ],
      }),
    );

    await press(running, "go", RETURN);
    await until(() => running.screen().includes("wants to run"), "the approval card");

    await press(running, RETURN);
    await until(() => running.screen().includes("all done"), "the turn to finish");
    expect(running.workspace.executed).toEqual(["probe"]);

    expect(await leave(running)).toBe(0);
  });

  /**
   * The cursor has to move and `Enter` has to act on where it is. Anything less
   * and the rows are decoration over a card that still answers "allow once" to
   * everything.
   */
  test("the arrows move the cursor and Enter answers the row it is on", async () => {
    const running = await open(
      await fakeDeps({
        steps: [
          { toolCalls: [{ toolCallId: "c1", toolName: "probe", input: {} }] },
          { text: "refused then" },
        ],
      }),
    );

    await press(running, "go", RETURN);
    await until(() => running.screen().includes("wants to run"), "the approval card");

    // Up from the first row wraps to the last, which is `refuse`.
    await press(running, UP);
    await until(() => running.frame().includes("❯ 4. refuse"), "the cursor on refuse");

    await press(running, RETURN);
    await until(() => running.screen().includes("refused then"), "the turn to finish");
    expect(running.workspace.executed).toEqual([]);
    expect(running.workspace.approvals[0]?.decision).toBe("denied");

    expect(await leave(running)).toBe(0);
  });

  /**
   * The standing grant, both halves of it.
   *
   * The half that matters is the one that lands *now*: the build was handed a
   * question about permissions, so the rule reaches the policy through that
   * question rather than through a rebuild — which is why this asks the build's
   * own thunk rather than reading the state. A test that only checked the file
   * would pass against a front end whose grant takes effect next launch.
   */
  test("the always row grants for this session and writes it down", async () => {
    const running = await open(
      await fakeDeps({
        steps: [
          { toolCalls: [{ toolCallId: "c1", toolName: "probe", input: {} }] },
          { text: "all done" },
        ],
        claim: { command: "git status --short" },
      }),
    );

    await press(running, "go", RETURN);
    await until(() => running.screen().includes("wants to run"), "the approval card");
    await until(
      () => running.frame().includes("git status*"),
      "the row to name the rule it would write",
    );

    await press(running, "3");
    await until(() => running.screen().includes("all done"), "the turn to finish");

    const asked = running.workspace.builds[0]?.permissions();
    expect(asked?.rules).toEqual([{ tool: "probe", command: "git status*", decision: "allow" }]);
    expect(running.workspace.addedRules).toEqual([
      { tool: "probe", command: "git status*", decision: "allow" },
    ]);
    expect(running.workspace.executed).toEqual(["probe"]);
    expect(running.workspace.approvals[0]?.decision).toBe("approved");

    expect(await leave(running)).toBe(0);
  });

  /**
   * The same row for a call that leaves the machine: what it grants is
   * the host, read out of the address, and the row says which before it is
   * pressed.
   */
  test("for a fetch the always row grants the host, not the page", async () => {
    const running = await open(
      await fakeDeps({
        steps: [
          { toolCalls: [{ toolCallId: "c1", toolName: "probe", input: {} }] },
          { text: "all done" },
        ],
        danger: "network",
        claim: { url: "https://docs.rs/tokio/latest/tokio/" },
      }),
    );

    await press(running, "go", RETURN);
    await until(
      () => running.frame().includes("always allow fetching from `docs.rs`"),
      "the row to name the host it would allow",
    );

    await press(running, "3");
    await until(() => running.screen().includes("all done"), "the turn to finish");

    const rule = { tool: "probe", domain: "docs.rs", decision: "allow" as const };
    expect(running.workspace.builds[0]?.permissions()?.rules).toEqual([rule]);
    expect(running.workspace.addedRules).toEqual([rule]);
    expect(running.workspace.executed).toEqual(["probe"]);

    expect(await leave(running)).toBe(0);
  });

  /** Nowhere to write it down is not a reason to refuse what it can do. */
  test("without a settings file the grant still holds for the session, and says so", async () => {
    const running = await open(
      await fakeDeps({
        steps: [
          { toolCalls: [{ toolCallId: "c1", toolName: "probe", input: {} }] },
          { text: "all done" },
        ],
        claim: { command: "ls" },
        settings: false,
      }),
    );

    await press(running, "go", RETURN);
    await until(() => running.screen().includes("wants to run"), "the approval card");

    await press(running, "3");
    await until(() => running.screen().includes("all done"), "the turn to finish");

    expect(running.workspace.builds[0]?.permissions().rules).toHaveLength(1);
    expect(running.screen()).toContain("this session only");

    expect(await leave(running)).toBe(0);
  });

  /**
   * `Ctrl+C` used to be swallowed by the card, which is to say it stopped
   * working at exactly the moment somebody reaches for it: the application is
   * waiting and will not go on until they answer. Now its first press
   * stops the turn and refuses the card, and the next two still leave.
   */
  test("Ctrl+C at a card stops the turn, and then leaves", async () => {
    const running = await open(
      await fakeDeps({
        steps: [
          { toolCalls: [{ toolCallId: "c1", toolName: "probe", input: {} }] },
          { text: "never reached" },
        ],
      }),
    );

    await press(running, "go", RETURN);
    await until(() => running.screen().includes("wants to run"), "the approval card");

    await press(running, ETX);
    await until(() => running.frame().includes("· ready"), "the turn to stop");
    expect(running.screen()).toContain("cancelling");
    // Stopping is not arming: whoever wanted the agent to stop keeps the session.
    expect(running.screen()).not.toContain("press Ctrl+C again");
    expect(running.screen()).not.toContain("never reached");
    expect(running.workspace.executed).toEqual([]);

    expect(await leave(running)).toBe(0);
  });

  /** The mode key outranks the card, and does not answer it. */
  test("Shift+Tab works while a card is open, without answering it", async () => {
    const running = await open(
      await fakeDeps({
        steps: [
          { toolCalls: [{ toolCallId: "c1", toolName: "probe", input: {} }] },
          { text: "all done" },
        ],
      }),
    );

    await press(running, "go", RETURN);
    await until(() => running.screen().includes("wants to run"), "the approval card");

    await press(running, SHIFT_TAB);
    // What the mode key is for is what the next call will be judged by, and
    // that is the build's own question — the transcript says nothing (step 9).
    await until(() => running.workspace.builds[0]?.mode() === "auto", "the mode change");
    expect(running.frame()).toContain("wants to run");
    expect(running.workspace.approvals).toEqual([]);

    await press(running, ETX);
    expect(await leave(running)).toBe(0);
  });

  test("Shift+Tab moves the permission mode, and the bar says so", async () => {
    const running = await open(await fakeDeps());

    await press(running, SHIFT_TAB);
    await until(() => running.workspace.builds[0]?.mode() === "auto", "the mode change");
    // The bar is where it shows; the conversation is not.
    expect(running.frame()).toContain("auto");
    expect(running.screen()).not.toContain("permissions →");
    // Not a rebuild any more, and the count is the assertion that says so.
    expect(running.workspace.builds.length).toBe(1);

    expect(await leave(running)).toBe(0);
  });

  /**
   * The first `Ctrl+C` clears the composer and the second leaves: in a terminal
   * `Ctrl+C` means "get me out" at the level of reflex, and the moment somebody
   * reaches for it is the moment it must not be a gesture with no exit.
   */
  test("the first Ctrl+C clears the line, the second leaves with 0", async () => {
    const running = await open(await fakeDeps());

    await press(running, "half a thought");
    await until(() => running.screen().includes("half a thought"), "the typed text");

    await press(running, ETX);
    await until(() => running.screen().includes("press Ctrl+C again"), "the armed interrupt");

    await press(running, ETX);
    expect(await running.exit).toBe(0);
  });

  test("a trailing backslash continues the prompt on the next line", async () => {
    const running = await open(await fakeDeps({ steps: [{ text: "two lines seen" }] }));

    await press(running, "first\\", RETURN, "second");
    // Still composing: nothing has been sent, so the model has not answered.
    expect(running.screen()).not.toContain("two lines seen");

    await press(running, RETURN);
    await until(() => running.screen().includes("two lines seen"), "the answer");

    expect(await leave(running)).toBe(0);
  });

  // The prompt as it was sent, not the answer on screen: a key that is dropped
  // and a key that sends early both still end with the model answering.
  for (const [name, bytes] of [
    ["Ctrl+J, and Ctrl+Enter on a Windows console", "\n"],
    ["Shift+Enter under the kitty protocol", `${ESCAPE}[13;2u`],
    ["Ctrl+Enter under the kitty protocol", `${ESCAPE}[13;5u`],
    ["Ctrl+J under the kitty protocol", `${ESCAPE}[106;5u`],
    ["Alt+Enter", `${ESCAPE}\r`],
  ] as const) {
    test(`${name} breaks the line instead of sending it`, async () => {
      const workspace = await fakeDeps({ steps: [{ text: "two lines seen" }] });
      const running = await open(workspace);

      await press(running, "first", bytes, "second", RETURN);
      await until(() => running.screen().includes("two lines seen"), "the answer");
      expect(await leave(running)).toBe(0);

      const session = await workspace.store.get(workspace.deps.session.id);
      expect(session?.messages[0]).toEqual({ role: "user", content: "first\nsecond" });
    });
  }

  test("the caret moves, and backspace takes back what it should", async () => {
    const running = await open(await fakeDeps());

    await press(running, "a", "b", "c");
    await until(() => running.frame().includes("abc"), "the typed text");

    // Left, then backspace: the character before the caret goes, not the last
    // one typed. Getting this wrong looks right until somebody edits mid-line.
    await press(running, `${ESCAPE}[D`, BACKSPACE);
    await until(() => running.frame().includes("ac"), "the edited text");
    expect(running.frame()).not.toContain("abc");

    expect(await leave(running)).toBe(0);
  });

  test("a paste arrives whole, newlines and all", async () => {
    const running = await open(await fakeDeps());

    await press(running, `${ESCAPE}[200~pasted line one\npasted line two${ESCAPE}[201~`);
    await until(() => running.frame().includes("pasted line two"), "the pasted text");
    expect(running.frame()).toContain("pasted line one");

    expect(await leave(running)).toBe(0);
  });

  /**
   * Windows Terminal pastes line breaks as `\r`. Drawn raw, a `\r` sends the
   * cursor to column zero and the rest of the line overwrites the frame — the
   * crooked paste the owner of this repo saw first.
   */
  test("a paste with carriage returns lands as lines, not over the frame", async () => {
    const running = await open(await fakeDeps());

    await press(running, `${ESCAPE}[200~first row\rsecond row${ESCAPE}[201~`);
    await until(() => running.frame().includes("second row"), "the pasted text");
    expect(running.screen()).not.toContain("first row\rsecond row");
    expect(running.frame()).toContain("  second row");

    expect(await leave(running)).toBe(0);
  });

  /**
   * Ink parses `\b` and DEL as one Backspace, so which of them is the chord is
   * the host's to say; the fake says `\b`, as an xterm does.
   */
  test("Ctrl+Backspace takes a word, and Backspace still takes a character", async () => {
    const running = await open(await fakeDeps());

    await press(running, "hello there world");
    await until(() => running.frame().includes("hello there world"), "the typed text");

    await press(running, "\b");
    await until(() => !running.frame().includes("world"), "the word gone");
    expect(running.frame()).toContain("hello there");

    // The space the word left, then one letter: two characters, not two words.
    await press(running, BACKSPACE, BACKSPACE);
    await until(() => !running.frame().includes("hello there"), "two characters gone");
    expect(running.frame()).toContain("hello ther");

    // `Ctrl+W`, the readline spelling of the same thing.
    await press(running, String.fromCharCode(23));
    await until(() => !running.frame().includes("ther"), "the second word gone");
    expect(running.frame()).toContain("hello");

    expect(await leave(running)).toBe(0);
  });

  /**
   * A card is modal, so while one is open the composer must not be taking
   * keys either: a question where a letter both answers and types is a question
   * whose answer nobody can predict. That is why letters stopped answering at
   * all — the card is a cursor now — and why they still must not fall through.
   */
  test("a card is modal, and refusing it lets the turn carry on", async () => {
    const running = await open(
      await fakeDeps({
        contextLimit: 200_000,
        steps: [
          { toolCalls: [{ toolCallId: "c1", toolName: "probe", input: {} }] },
          { text: "carried on" },
        ],
      }),
    );

    // A window size means the bar can draw a meter; without one it draws none
    // rather than one against a guess.
    expect(running.frame()).toContain("ctx");

    await press(running, "go", RETURN);
    await until(() => running.screen().includes("wants to run"), "the approval card");

    await press(running, "later");
    expect(running.frame()).not.toContain("later");

    await press(running, ESCAPE);
    await until(() => running.screen().includes("carried on"), "the rest of the turn");
    expect(running.workspace.executed).toEqual([]);

    expect(await leave(running)).toBe(0);
  });

  test("up recalls the previous prompt into an empty composer", async () => {
    const running = await open(await fakeDeps({ steps: [{ text: "ok" }] }));

    await press(running, "remember me", RETURN);
    await until(() => running.screen().includes("ok"), "the first turn");

    const before = running.terminal.output().length;
    await press(running, UP);
    await until(
      () => plainText(running.terminal.output().slice(before)).includes("remember me"),
      "the recalled prompt",
    );

    expect(await leave(running)).toBe(0);
  });
});

describe("the menus over the composer", () => {
  test("typing a slash offers commands and Tab takes one", async () => {
    const running = await open(await fakeDeps());

    await press(running, "/mo");
    await until(() => running.frame().includes("switch model"), "the command menu");

    await press(running, TAB);
    await until(() => running.frame().includes("/model "), "the completed word");
    // Taking the command opens the search its argument has.
    await until(() => running.frame().includes("profile"), "the model search");

    expect(await leave(running)).toBe(0);
  });

  test("a command without an argument menu leaves no menu behind", async () => {
    const running = await open(await fakeDeps());

    await press(running, "/ren");
    await until(() => running.frame().includes("Tab completes"), "the command menu");
    await press(running, TAB);
    await until(() => running.frame().includes("› /rename"), "the completed word");
    // Taking a row closes the menu; leaving it open would put its rows between
    // the composer and everything else for the rest of the session.
    expect(running.frame()).not.toContain("Tab completes");

    expect(await leave(running)).toBe(0);
  });

  test("Enter in the model search switches and keeps the model as the user's default", async () => {
    const workspace = await fakeDeps({
      models: [{ ref: "openrouter:vendor/pick", name: "Pick" }],
    });
    const running = await open(workspace);

    await press(running, "/model pi");
    await until(() => running.frame().includes("Pick"), "the model search");
    // The list says which key does what; nothing else on screen does.
    expect(running.frame()).toContain("Enter saves as default · Ctrl+S this session only");
    await press(running, RETURN);

    await until(() => workspace.saved.length === 1, "the default to be written");
    expect(workspace.saved[0]).toEqual({ path: "defaultModel", value: "openrouter:vendor/pick", layer: "user" });
    await until(() => running.frame().includes("stub:openrouter:vendor/pick"), "the switch");

    expect(await leave(running)).toBe(0);
  });

  test("Ctrl+S in the model search switches for this session and writes nothing", async () => {
    const workspace = await fakeDeps({
      models: [{ ref: "openrouter:vendor/pick", name: "Pick" }],
    });
    const running = await open(workspace);

    await press(running, "/model pi");
    await until(() => running.frame().includes("Pick"), "the model search");
    await press(running, String.fromCharCode(19));

    await until(() => running.frame().includes("stub:openrouter:vendor/pick"), "the switch");
    await until(() => running.screen().includes("this session only"), "the line saying so");
    expect(workspace.saved).toEqual([]);

    expect(await leave(running)).toBe(0);
  });

  test("a line-break key under an open menu breaks the line, it does not take a row", async () => {
    const workspace = await fakeDeps({ steps: [{ text: "seen" }], paths: ["apps/", "apps/cli/"] });
    const running = await open(workspace);

    await press(running, "look at @ap");
    await until(() => running.frame().includes("apps/cli/"), "the path menu");

    await press(running, `${ESCAPE}[13;2u`, "then stop", RETURN);
    await until(() => running.screen().includes("seen"), "the answer");
    expect(await leave(running)).toBe(0);

    const session = await workspace.store.get(workspace.deps.session.id);
    expect(session?.messages[0]).toEqual({ role: "user", content: "look at @ap\nthen stop" });
  });

  test("Esc dismisses the menu and leaves the draft alone", async () => {
    const running = await open(await fakeDeps());

    await press(running, "/mo");
    await until(() => running.frame().includes("Tab completes"), "the command menu");

    await press(running, ESCAPE);
    await until(() => !running.frame().includes("Tab completes"), "the menu to close");
    expect(running.frame()).toContain("/mo");

    expect(await leave(running)).toBe(0);
  });

  test("the picker takes the keys, so typing does not land in the composer", async () => {
    const store = createMemorySessionStore();
    const older = await store.create({ meta: { source: "chat" } });
    await store.append(older.id, [{ type: "title", title: "an older thread", source: "user" }]);
    const running = await open(await fakeDeps({ store }));

    await press(running, "/resume", RETURN);
    await until(() => running.frame().includes("an older thread"), "the picker");

    await press(running, "x");
    expect(running.frame()).not.toContain("› x");

    await press(running, ESCAPE);
    await until(() => !running.frame().includes("an older thread"), "the picker to close");

    expect(await leave(running)).toBe(0);
  });

  test("/tasks says Ctrl+X stops, and neither a digit nor Enter stops a task", async () => {
    const inbox = createInbox();
    const tasks = createTaskRegistry({ dir: join(tmpdir(), "wraith-tui-tasks"), inbox });
    tasks.open({ toolName: "bash", toolCallId: "c1", label: "npm run dev", log: false }).background(
      new Promise(() => undefined),
    );
    const running = await open(await fakeDeps({ runtime: () => ({ inbox, tasks }) }));

    await press(running, "/tasks", RETURN);
    await until(() => running.frame().includes("Ctrl+X stops"), "the tasks panel");
    expect(running.frame()).not.toContain("1-9 picks");

    await press(running, "1");
    expect(tasks.list()[0]?.status).toBe("running");

    // `Enter` opens an agent, and this task is a command.
    await press(running, RETURN);
    expect(tasks.list()[0]?.status).toBe("running");

    await press(running, CTRL_X);
    await until(() => tasks.list()[0]?.status === "stopped", "Ctrl+X to stop the task");

    expect(await leave(running)).toBe(0);
  });

  /** "1" there was "reconnect": a digit typed by habit restarted a server. */
  test("a server's actions say Enter does it, and a digit does nothing", async () => {
    const calls: string[] = [];
    const mcp: McpHandle = {
      status: () => [{ name: "docs", state: "connected", transport: "http", tools: 2 }],
      subscribe: () => () => undefined,
      reconnect: async (name) => void calls.push(`reconnect ${name}`),
      tools: async () => [],
      setEnabled: async (name, enabled) => {
        calls.push(`${enabled ? "on" : "off"} ${name}`);
        return "/fake/config.json";
      },
    };
    const running = await open(await fakeDeps({ mcp }));

    await press(running, "/mcp", RETURN);
    await until(() => running.frame().includes("Enter shows what to do"), "the server list");
    await press(running, RETURN);
    await until(() => running.frame().includes("Enter does it"), "the server's actions");
    expect(running.frame()).not.toContain("1-9 picks");

    await press(running, "1", "2", "3");
    expect(calls).toEqual([]);
    expect(running.frame()).toContain("Enter does it");

    await press(running, RETURN);
    await until(() => calls.includes("reconnect docs"), "Enter to do it");

    expect(await leave(running)).toBe(0);
  });
});

describe("background tasks, through the frame", () => {
  /** The pair a host gives: the registry reports into the inbox the conversation reads. */
  function pair() {
    const inbox = createInbox();
    const tasks = createTaskRegistry({ dir: join(tmpdir(), "wraith-tui-tasks"), inbox });
    return { tasks, runtime: () => ({ inbox, tasks }) };
  }

  /** A task as a tool leaves it: running, and ending when the test says so. */
  function startTask(tasks: TaskRegistry, label: string) {
    let finish!: (output: unknown) => void;
    const task = tasks.open({ toolName: "bash", toolCallId: "c9", label, log: false });
    task.background(
      new Promise((resolve) => {
        finish = resolve;
      }),
    );
    return { id: task.id, finish };
  }

  test("one that ends while nobody types is answered, unasked", async () => {
    const { tasks, runtime } = pair();
    const workspace = await fakeDeps({ steps: [{ text: "first answer" }, { text: "the server is up" }], runtime });
    const running = await open(workspace);
    await press(running, ..."start it".split(""), RETURN);
    await until(() => running.frame().includes("· ready") && running.screen().includes("first answer"), "the turn");

    const task = startTask(tasks, "npm run dev");
    task.finish({ exitCode: 0 });

    await until(() => running.screen().includes("the server is up"), "the answer nobody typed for");
    expect(running.screen()).toContain(`task ${task.id} finished · npm run dev`);
    expect(await leave(running)).toBe(0);
  });

  test("one that ends in the middle of a turn reaches the model before its next call", async () => {
    const { tasks, runtime } = pair();
    const workspace = await fakeDeps({
      steps: [{ toolCalls: [{ toolCallId: "c1", toolName: "probe", input: {} }] }, { text: "saw it" }],
      runtime,
    });
    const running = await open(workspace);
    const task = startTask(tasks, "npm test");
    await press(running, ..."check".split(""), RETURN);
    await until(() => running.frame().includes("wants to run"), "the card, mid-turn");

    // Ends while the turn waits on the card: no second turn, the same one takes it.
    task.finish("passed");
    await press(running, RETURN);

    await until(() => running.frame().includes("· ready") && running.screen().includes("saw it"), "the turn");
    expect(running.screen()).toContain(`task ${task.id} finished · npm test`);
    expect(workspace.modelCalls).toHaveLength(2);
    expect(JSON.stringify(workspace.modelCalls[1])).toContain(task.id);
    expect(await leave(running)).toBe(0);
  });

  test("on --continue, a task the last process left running is told to the model as gone", async () => {
    const { runtime } = pair();
    const store = createMemorySessionStore();
    const session = await store.create({ messages: [userMessage("earlier")], meta: { source: "chat" } });
    await store.append(session.id, [
      { type: "task", id: "k3f9qa", label: "npm run dev", state: "started", toolName: "bash", toolCallId: "c1" },
    ]);
    const workspace = await fakeDeps({ steps: [{ text: "noted" }], store, session, runtime });
    const running = await open(workspace);

    await press(running, ..."carry on".split(""), RETURN);
    await until(() => running.frame().includes("· ready") && running.screen().includes("noted"), "the turn");

    expect(running.screen()).toContain("task k3f9qa is gone · npm run dev");
    expect(JSON.stringify(workspace.modelCalls[0])).toContain("k3f9qa");
    expect(await leave(running)).toBe(0);
  });
});

/**
 * A card takes the keyboard, and it arrives whenever the model asks. Typed into
 * as it appeared, a digit picked a row and `Enter` took the first: "then fix 2
 * tests" approved the rest of the turn and left " tests" behind.
 */
describe("a card and somebody typing", () => {
  const probeThenDone = [
    { toolCalls: [{ toolCallId: "c1", toolName: "probe", input: {} }] },
    { text: "all done" },
  ];

  test("keys typed as the card arrives stay in the composer, and the card waits", async () => {
    const workspace = await fakeDeps({ steps: probeThenDone });
    const running = await open({ ...workspace, deps: { ...workspace.deps, approvalIdleMs: 300 } });

    await press(running, "go", RETURN);
    await press(running, ..."then fix 2 tests".split(""));

    expect(workspace.executed).toEqual([]);
    await until(() => running.frame().includes("then fix 2 tests"), "the whole line in the composer");
    expect(running.screen()).toContain("when you stop typing");
    expect(running.screen()).not.toContain("wants to run");

    // Quiet now, so the card takes the keyboard.
    await until(() => running.screen().includes("wants to run"), "the card");
    expect(workspace.executed).toEqual([]);

    await press(running, RETURN);
    await until(() => running.screen().includes("all done"), "the turn to finish");
    expect(workspace.executed).toEqual(["probe"]);
    // Still there to send: waiting did not eat the line.
    expect(running.frame()).toContain("then fix 2 tests");

    expect(await leave(running)).toBe(0);
  });

  /**
   * The cursor was a row number, and `Shift+Tab` adds or takes the "auto" row
   * under it. On "refuse" in auto mode, one press back to ask left it on "let
   * the classifier decide" — `Enter` then approved and switched modes.
   */
  test("Shift+Tab with the card open keeps the cursor on the answer it was on", async () => {
    const workspace = await fakeDeps({
      steps: [
        { toolCalls: [{ toolCallId: "c1", toolName: "probe", input: {} }] },
        { text: "refused then" },
      ],
      permission: "auto",
      // Abstains, so the question comes to the person.
      classifier: async () => undefined,
    });
    const running = await open(workspace);

    await press(running, "go", RETURN);
    await until(() => running.screen().includes("wants to run"), "the approval card");

    // Auto mode offers no "auto" row: allow once, the rest of the turn, refuse.
    await press(running, DOWN, DOWN);
    await press(running, SHIFT_TAB);
    await until(() => running.frame().includes("let the classifier decide"), "the auto row back");

    await press(running, RETURN);
    await until(() => running.screen().includes("refused then"), "the turn to finish");
    expect(workspace.executed).toEqual([]);
    expect(workspace.approvals.map((approval) => approval.decision)).toEqual(["denied"]);

    expect(await leave(running)).toBe(0);
  });
});

/**
 * Ink hands a bracketed paste to `usePaste` and never to `useInput`, so a paste
 * is routed on its own. It used to know about the card and nothing else: a key
 * pasted into the `/provider` field sat in the composer, one `Enter` from being
 * sent to the model, written to the log and kept under `↑`.
 */
describe("a paste goes where a typed key would", () => {
  const SECRET = "sk-or-test-0123456789";
  const paste = (text: string): string => `${ESCAPE}[200~${text}${ESCAPE}[201~`;

  test("a key pasted into the provider field is stored, and never reaches the composer", async () => {
    const workspace = await fakeDeps({ settingValues: { providers: {} } });
    const running = await open(workspace);

    await press(running, "/provider", RETURN);
    await until(() => running.frame().includes("add a provider…"), "the provider list");
    await press(running, RETURN);
    await until(() => running.frame().includes("one key, many models"), "the provider types");
    await press(running, RETURN);
    await until(() => running.frame().includes("call it:"), "the name field");
    await press(running, "o", "r", RETURN);
    await until(() => running.frame().includes("API key:"), "the key field");

    // Broken across a line, as a terminal that hard-wraps copies it: `trim()`
    // at the write takes the ends and would keep the break in the middle.
    const first = SECRET.slice(0, 10);
    const second = SECRET.slice(10);
    await press(running, paste(`  ${first}\r\n${second}\r\n`));

    await press(running, RETURN);
    await until(() => workspace.keys.length > 0, "the key to be stored");
    expect(workspace.keys).toEqual([{ provider: "or", key: SECRET }]);
    expect(running.screen()).not.toContain(first);
    expect(running.screen()).not.toContain(second);

    expect(await leave(running)).toBe(0);
  });

  test("a paste over the picker goes nowhere, like a typed key", async () => {
    const store = createMemorySessionStore();
    const older = await store.create({ meta: { source: "chat" } });
    await store.append(older.id, [{ type: "title", title: "an older thread", source: "user" }]);
    const running = await open(await fakeDeps({ store }));

    await press(running, "/resume", RETURN);
    await until(() => running.frame().includes("an older thread"), "the picker");

    await press(running, paste("pasted over the picker"));
    await press(running, ESCAPE);
    await until(() => !running.frame().includes("an older thread"), "the picker to close");
    expect(running.screen()).not.toContain("pasted over the picker");

    expect(await leave(running)).toBe(0);
  });

  test("a paste at the card neither answers it nor lands in the composer", async () => {
    const running = await open(
      await fakeDeps({
        steps: [
          { toolCalls: [{ toolCallId: "c1", toolName: "probe", input: {} }] },
          { text: "all done" },
        ],
      }),
    );

    await press(running, "go", RETURN);
    await until(() => running.screen().includes("wants to run"), "the approval card");

    await press(running, paste("1\r"));
    expect(running.workspace.executed).toEqual([]);
    expect(running.screen()).not.toContain("› 1");

    await press(running, RETURN);
    await until(() => running.screen().includes("all done"), "the turn to finish");

    expect(await leave(running)).toBe(0);
  });
});
