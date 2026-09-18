import { describe, expect, test } from "bun:test";
import { fakeTerminal, plainText, type FakeTerminal } from "@wraith-ai/testing";
import { startTui } from "../src/main";
import { fakeDeps, type FakeWorkspace } from "./fake-deps";

/**
 * The fullscreen frame, driven through streams that are not a terminal.
 *
 * The assertion that matters is negative: a line far above the fold must never
 * be *written at all*, because a viewport that quietly hands the whole
 * transcript to Ink still looks right on a short conversation and falls over on
 * a long one. Checking the last frame would not catch it; checking everything
 * ever written does.
 */

const ESC = String.fromCharCode(27);
const ETX = String.fromCharCode(3);
const RETURN = "\r";
const BACKSPACE = String.fromCharCode(0x7f);
const PAGE_UP = `${ESC}[5~`;
/** `Ctrl+End`, in the modifier encoding xterm uses: 5 is control. */
const CTRL_END = `${ESC}[1;5F`;
/** SGR mouse reports: 64 is the wheel turning up, 65 down. */
const WHEEL_UP = `${ESC}[<64;10;5M`;
const WHEEL_DOWN = `${ESC}[<65;10;5M`;
const CLICK = `${ESC}[<0;10;5M`;

/** Forty paragraphs, so the top of the answer is far off a 24-row screen. */
const LONG_ANSWER = Array.from({ length: 40 }, (_, index) =>
  `line-${String(index + 1).padStart(2, "0")}`,
).join("\n\n");

async function until(predicate: () => boolean, what: string, screen: () => string): Promise<void> {
  for (let attempt = 0; attempt < 600; attempt += 1) {
    if (predicate()) return;
    await new Promise((resolve) => setTimeout(resolve, 2));
  }
  throw new Error(`timed out waiting for ${what}\n--- last frame ---\n${screen()}`);
}

interface Running {
  terminal: FakeTerminal;
  exit: Promise<number>;
  /** Everything written so far, escapes removed. */
  screen(): string;
  /** A point in the write stream, to ask what has been drawn since. */
  mark(): number;
  /**
   * Everything written after a mark.
   *
   * Not "the last few writes", which is what this used to be: Ink writes a
   * whole frame when much of it changes and an eight-byte cursor move when
   * little does, so a fixed window of writes is a window of unpredictable
   * content. Asking "what appeared after this moment" does not care.
   */
  since(mark: number): string;
}

