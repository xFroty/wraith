import { describe, expect, test } from "bun:test";
import { fakeTerminal, plainText, screenOf, type FakeTerminal } from "@wraith-ai/testing";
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
    expect(await running.exit).toBe(0);
  });

  /**
   * The offset counts from the bottom, which makes following free at zero and
   * made every other value drift: a turn arriving below moved the text being
   * read by exactly what it added.
   */
  test("scrolled up, the view stays put while a turn adds lines below it", async () => {
    const next = Array.from({ length: 12 }, (_, index) => `next-${index + 1}`).join("\n\n");
    const workspace = await fakeDeps({ steps: [{ text: LONG_ANSWER }, { text: next }] });
    const running = await open(workspace);
    const grid = () => screenOf(running.terminal.output(), { columns: 80, rows: 24 });
    // The labels, not the rows: the scrollbar's thumb rightly moves when more
    // arrives below, and it is drawn on the same rows.
    const reading = () => grid().rows.flatMap((row) => row.match(/line-\d\d/g) ?? []);
    const idle = () => grid().text.includes("Ctrl+C:quit");

    await press(running, "say a lot", RETURN);
    await until(() => running.screen().includes("line-40") && idle(), "the first turn", running.screen);

    await press(running, PAGE_UP);
    await until(() => grid().text.includes("more below"), "the view scrolled up", () => grid().text);
    const before = reading();
    expect(before.length).toBeGreaterThan(0);

    // The answer is below the window, so the end of the turn is read from the
    // log and the footer rather than from the screen.
    await press(running, "and more", RETURN);
    const logged = async (): Promise<number> =>
      (await workspace.store.get(workspace.deps.session.id))?.messages.length ?? 0;
    for (let attempt = 0; attempt < 600 && !((await logged()) >= 4 && idle()); attempt += 1) {
      await new Promise((resolve) => setTimeout(resolve, 2));
    }
    expect(await logged()).toBe(4);
    await settle(running);

    expect(reading()).toEqual(before);

    // The newest lines were written all along; the way back still reaches them.
    await press(running, CTRL_END);
    await until(() => grid().text.includes("next-12"), "the second answer", () => grid().text);

    await press(running, ETX, ETX);
    expect(await running.exit).toBe(0);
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
    expect(await running.exit).toBe(0);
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
/**
 * The table fix, through the real frame. Rendered at its natural width, a
 * table wider than the screen was wrapped like prose: the rule broke into rows
 * of `─`, and the long cells ran back to column 0 under the first column.
 */
describe("a table wider than the screen", () => {
  const TABLE = [
    "| Feature | Score | Why |",
    "|---|---|---|",
    `| Codebase | 8/10 | ${"clear boundaries between the core and its front ends ".repeat(3).trim()} |`,
    `| Usefulness | 7/10 | ${"the CLI and the TUI both work and sessions resume ".repeat(3).trim()} |`,
    "",
    "After the table.",
  ].join("\n");

  /** The table's rows on a screen, top to bottom — the scrollbar's columns aside. */
  const tableOn = (rows: readonly string[], columns: number): string[] => {
    const top = rows.findIndex((row) => row.includes("Feature"));
    const bottom = rows.findIndex((row) => row.includes("After the table."));
    if (top < 0 || bottom < 0) return [];
    return rows.slice(top, bottom).filter((row) => row.slice(0, columns - 3).trim() !== "");
  };
  /** Where a row's column separators stand, leaving out the accent and the scrollbar. */
  const separators = (row: string, columns: number): number[] =>
    [...row].flatMap((character, at) =>
      (character === "│" || character === "┼") && at > 3 && at < columns - 3 ? [at] : [],
    );

  test("is fitted to the screen, and fitted again when the window narrows", async () => {
    const running = await open(await fakeDeps({ steps: [{ text: TABLE }] }));

    await press(running, "rate it", RETURN);
    await until(() => running.screen().includes("After the table."), "the answer", running.screen);
    await settle(running);

    const wide = tableOn(screenOf(running.terminal.output(), { columns: 80, rows: 24 }).rows, 80);
    expect(wide.length).toBeGreaterThan(4);
    const columns = separators(wide[0] ?? "", 80);
    expect(columns).toHaveLength(2);
    // Every line of it, wrapped cells included, has its separators where the
    // header has them — a cell that ran back to column 0 would not.
    for (const row of wide) expect(separators(row, 80)).toEqual(columns);

    // Taller as well as narrower: fitted to fewer columns the table takes more
    // rows, and a screen that follows the bottom would push its header off.
    const resized = running.mark();
    running.terminal.resize(60, 40);
    const narrowScreen = (): string[] =>
      screenOf(running.terminal.frames().slice(resized).join(""), { columns: 60, rows: 40 }).rows;
    await until(() => tableOn(narrowScreen(), 60).length > 0, "the table after the resize", () =>
      narrowScreen().join("\n"),
    );
    await settle(running);

    const narrow = tableOn(narrowScreen(), 60);
    const narrowColumns = separators(narrow[0] ?? "", 60);
    expect(narrowColumns).toHaveLength(2);
    expect(narrow.length).toBeGreaterThan(wide.length);
    for (const row of narrow) expect(separators(row, 60)).toEqual(narrowColumns);

    await press(running, ETX, ETX);
    expect(await running.exit).toBe(0);
  });
});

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
    expect(await running.exit).toBe(0);
  });

  /**
   * The invariant reversed, and deliberately.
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
    expect(await running.exit).toBe(0);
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
    expect(await running.exit).toBe(0);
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
    expect(await running.exit).toBe(0);
  });
});

/** SGR reports for the left button, from rows and columns counted from zero. */
const pressAt = (row: number, column: number): string => `${ESC}[<0;${column + 1};${row + 1}M`;
const dragTo = (row: number, column: number): string => `${ESC}[<32;${column + 1};${row + 1}M`;
const releaseAt = (row: number, column: number): string => `${ESC}[<0;${column + 1};${row + 1}m`;

