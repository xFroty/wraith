import { afterEach, describe, expect, test } from "bun:test";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fakeTerminal, plainText, screenOf, type FakeTerminal } from "@wraith-ai/testing";
import { chatCommand } from "../src/commands/chat";
import { captureIO, type CapturedIO } from "../src/io";
import { startFakeProvider, type FakeProvider, type ScriptedTurn } from "./fake-provider";

/**
 * L5 for `wraith chat`: the real command, the real workspace on disk, the real
 * SDK against a scripted endpoint, and the real Ink tree.
 *
 * Not a spawned process, and that was a decision rather than a shortcut:
 * `useInput` needs raw mode, raw mode needs a tty, and a pty is
 * a native dependency this project does not have on Windows. The command takes
 * its streams instead, so everything above them is genuine — including the
 * assembly in `chat.ts`, which is the part a test that rebuilt the wiring
 * itself would quietly stop covering.
 */

const RETURN = "\r";
const ETX = String.fromCharCode(3);
const ESC = String.fromCharCode(27);
const SHIFT_TAB = `${String.fromCharCode(27)}[Z`;

interface Harness {
  workspace: string;
  home: string;
  provider: FakeProvider;
  terminal: FakeTerminal;
  io: CapturedIO;
  /** Runs the command; resolves when the front end leaves. */
  start(): Promise<number>;
  press(...keys: readonly string[]): Promise<void>;
  screen(): string;
  /** The last few writes — the current frame, for asking about live state. */
  frame(): string;
  /** Every session log the run wrote, parsed. */
  records(): Record<string, unknown>[][];
  cleanup(): Promise<void>;
}

interface HarnessOptions {
  /** Answers for the non-streaming calls — here, the session's name. */
  answers?: readonly string[];
  config?: Record<string, unknown>;
  /** The reader lives in the frame that takes the screen away. */
  fullscreen?: boolean;
  /** What `$EDITOR` should be while the command runs. */
  editor?: string;
  /** `--model`, as the dispatcher would hand it over. */
  model?: string;
  /**
   * The whole config, built from the fake's address — for a test whose
   * provider is not the harness's own.
   */
  configFor?: (baseURL: string) => Record<string, unknown>;
  /** `false` leaves `LOCAL_API_KEY` unset: a provider nobody has given a key. */
  key?: false;
}

async function harness(
  script: readonly ScriptedTurn[],
  options: HarnessOptions = {},
): Promise<Harness> {
  const workspace = mkdtempSync(join(tmpdir(), "wraith-chat-"));
  const home = mkdtempSync(join(tmpdir(), "wraith-chat-home-"));
  const provider = await startFakeProvider(script, {
    answers: options.answers ?? ["A scripted conversation"],
  });

  writeFileSync(join(workspace, "package.json"), JSON.stringify({ name: "fixture" }), "utf8");
  mkdirSync(join(workspace, ".wraith"), { recursive: true });
  writeFileSync(
    join(workspace, ".wraith", "config.json"),
    JSON.stringify(
      options.configFor?.(provider.baseURL) ?? {
        providers: { local: { type: "openai-compatible", baseURL: provider.baseURL } },
        defaultModel: "local:test-model",
        models: { quick: { model: "local:other-model" } },
        // Off: the catalog is a network call and this test is about the chat.
        capabilities: { source: "off" },
        compaction: { enabled: false },
        ...options.config,
      },
    ),
    "utf8",
  );

  const previousHome = process.env.WRAITH_HOME;
  const previousKey = process.env.LOCAL_API_KEY;
  const previousEditor = process.env.EDITOR;
  process.env.WRAITH_HOME = home;
  if (options.key === false) delete process.env.LOCAL_API_KEY;
  else process.env.LOCAL_API_KEY = "not-checked";
  if (options.editor !== undefined) process.env.EDITOR = options.editor;

  const terminal = fakeTerminal({ columns: 100, rows: 30 });
  const io = captureIO({ interactive: true, colour: false });

  return {
    workspace,
    home,
    provider,
    terminal,
    io,
    start: () =>
      chatCommand(io, {
        cwd: workspace,
        project: "trusted",
        classic: options.fullscreen !== true,
        fullscreen: options.fullscreen === true,
        yolo: false,
        auto: false,
        continueSession: false,
        ...(options.model === undefined ? {} : { model: options.model }),
        stdin: terminal.stdin,
        stdout: terminal.stdout,
      }),
    press: async (...keys) => {
      for (const key of keys) {
        terminal.type(key);
        await new Promise((resolve) => setTimeout(resolve, 5));
      }
    },
    screen: () => plainText(terminal.output()),
    frame: () => plainText(terminal.frames().slice(-4).join("")),
    records: () =>
      readdirSync(home, { recursive: true, encoding: "utf8" })
        .filter((entry) => entry.endsWith(".jsonl"))
        .map((entry) =>
          readFileSync(join(home, entry), "utf8")
            .split("\n")
            .filter((line) => line.trim() !== "")
            .map((line) => JSON.parse(line) as Record<string, unknown>),
        ),
    async cleanup() {
      if (previousHome === undefined) delete process.env.WRAITH_HOME;
      else process.env.WRAITH_HOME = previousHome;
      if (previousKey === undefined) delete process.env.LOCAL_API_KEY;
      else process.env.LOCAL_API_KEY = previousKey;
      if (previousEditor === undefined) delete process.env.EDITOR;
      else process.env.EDITOR = previousEditor;
      await provider.close();
      rmSync(workspace, { recursive: true, force: true });
      rmSync(home, { recursive: true, force: true });
    },
  };
}