async function press(running: Running, ...keys: readonly string[]): Promise<void> {
  for (const key of keys) {
    running.terminal.type(key);
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
}

/**
 * Waits until the application stops writing.
 *
 * The cost tests below count writes, and a mark taken while the frame is still
 * settling counts somebody else's work as the keystroke's.
 */
async function settle(running: Running): Promise<void> {
  for (let attempt = 0; attempt < 100; attempt += 1) {
    const before = running.mark();
    await new Promise((resolve) => setTimeout(resolve, 40));
    if (running.mark() === before) return;
  }
  throw new Error("the frame never stopped redrawing");
}

/** Raw bytes written after a mark — escapes included, because they are the cost. */
function bytesSince(running: Running, mark: number): number {
  return running.terminal.frames().slice(mark).join("").length;
}

async function open(
  workspace: FakeWorkspace,
  overrides: Partial<Parameters<typeof startTui>[0]> = {},
): Promise<Running> {
  const terminal = fakeTerminal({ columns: 80, rows: 24 });
  const exit = startTui({
    ...workspace.deps,
    mode: "fullscreen",
    stdin: terminal.stdin,
    stdout: terminal.stdout,
    ...overrides,
  });

  const running: Running = {
    terminal,
    exit,
    screen: () => plainText(terminal.output()),
    mark: () => terminal.frames().length,
    since: (mark) => plainText(terminal.frames().slice(mark).join("")),
  };
  await until(
    () => running.screen().includes("/help for commands"),
    "the first frame",
    running.screen,
  );
  return running;
}

describe("the fullscreen frame", () => {
  test("draws only what fits, and reaches the rest with the keyboard", async () => {
    const running = await open(await fakeDeps({ steps: [{ text: LONG_ANSWER }] }));

    await press(running, "say a lot", RETURN);
    await until(() => running.screen().includes("line-40"), "the end of the answer", running.screen);

    // The top of the answer never reached the terminal: it is above the window,
    // and in the alternate screen there is no scrollback to have put it in.
    expect(running.screen()).not.toContain("line-01");

    const scrolled = running.mark();
    // Paged rather than jumped, and counted rather than guessed: how many pages
    // the answer takes depends on how much of the frame the chrome is using.
    for (let page = 0; page < 20 && !running.screen().includes("line-01"); page += 1) {
      await press(running, PAGE_UP);
    }
    await until(() => running.screen().includes("line-01"), "the top after paging up", running.screen);
    // Scrolled up, so the frame has to say how much is below — otherwise there
    // is no sign that the newest words are still arriving off-screen.
    expect(running.since(scrolled)).toContain("more");

    // Jumping back means following again — asserted by the newest line coming
    // back, which is evidence, rather than by the marker being absent from a
    // diff, which anything would satisfy.
    const jumped = running.mark();
    await press(running, CTRL_END);
    await until(
      () => running.since(jumped).includes("line-40"),
      "the newest line after jumping back to the bottom",
      () => running.since(jumped),
    );

    await press(running, ETX, ETX);
    expect(await running.exit).toBe(130);
  });

  test("the composer and the bar stay on screen while the transcript scrolls", async () => {
    const running = await open(await fakeDeps({ steps: [{ text: LONG_ANSWER }] }));

    await press(running, "say a lot", RETURN);
    await until(() => running.screen().includes("line-40"), "the answer", running.screen);

    await press(running, PAGE_UP);
    await until(
      () => running.screen().includes("more"),
      "the marker saying there is more below",
      running.screen,
    );

    // The bar is pinned: scrolling the transcript must not scroll the chrome
    // away, or there is no way to see what the model is costing while reading.
    expect(running.screen()).toContain("stub:vendor/model");

    await press(running, ETX, ETX);
    expect(await running.exit).toBe(130);
  });
});

/**
 * What a keystroke costs.
 *
 * Both of these are performance properties, and a performance property nobody
 * asserts is one the next change quietly removes — neither shows up as a wrong
 * frame, only as a front end that lags when a key is held down. They are
 * written as ratios and as "nothing at all" rather than as byte budgets, so
 * they survive an Ink upgrade that changes the escapes.
 */
describe("what a keystroke costs", () => {
  test("a key that changes nothing draws nothing", async () => {
    const running = await open(await fakeDeps({ steps: [{ text: LONG_ANSWER }] }), {
      mouse: true,
      scrollSpeed: 5,
    });

    await press(running, "say a lot", RETURN);
    await until(() => running.screen().includes("line-40"), "the answer", running.screen);
    await settle(running);

    // Backspace on an empty composer, and the wheel already at the bottom of
    // the transcript: two keys somebody holds down, neither of which can change
    // anything. Every one of them used to buy a repaint of the whole screen.
    const idle = running.mark();
    await press(running, BACKSPACE, BACKSPACE, BACKSPACE, WHEEL_DOWN, WHEEL_DOWN);
    await settle(running);

    expect(bytesSince(running, idle)).toBe(0);

    await press(running, ETX, ETX);
    expect(await running.exit).toBe(130);
  });

  /**
   * The invariant reversed, and deliberately (§8.3.2).
   *
   * This used to assert that one changed line cost far less than a whole
   * screen, which is what incremental rendering buys. That is precisely what
   * ConPTY mishandles — it coalesces the positioned writes and leaves the old
   * rows on screen — so the front end now writes the whole frame every time,
   * and the property worth guarding is the opposite one: a keystroke's frame
   * carries the rows that did *not* change.
   *
   * Asserted on the status bar, because nothing about it moves when a
   * character is typed. An incremental frame would not mention it at all.
   */
  test("every frame is a whole screen, including what did not change", async () => {
    const running = await open(await fakeDeps({ steps: [{ text: LONG_ANSWER }] }));

    await press(running, "say a lot", RETURN);
    await until(() => running.screen().includes("line-40"), "the answer", running.screen);
    await settle(running);

    const typing = running.mark();
    await press(running, "x");
    await until(() => running.since(typing).includes("x"), "the typed character", () =>
      running.since(typing),
    );
    await settle(running);

    const frame = running.since(typing);
    expect(frame).toContain("stub:vendor/model");
    expect(frame).toContain("line-40");

    await press(running, ETX, ETX);
    expect(await running.exit).toBe(130);
  });
});

describe("the wheel", () => {
  /**
   * The bug this replaces: with the terminal in charge of the wheel, scrolling
   * inside the alternate screen scrolls the *primary* buffer — the shell and
   * the command that launched us. Turning the wheel showed the last thing typed
   * at the prompt instead of the conversation, which reads as "the app scrolled
   * and lost the chat".
   */
  test("scrolls the conversation, not the terminal behind it", async () => {
    const running = await open(await fakeDeps({ steps: [{ text: LONG_ANSWER }] }), {
      mouse: true,
      scrollSpeed: 5,
    });

    await press(running, "say a lot", RETURN);
    await until(() => running.screen().includes("line-40"), "the answer", running.screen);
    expect(running.screen()).not.toContain("line-01");

    // Comfortably more than the transcript is tall. Over-scrolling is safe —
    // the offset is clamped at the top — and a count that only just reaches
    // would turn this into a test of the scroll speed.
    for (let turn = 0; turn < 30; turn += 1) await press(running, WHEEL_UP);
    await until(
      () => running.screen().includes("line-01"),
      "the top of the answer after scrolling up",
      running.screen,
    );

    const back = running.mark();
    for (let turn = 0; turn < 40; turn += 1) await press(running, WHEEL_DOWN);
    await until(
      () => running.since(back).includes("line-40"),
      "the newest line again after scrolling back down",
      () => running.since(back),
    );

    await press(running, ETX, ETX);
    expect(await running.exit).toBe(130);
  });

  test("a click is swallowed rather than typed into the composer", async () => {
    const running = await open(await fakeDeps(), { mouse: true });

    const typed = running.mark();
    await press(running, CLICK, "hi");
    await until(() => running.since(typed).includes("hi"), "the typed text", () =>
      running.since(typed),
    );

    // The report itself must not appear anywhere — not in the composer, not
    // anywhere else on screen.
    expect(running.screen()).not.toContain("[<0;10;5M");
    expect(running.screen()).not.toContain("0;10;5");

    await press(running, ETX, ETX);
    expect(await running.exit).toBe(130);
  });
});

describe("/tui", () => {
  test("switches frame without losing the conversation", async () => {
    const running = await open(await fakeDeps({ steps: [{ text: "the answer" }] }), {
      mode: "classic",
    });

    await press(running, "what is it", RETURN);
    await until(() => running.screen().includes("the answer"), "the reply", running.screen);

    // Unmount and mount again with the other alternate-screen setting — Ink
    // will not let that option change under a live instance. Nothing may be
    // lost across the gap, because none of it ever lived in the tree (§8.3).
    const switched = running.mark();
    await press(running, "/tui fullscreen", RETURN);
    await until(
      () => running.since(switched).includes("the answer"),
      "the conversation redrawn in the other frame",
      () => running.since(switched),
    );

    await press(running, "/tui", RETURN);
    await until(
      () => running.screen().includes("frame: fullscreen"),
      "the frame reporting itself",
      running.screen,
    );

    await press(running, ETX, ETX);
    expect(await running.exit).toBe(130);
  });

  test("says why it is classic when the fullscreen frame was refused", async () => {
    const running = await open(await fakeDeps(), {
      mode: "classic",
      frameFallback: "no terminal to take over",
    });

    await press(running, "/tui", RETURN);
    await until(
      () => running.screen().includes("no terminal to take over"),
      "the reason for the fallback",
      running.screen,
    );

    await press(running, ETX, ETX);
    expect(await running.exit).toBe(130);
  });

  test("a frame that drew reports itself, which is what clears the counter", async () => {
    const ready: string[] = [];
    const running = await open(await fakeDeps(), {
      onFrameReady: (mode) => ready.push(mode),
    });

    await until(() => ready.includes("fullscreen"), "the frame to report it drew", running.screen);

    await press(running, ETX, ETX);
    expect(await running.exit).toBe(130);
  });
});