/** Where some text is on the screen right now — not where it was ever written. */
function locate(running: Running, text: string): { row: number; column: number } {
  const rows = screenOf(running.terminal.output(), { columns: 80, rows: 24 }).rows;
  for (const [row, content] of rows.entries()) {
    const column = content.indexOf(text);
    if (column !== -1) return { row, column };
  }
  throw new Error(`"${text}" is not on screen\n${rows.join("\n")}`);
}

describe("clicking the composer", () => {
  /**
   * The regression for step 9: the frame gained a rule above and below the
   * composer's text, `hit.ts` kept the old arithmetic, and a click on the text
   * landed on the bottom rule and did nothing. Found while adding selection,
   * by a probe run against the unchanged code.
   */
  test("puts the caret under the pointer", async () => {
    const running = await open(await fakeDeps(), { mouse: true });

    await press(running, "hello");
    await until(() => running.screen().includes("hello"), "the typed text", running.screen);

    const at = locate(running, "hello");
    const typed = running.mark();
    await press(running, pressAt(at.row, at.column + 1), releaseAt(at.row, at.column + 1), "X");
    await until(
      () => running.since(typed).includes("hXello"),
      "the letter typed where the click put the caret",
      () => running.since(typed),
    );

    await press(running, ETX, ETX);
    expect(await running.exit).toBe(0);
  });
});