/**
 * The tail of the screen rides on the failure message.
 *
 * A frontend test that times out with nothing but "did not happen" sends the
 * next person back to reproducing it by hand; the last thing drawn usually
 * says why on its own.
 */
async function until(predicate: () => boolean, what: string): Promise<void> {
  for (let attempt = 0; attempt < 1_000; attempt += 1) {
    if (predicate()) return;
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
  const tail = (active?.screen() ?? "").slice(-1_500);
  throw new Error(`timed out waiting for ${what}\n--- last drawn ---\n${tail}`);
}

let active: Harness | undefined;
afterEach(async () => {
  await active?.cleanup();
  active = undefined;
});

describe("wraith chat", () => {
  test("holds a conversation, writes the log, and names the session", async () => {
    active = await harness([{ text: "hello from the fake" }], {
      answers: ["Talking to a fixture"],
    });
    const chat = active.start();

    await until(() => active?.screen().includes("/help") === true, "the first frame");
    await active.press("say hi", RETURN);
    await until(
      () => active?.screen().includes("hello from the fake") === true,
      "the model's answer",
    );

    // The name is written after the turn, by a second call to the endpoint.
    await until(
      () => active?.records().some((log) => log.some((record) => record.type === "title")) === true,
      "the session to be named",
    );
    // The name can land while the turn is still refreshing its totals, and a
    // Ctrl+C in that window cancels the turn instead of arming the way out.
    await until(() => active?.frame().includes("· ready") === true, "the turn to finish");

    await active.press(ETX, ETX);
    expect(await chat).toBe(0);

    const log = active.records()[0] ?? [];
    const title = log.find((record) => record.type === "title");
    // The source, not just the text: a test on the text alone passes for the
    // wrong reason when the model says nothing and the derived name survives.
    expect(title).toMatchObject({ type: "title", source: "model" });
    expect(log.filter((record) => record.type === "message").length).toBe(2);

    // The id has to be discoverable, or the conversation is in practice lost.
    expect(active.io.stderr()).toMatch(/session \S+/);
  }, 30_000);

  // Pinned on the wire: the titling request routes under a key of its own.
  test("names the session under a cache key of its own", async () => {
    active = await harness([{ text: "hello from the fake" }], {
      answers: ["Talking to a fixture"],
      configFor: (baseURL) => ({
        providers: { local: { type: "openrouter", baseURL } },
        defaultModel: "local:test-model",
        capabilities: { source: "off" },
        compaction: { enabled: false },
      }),
    });
    const chat = active.start();

    await until(() => active?.screen().includes("/help") === true, "the first frame");
    await active.press("say hi", RETURN);
    await until(
      () => active?.records().some((log) => log.some((record) => record.type === "title")) === true,
      "the session to be named",
    );
    await until(() => active?.frame().includes("· ready") === true, "the turn to finish");
    await active.press(ETX, ETX);
    expect(await chat).toBe(0);

    const session = /session (\S+)/.exec(active.io.stderr())?.[1] ?? "";
    const titling = active.provider.requests.filter((request) => request.stream !== true);
    expect(session).not.toBe("");
    expect(titling.map((request) => request.session_id)).toEqual([`title:${session}`]);
  }, 30_000);

  /**
   * `/effort` through the real host: the level travels from the
   * command through `buildAgent` and the registry into the request, and the
   * log keeps it for a resume. The body is the only proof — every layer above
   * it holds the level whether or not it is ever sent.
   */
  test("/effort reaches the request and the log", async () => {
    active = await harness([{ text: "thinking lightly" }]);
    const chat = active.start();

    await until(() => active?.screen().includes("/help") === true, "the first frame");
    await active.press("/effort low", RETURN);
    await until(() => active?.screen().includes("effort → low") === true, "the effort to be set");
    await active.press("say hi", RETURN);
    await until(() => active?.screen().includes("thinking lightly") === true, "the answer");
    await until(() => active?.frame().includes("· ready") === true, "the turn to finish");

    await active.press(ETX, ETX);
    expect(await chat).toBe(0);

    const turn = active.provider.requests.find((body) => body.stream === true);
    expect(turn?.reasoning_effort).toBe("low");
    const log = active.records()[0] ?? [];
    expect(log).toContainEqual(expect.objectContaining({ type: "meta", meta: { reasoning: "low" } }));
  }, 30_000);

  /**
   * The whole answer was "150000.", which markdown reads as an empty list
   * item — and the frame showed a turn with nothing in it.
   */
  test("an answer that is only a number and a full stop is on the screen", async () => {
    active = await harness([{ text: "150000." }]);
    const chat = active.start();

    await until(() => active?.screen().includes("/help") === true, "the first frame");
    await active.press("which line", RETURN);
    await until(() => active?.screen().includes("150000.") === true, "the answer");
    await until(() => active?.frame().includes("· ready") === true, "the turn to finish");

    await active.press(ETX, ETX);
    expect(await chat).toBe(0);
  }, 30_000);

  /**
   * Started and left without a word, a chat used to leave a log with nothing
   * in it — and the id of that nothing on the way out, which `--session` then
   * answered with "not found".
   */
  test("leaving without a word leaves no session, and names none", async () => {
    active = await harness([{ text: "never asked" }]);
    const chat = active.start();

    await until(() => active?.screen().includes("/help") === true, "the first frame");
    await active.press(ETX);
    await until(() => active?.frame().includes("again") === true, "the way out to be armed");
    await active.press(ETX);
    expect(await chat).toBe(0);

    expect(active.records()).toEqual([]);
    expect(active.io.stderr()).not.toMatch(/session \S+/);
  }, 30_000);

  /**
   * `/config` against real files, which is the half a fake cannot check: which
   * one it picks.
   *
   * Writing to the wrong layer is silent and reads exactly like "the setting did
   * not save" — the shape of the bug where `config init` wrote to the home
   * directory. So the assertion is the *file*, and that the team's own
   * `config.json` is still the file the team wrote.
   */
  test("/config writes a permission to the project's personal file, not the team's", async () => {
    active = await harness([{ text: "unused" }]);
    const chat = active.start();
    const team = join(active.workspace, ".wraith", "config.json");
    const before = readFileSync(team, "utf8");

    await until(() => active?.screen().includes("/help") === true, "the first frame");

    await active.press("/config", RETURN);
    await until(
      () => active?.frame().includes("writes inside the workspace") === true,
      "the settings list",
    );

    // The first row, then the value: both lists answer to Enter.
    await active.press(RETURN);
    await until(() => active?.frame().includes("allow") === true, "the value list");
    await active.press("2");

    await until(
      () => active?.screen().includes("written to") === true,
      "the screen to name the file it wrote",
    );

    const personal = join(active.workspace, ".wraith", "config.local.json");
    expect(existsSync(personal)).toBe(true);
    expect(JSON.parse(readFileSync(personal, "utf8"))).toMatchObject({
      permissions: { workspaceWrites: "allow" },
    });
    // Untouched, byte for byte: a screen that edits the shared file would send
    // one person's preference to everybody's checkout.
    expect(readFileSync(team, "utf8")).toBe(before);

    await active.press(ETX, ETX);
    expect(await chat).toBe(0);
  }, 30_000);

  /**
   * The regression a second assembly exists for. Switching the model has
   * to keep the conversation *and* go through a real second assembly, because
   * there is no setter for the model an agent was built with.
   */
  test("/model switches mid-session without losing the history", async () => {
    active = await harness([{ text: "first answer" }, { text: "second answer" }]);
    const chat = active.start();

    await until(() => active?.screen().includes("/help") === true, "the first frame");
    await active.press("one", RETURN);
    await until(() => active?.screen().includes("first answer") === true, "the first answer");
    // Waiting for the answer is not waiting for the turn: the log is still
    // being written and `/model` refuses mid-turn, on purpose.
    await until(() => active?.frame().includes("· ready") === true, "the turn to finish");

    await active.press("/model quick", RETURN);
    await until(() => active?.screen().includes("local:other-model") === true, "the new model");

    await active.press("two", RETURN);
    await until(() => active?.screen().includes("second answer") === true, "the second answer");
    // A running turn would take the first `Ctrl+C` for itself.
    await until(() => active?.frame().includes("· ready") === true, "the turn to finish");

    await active.press(ETX, ETX);
    expect(await chat).toBe(0);

    const log = active.records()[0] ?? [];
    // Four messages: both prompts and both answers, in one session.
    expect(log.filter((record) => record.type === "message").length).toBe(4);

    // The second request carried the first exchange, so the switch did not
    // start the conversation over.
    const last = active.provider.requests.at(-1) as { messages?: unknown[] } | undefined;
    expect((last?.messages ?? []).length).toBeGreaterThan(2);

    // And it really was a different model, not just a different label.
    const models = active.provider.requests.map((request) => request.model);
    expect(models).toContain("test-model");
    expect(models).toContain("other-model");
  }, 30_000);

  /**
   * Where a pick is kept, asserted on the files: the user's own, never the
   * project's. A default written into one repository was the bug — every other
   * directory then started with "No model selected". And the project
   * here pins its own model, so the save changes nothing in this directory:
   * that has to be said, or it reads as "the setting did not save".
   */
  test("/model keeps the pick in the user's file, and says when the project's own outranks it", async () => {
    active = await harness([{ text: "unused" }]);
    const chat = active.start();
    const team = join(active.workspace, ".wraith", "config.json");
    const before = readFileSync(team, "utf8");

    await until(() => active?.screen().includes("/help") === true, "the first frame");
    await active.press("/model quick", RETURN);
    await until(
      () => active?.screen().includes("saved as your default") === true,
      "the screen to name the file it wrote",
    );

    expect(JSON.parse(readFileSync(join(active.home, "config.json"), "utf8"))).toMatchObject({
      defaultModel: "quick",
    });
    expect(readFileSync(team, "utf8")).toBe(before);
    expect(existsSync(join(active.workspace, ".wraith", "config.local.json"))).toBe(false);
    expect(active.screen()).toContain("says local:test-model");

    await active.press(ETX, ETX);
    expect(await chat).toBe(0);
  }, 30_000);

  /**
   * The flag was parsed and dropped, so `chat --model x` answered "No model
   * selected … or pass --model". Asserted on the request: a label on screen
   * would pass just as well with the default model behind it.
   */
  test("--model starts the chat on that model and writes nothing down", async () => {
    active = await harness([{ text: "from the other one" }], { model: "quick" });
    const chat = active.start();

    await until(() => active?.screen().includes("/help") === true, "the first frame");
    await active.press("hello", RETURN);
    await until(() => active?.screen().includes("from the other one") === true, "the answer");
    await until(() => active?.frame().includes("· ready") === true, "the turn to finish");

    await active.press(ETX, ETX);
    expect(await chat).toBe(0);

    expect(active.provider.requests.map((request) => request.model)).toContain("other-model");
    expect(active.provider.requests.map((request) => request.model)).not.toContain("test-model");
    expect(existsSync(join(active.home, "config.json"))).toBe(false);
  }, 30_000);

  /**
   * No `defaultModel` anywhere used to end the command before a frame was
   * drawn, with the search that fixes it on the far side of the exit. Driven to
   * the end — a model named, kept, and answering — because "the front end
   * started" would pass for one that then could not be used.
   */
  test("with no model configured the chat starts, takes one, and carries on", async () => {
    active = await harness([{ text: "picked and answered" }], {
      config: { defaultModel: undefined, models: {} },
    });
    const chat = active.start();

    await until(
      () => active?.screen().includes("no model selected yet") === true,
      "the front end to start without a model",
    );
    // `/model ` is already on the line; with no catalog there is nothing to
    // list, so the reference is finished by hand.
    await active.press("local:other-model", RETURN);
    await until(
      () => active?.screen().includes("saved as your default") === true,
      "the pick to be kept",
    );

    await active.press("hello", RETURN);
    await until(() => active?.screen().includes("picked and answered") === true, "the answer");
    await until(() => active?.frame().includes("· ready") === true, "the turn to finish");

    await active.press(ETX, ETX);
    expect(await chat).toBe(0);

    expect(JSON.parse(readFileSync(join(active.home, "config.json"), "utf8"))).toMatchObject({
      defaultModel: "local:other-model",
    });
    expect(active.provider.requests.map((request) => request.model)).toContain("other-model");
  }, 30_000);

  /**
   * A fresh install, driven to its first answer in one process.
   *
   * Each step of this used to stop short: a model picked and an error about a
   * key, a key stored and "takes effect the next time wraith starts". So the
   * assertion that matters is the last one — the request arrived **with the
   * key typed into the screen** — and it is on the header rather than on the
   * answer, because an answer would arrive just the same from a provider that
   * never needed one. The registry reads keys when it is made; this passes
   * only if the host made a new one after the key was stored.
   */
  test("with nothing connected: a provider, its key, a model, and an answer — no restart", async () => {
    active = await harness([{ text: "connected and answered" }], {
      key: false,
      configFor: (baseURL) => ({
        // The type that refuses to work without a key.
        providers: { local: { type: "openrouter", baseURL } },
        capabilities: { source: "off" },
        compaction: { enabled: false },
      }),
    });
    const chat = active.start();

    await until(
      () => active?.screen().includes("no provider is connected yet") === true,
      "the front end to start with nothing connected",
    );
    await until(() => active?.frame().includes("needs an API key") === true, "the provider list");
    // A sign-in nobody added yet is offered beside the configured one.
    expect(active.frame()).toContain("codex");

    await active.press(RETURN);
    await until(() => active?.frame().includes("key for local") === true, "the key field");
    await active.press("sk-typed-into-the-screen", RETURN);
    await until(() => active?.screen().includes("key for local stored") === true, "the key to be stored");

    // No catalog in this test, so the model is finished by hand after `local:`.
    await until(() => active?.frame().includes("/model local:") === true, "the model search");
    await active.press("test-model", RETURN);
    await until(() => active?.screen().includes("saved as your default") === true, "the pick to be kept");

    await active.press("hello", RETURN);
    await until(() => active?.screen().includes("connected and answered") === true, "the answer");
    await until(() => active?.frame().includes("· ready") === true, "the turn to finish");

    await active.press(ETX, ETX);
    expect(await chat).toBe(0);

    expect(active.provider.authorizations).toContain("Bearer sk-typed-into-the-screen");
    expect(active.screen()).not.toContain("sk-typed-into-the-screen");
    expect(active.screen()).not.toContain("next time");
    expect(JSON.parse(readFileSync(join(active.home, "config.json"), "utf8"))).toMatchObject({
      defaultModel: "local:test-model",
    });
  }, 30_000);

  /**
   * What the owner of the repository ran into by hand: signed out, with a
   * default model still pointing at that provider. The build succeeds — a
   * sign-in is read when a request is made — so the start looked ordinary and
   * the first message came back `config/not-signed-in`. Through the real
   * assembly, because the question "can this model's provider answer" is put
   * to the real registry and the real sign-in directory.
   */
  test("a default model on a provider nobody is signed in to opens the provider list", async () => {
    active = await harness([{ text: "unused" }], {
      key: false,
      configFor: () => ({
        providers: { codex: { type: "openai-codex" } },
        defaultModel: "codex:gpt-test",
        capabilities: { source: "off" },
        compaction: { enabled: false },
      }),
    });
    const chat = active.start();

    await until(
      () => active?.screen().includes("codex is not signed in") === true,
      "the start to notice the missing sign-in",
    );
    await until(
      () => active?.frame().includes("sign in with the browser") === true,
      "the provider list",
    );
    // Nothing was sent to find this out.
    expect(active.provider.requests).toHaveLength(0);

    await active.press(ESC);
    await until(() => active?.frame().includes("connect a provider") === false, "the list to close");
    await active.press(ETX, ETX);
    expect(await chat).toBe(0);
  }, 30_000);

  /**
   * The whole of step 4, end to end and through the real assembly.
   *
   * Everything below the keystroke is genuine here — the delegating policy, the
   * chain composed once and consulted per call, a real classifier over a real
   * HTTP endpoint — which matters because the seam is invisible from any one
   * layer: the mode a *fake* builder reads late looks the same as one it reads
   * early until something actually asks twice.
   *
   * The assertion is on **who decided**, not on whether the files appeared. A
   * test on the effect alone goes green for the wrong reason the moment a
   * handler falls silent instead of answering, which is exactly the shape of
   * the mistake. And it is asserted against the *log*, because a field in
   * an event is not a field on disk — two sets of types with a road between
   * them, and nothing standing astride it but a test like this one.
   */
  test("Shift+Tab mid-turn hands the next call to the classifier, and the log says so", async () => {
    active = await harness(
      [
        { toolCall: { name: "write_file", arguments: { path: "one.txt", content: "1\n" } } },
        { toolCall: { name: "write_file", arguments: { path: "two.txt", content: "2\n" } } },
        { text: "both written" },
      ],
      // The judge answers first — it is asked during the turn, and the session
      // is not named until the turn is over.
      { answers: ["allow", "Two files"] },
    );
    const chat = active.start();

    await until(() => active?.screen().includes("/help") === true, "the first frame");
    await active.press("write two files", RETURN);
    await until(() => active?.screen().includes("wants to run") === true, "the first card");

    // The mode moves while the turn is running and a card is on screen. Before
    // this step the key answered "later" and the card kept waiting.
    await active.press(SHIFT_TAB);
    // The mode shows in the chrome, not in the conversation (step 9), so the
    // current frame is what has to carry it.
    await until(() => active?.frame().includes("auto") === true, "the mode change");
    expect(active.frame()).toContain("wants to run");

    // The open card was asked under the old mode, so a person still answers it.
    await active.press(RETURN);
    await until(() => active?.screen().includes("both written") === true, "the rest of the turn");

    // The same regression as in `run`, on the other front end: the tools reach
    // the formatter, or every call reads as its arguments. The result
    // line is the half a card never shows, so it can only come from the wire.
    expect(active.screen()).toContain("write_file(two.txt)");
    expect(active.screen()).toContain("created, 1 line");
    await until(() => active?.frame().includes("· ready") === true, "the turn to finish");

    await active.press(ETX, ETX);
    expect(await chat).toBe(0);

    const log = active.records()[0] ?? [];
    const approvals = log.filter((record) => record.type === "approval");
    expect(approvals.map((record) => record.decidedBy)).toEqual(["user", "classifier"]);
    expect(approvals[1]).toMatchObject({ toolName: "write_file", decision: "approved" });

    expect(readFileSync(join(active.workspace, "two.txt"), "utf8")).toBe("2\n");
  }, 30_000);

  /**
   * `Ctrl+O` then `e`, through the real assembly.
   *
   * The reader itself is covered next door; what only this level can show is
   * that `chat.ts` hands over an editor at all. `$EDITOR` and a temporary file
   * are the disk and the environment, which `apps/tui` may not touch, so
   * the whole capability is one optional field — and an optional field nobody
   * fills is a key that silently says "not available in this front end".
   */
  test("Ctrl+O hands the conversation to $EDITOR", async () => {
    // Inert on both platforms, and an editor that exits at once is the case
    // the file is deliberately left behind for.
    active = await harness([{ text: "hello from the fake" }], {
      fullscreen: true,
      editor: process.platform === "win32" ? "rem" : "true",
    });
    const chat = active.start();

    await until(() => active?.screen().includes("/help") === true, "the first frame");
    await active.press("say hi", RETURN);
    // The footer offers quitting only between turns. The answer is drawn before the
    // turn ends, and the `Ctrl+C` below would cancel the turn instead of quitting.
    const now = (): string =>
      screenOf(active?.terminal.output() ?? "", { columns: 100, rows: 30 }).rows.join("\n");
    await until(
      () => now().includes("hello from the fake") && now().includes("Ctrl+C:quit"),
      "the turn to finish",
    );

    const file = join(tmpdir(), `wraith-transcript-${String(process.pid)}.txt`);
    rmSync(file, { force: true });

    await active.press(String.fromCharCode(15), "e");
    // The file exists, empty, before the text is written into it.
    await until(
      () => existsSync(file) && readFileSync(file, "utf8").includes("hello from the fake"),
      "the transcript file",
    );

    const text = readFileSync(file, "utf8");
    expect(text).toContain("hello from the fake");
    // Stripped: escapes are what make a line legible on a screen and noise in
    // a file somebody is about to read.
    expect(text).not.toContain(String.fromCharCode(27));
    rmSync(file, { force: true });

    // And the front end came back. Waiting for it is not politeness: while the
    // tree is down nothing reads stdin, so keys sent now arrive together in one
    // chunk afterwards — and two `Ctrl+C` in one chunk count as one press.
    await active.press("still here");
    await until(() => active?.frame().includes("still here") === true, "the composer again");

    await active.press(ETX, ETX);
    expect(await chat).toBe(0);
  }, 30_000);
});