describe("clicking a menu while a turn runs", () => {
  /**
   * The activity line is a row over the composer that exists only during a turn, so the
   * menu above it sits one row higher than it does between turns.
   */
  test("takes the row under the pointer, not its neighbour", async () => {
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const workspace = await fakeDeps({
      steps: [{ toolCalls: [{ toolCallId: "c1", toolName: "probe", input: {} }] }, { text: "done" }],
      permission: "auto",
      // Held, so the turn stays in its tool with no card over the composer.
      classifier: async () => {
        await gate;
        return { decision: "approved", decidedBy: "classifier", reason: "held for the test" };
      },
    });
    const running = await open(workspace, { mouse: true });

    await press(running, "go", RETURN);
    await until(() => running.screen().includes("Running probe"), "the activity line", running.screen);
    await press(running, "/co");
    await until(() => running.screen().includes("/context"), "the command menu", running.screen);

    const at = locate(running, "/context");
    await press(running, pressAt(at.row, at.column), releaseAt(at.row, at.column));
    const now = (): string =>
      screenOf(running.terminal.output(), { columns: 80, rows: 24 }).rows.join("\n");
    await until(() => !now().includes("/compact"), "the menu to close", now);
    expect(now()).toContain("/context");

    release();
    // The footer offers quitting only between turns. The answer is drawn before the
    // turn ends, and a `Ctrl+C` that lands in that gap cancels instead of quitting.
    await until(
      () => now().includes("done") && now().includes("Ctrl+C:quit"),
      "the turn to finish",
      now,
    );
    await press(running, ETX, ETX);
    expect(await running.exit).toBe(0);
    // A whole turn through the frame, like the screen tests: the default 5 s ran out under load.
  }, 20_000);
});

describe("selecting in the composer", () => {
  test("a drag over typed text copies it", async () => {
    const workspace = await fakeDeps();
    const running = await open(workspace, { mouse: true });

    await press(running, "hello world");
    await until(() => running.screen().includes("hello world"), "the typed text", running.screen);
    await settle(running);

    const at = locate(running, "hello world");
    await press(
      running,
      pressAt(at.row, at.column + 6),
      dragTo(at.row, at.column + 9),
      dragTo(at.row, at.column + 11),
      releaseAt(at.row, at.column + 11),
    );
    await until(() => workspace.copied.length > 0, "the copy", running.screen);

    expect(workspace.copied).toEqual(["world"]);

    // Any key lets go of it; the draft itself is untouched.
    await press(running, "!");
    await until(() => running.screen().includes("hello world!"), "the next key typed", running.screen);

    await press(running, ETX, ETX);
    expect(await running.exit).toBe(0);
  });
});

describe("selecting with the mouse", () => {
  test("a drag copies the words it covered, and says how", async () => {
    const workspace = await fakeDeps({ steps: [{ text: "alpha beta gamma" }] });
    const running = await open(workspace, { mouse: true });

    await press(running, "go", RETURN);
    await until(() => running.screen().includes("alpha beta gamma"), "the answer", running.screen);
    await settle(running);

    const at = locate(running, "alpha beta gamma");
    await press(
      running,
      pressAt(at.row, at.column + 6),
      dragTo(at.row, at.column + 8),
      dragTo(at.row, at.column + 9),
      releaseAt(at.row, at.column + 9),
    );
    await until(() => workspace.copied.length > 0, "the copy", running.screen);

    expect(workspace.copied).toEqual(["beta"]);
    await until(() => running.screen().includes("copied 4 characters"), "the hint", running.screen);
    // The way to the terminal's own selection is named where it is needed.
    expect(running.screen()).toContain("Shift+drag");

    // The selection stays on screen after the copy, and while it does the
    // first `Ctrl+C` copies it rather than arming the way out — so leaving
    // takes three, and the first of them is a second copy.
    await press(running, ETX, ETX, ETX);
    expect(await running.exit).toBe(0);
    expect(workspace.copied).toEqual(["beta", "beta"]);
  });

  /**
   * The point of selecting text rather than cells: the terminal's own
   * selection copies a wrapped paragraph as one line per row, with the
   * accent bar and the pad in front of each.
   */
  test("a paragraph wrapped over two rows comes back as one line", async () => {
    const paragraph = `START ${"word ".repeat(22)}END`;
    const workspace = await fakeDeps({ steps: [{ text: paragraph }] });
    const running = await open(workspace, { mouse: true });

    await press(running, "go", RETURN);
    await until(() => running.screen().includes("END"), "the answer", running.screen);
    await settle(running);

    const start = locate(running, "START");
    const end = locate(running, "END");
    expect(end.row).toBeGreaterThan(start.row);

    await press(
      running,
      pressAt(start.row, start.column),
      dragTo(end.row, end.column + 1),
      dragTo(end.row, end.column + 2),
      releaseAt(end.row, end.column + 2),
    );
    await until(() => workspace.copied.length > 0, "the copy", running.screen);

    expect(workspace.copied).toEqual([paragraph]);

    // Any other key lets go of the selection, and then `Ctrl+C` means leave.
    await press(running, "x", ETX, ETX);
    expect(await running.exit).toBe(0);
  });

  test("with copying on release off, Ctrl+C copies instead of arming the way out", async () => {
    const workspace = await fakeDeps({ steps: [{ text: "alpha beta gamma" }] });
    const running = await open(workspace, { mouse: true, copyOnSelect: false });

    await press(running, "go", RETURN);
    await until(() => running.screen().includes("alpha beta gamma"), "the answer", running.screen);
    await settle(running);

    const at = locate(running, "alpha beta gamma");
    await press(
      running,
      pressAt(at.row, at.column),
      dragTo(at.row, at.column + 4),
      releaseAt(at.row, at.column + 4),
    );
    await until(() => running.screen().includes("Ctrl+C:copy"), "the footer offering a copy", running.screen);
    expect(workspace.copied).toEqual([]);

    await press(running, ETX);
    await until(() => workspace.copied.length > 0, "the copy", running.screen);
    expect(workspace.copied).toEqual(["alpha"]);
    expect(running.screen()).not.toContain("press Ctrl+C again");

    await press(running, ETX, ETX);
    expect(await running.exit).toBe(0);
  });

  test("a plain click selects nothing and copies nothing", async () => {
    const workspace = await fakeDeps({ steps: [{ text: "alpha beta gamma" }] });
    const running = await open(workspace, { mouse: true });

    await press(running, "go", RETURN);
    await until(() => running.screen().includes("alpha beta gamma"), "the answer", running.screen);

    const at = locate(running, "alpha beta gamma");
    await press(running, pressAt(at.row, at.column + 2), releaseAt(at.row, at.column + 2), "hi");
    await until(() => running.screen().includes("hi"), "the typed text", running.screen);
    await settle(running);

    expect(workspace.copied).toEqual([]);

    await press(running, ETX, ETX);
    expect(await running.exit).toBe(0);
  });
});

describe("/copy", () => {
  /** The source, not the drawing: a pasted code block needs its backticks. */
  test("copies the last answer as the model wrote it", async () => {
    const answer = "**bold** and `code`";
    const workspace = await fakeDeps({ steps: [{ text: answer }] });
    const running = await open(workspace);

    await press(running, "go", RETURN);
    await until(() => running.screen().includes("code"), "the answer", running.screen);
    // The answer on screen is not the turn finished: the session only holds
    // the message once the turn has closed, and `/copy` reads the session. The
    // footer on the screen *now* says which it is.
    await until(
      () => screenOf(running.terminal.output(), { columns: 80, rows: 24 }).text.includes("Ctrl+C:quit"),
      "the turn to close",
      running.screen,
    );
    await press(running, "/copy", RETURN);
    await until(() => workspace.copied.length > 0, "the copy", running.screen);

    expect(workspace.copied).toEqual([answer]);

    await press(running, ETX, ETX);
    expect(await running.exit).toBe(0);
  });

  test("says so when there is nothing to copy", async () => {
    const workspace = await fakeDeps();
    const running = await open(workspace);

    await press(running, "/copy", RETURN);
    await until(() => running.screen().includes("nothing to copy"), "the refusal", running.screen);
    expect(workspace.copied).toEqual([]);

    await press(running, ETX, ETX);
    expect(await running.exit).toBe(0);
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
    // lost across the gap, because none of it ever lived in the tree.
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
    expect(await running.exit).toBe(0);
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
    expect(await running.exit).toBe(0);
  });

  test("a frame that drew reports itself, which is what clears the counter", async () => {
    const ready: string[] = [];
    const running = await open(await fakeDeps(), {
      onFrameReady: (mode) => ready.push(mode),
    });

    await until(() => ready.includes("fullscreen"), "the frame to report it drew", running.screen);

    await press(running, ETX, ETX);
    expect(await running.exit).toBe(0);
  });
});
