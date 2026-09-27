import { describe, expect, test } from "bun:test";
import { fakeTerminal, plainText, type FakeTerminal } from "@wraith-ai/testing";
import { startTui } from "../src/main";
import { fakeDeps, type FakeWorkspace } from "./fake-deps";

/**
 * `Ctrl+O` — the way back to lines the alternate screen has taken away.
 *
 * The assertions worth having are the ones about text that was never on the
 * screen: the viewport test next door proves the top of a long answer is never
 * written at all, so a reader that reaches it, and a dump that hands it to the
 * terminal, are the two things that cannot pass by accident.
 */

const ESC = String.fromCharCode(27);
const ETX = String.fromCharCode(3);
const CTRL_O = String.fromCharCode(15);
const RETURN = "\r";

/** Forty paragraphs, so the top of the answer is far off a 24-row screen. */
const LONG_ANSWER = Array.from({ length: 40 }, (_, index) =>
  `line-${String(index + 1).padStart(2, "0")}`,
).join("\n\n");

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

/** A long answer on screen, with its opening lines scrolled out of existence. */
async function withLongAnswer(
  overrides: Partial<Parameters<typeof startTui>[0]> = {},
): Promise<Running> {
  const running = await open(await fakeDeps({ steps: [{ text: LONG_ANSWER }] }), overrides);

  await press(running, "say a lot", RETURN);
  await until(() => running.screen().includes("line-40"), "the answer", running.screen);
  expect(running.screen()).not.toContain("line-01");

  return running;
}

describe("the transcript reader", () => {
  test("opens over the conversation and gives the frame back on Esc", async () => {
    const running = await withLongAnswer();

    await press(running, CTRL_O);
    await until(
      () => running.screen().includes("[ scrollback"),
      "the reader's key line",
      running.screen,
    );

    const closed = running.mark();
    await press(running, ESC);
    // A lone `Esc` and the key after it arrive in one read when they are five
    // milliseconds apart, and one read beginning with `Esc` is how a terminal
    // says `Alt+h`. The same hazard as typing fast enough to look like a paste.
    await new Promise((resolve) => setTimeout(resolve, 60));

    // The composer is back, and it takes characters again — which is the half
    // that would stay broken if the reader only stopped drawing.
    await press(running, "hello");
    await until(() => running.since(closed).includes("hello"), "the composer", () =>
      running.since(closed),
    );

    await press(running, ETX, ETX);
    expect(await running.exit).toBe(130);
  });

  test("a search brings back a line the viewport never drew", async () => {
    const running = await withLongAnswer();

    await press(running, CTRL_O, "/");
    await until(() => running.screen().includes("search /"), "the search box", running.screen);

    await press(running, ..."line-01".split(""), RETURN);
    // Waiting on the counter rather than on the term, and the difference is the
    // whole of why this test used to fail under load: the search box echoes
    // what is typed, so `search /line-01` puts the term on screen *before*
    // `Enter` has done anything. A predicate the query satisfies by itself is a
    // predicate that returns while the reader is still where it was, and the
    // assertion under it then runs too early.
    await until(
      () => running.screen().includes(`1/1 for "line-01"`),
      "the search to report its one match",
      running.screen,
    );
    // The counter is also the proof it was a search and not a scroll that
    // happened to land there: a reader that ignored the query would still be at
    // the bottom, and one that found nothing would say so here.
    expect(running.screen()).toContain("line-01");

    await press(running, ETX, ETX);
    expect(await running.exit).toBe(130);
  });

  // A paste reaches `usePaste` and never `useInput`, so the box only gets it if
  // the paste is routed the way typing is (§M7.6, point 7).
  test("a pasted query lands in the search box, not in the composer under it", async () => {
    const running = await withLongAnswer();

    await press(running, CTRL_O, "/");
    await until(() => running.screen().includes("search /"), "the search box", running.screen);

    await press(running, `${ESC}[200~line-01\r\n${ESC}[201~`, RETURN);
    await until(
      () => running.screen().includes(`1/1 for "line-01"`),
      "the search to report its one match",
      running.screen,
    );

    await press(running, ETX, ETX);
    expect(await running.exit).toBe(130);
  });

  test("a query that matches nothing says so instead of jumping somewhere", async () => {
    const running = await withLongAnswer();

    await press(running, CTRL_O, "/", ..."nowhere".split(""), RETURN);
    await until(
      () => running.screen().includes(`no match for "nowhere"`),
      "the empty result",
      running.screen,
    );

    await press(running, ETX, ETX);
    expect(await running.exit).toBe(130);
  });

  test("n walks the matches and wraps", async () => {
    const running = await withLongAnswer();

    // "line-" is in all forty paragraphs, so this is the case where stepping
    // is the only way through the results.
    await press(running, CTRL_O, "/", ..."line-".split(""), RETURN);
    await until(() => running.screen().includes(`1/40`), "the first match", running.screen);

    const stepped = running.mark();
    await press(running, "n");
    await until(() => running.since(stepped).includes("2/40"), "the second match", () =>
      running.since(stepped),
    );

    const wrapped = running.mark();
    await press(running, "N", "N");
    await until(() => running.since(wrapped).includes("40/40"), "the wrap backwards", () =>
      running.since(wrapped),
    );

    await press(running, ETX, ETX);
    expect(await running.exit).toBe(130);
  });
});

describe("the two escapes from the alternate screen", () => {
  /**
   * The one that matters most: in the alternate screen there is no scrollback
   * to copy from, so the whole conversation has to be written where the
   * terminal keeps it — including the rows the viewport has never drawn.
   */
  test("[ writes the whole conversation where the terminal can scroll it", async () => {
    const running = await withLongAnswer();

    await press(running, CTRL_O, "[");
    await until(
      () => running.screen().includes("line-01"),
      "the top of the answer written to the terminal",
      running.screen,
    );

    // And the application came back: the dump takes the tree down, so a frame
    // that never returned would look identical up to the assertion above.
    const back = running.mark();
    await press(running, "still here");
    await until(() => running.since(back).includes("still here"), "the composer again", () =>
      running.since(back),
    );

    await press(running, ETX, ETX);
    expect(await running.exit).toBe(130);
  });

  test("e hands the conversation to the editor, stripped", async () => {
    const opened: string[] = [];
    const running = await withLongAnswer({
      editor: { needsTerminal: true, open: async (text) => void opened.push(text) },
    });

    await press(running, CTRL_O, "e");
    await until(() => opened.length > 0, "the editor", running.screen);

    const text = opened[0] ?? "";
    expect(text).toContain("line-01");
    expect(text).toContain("line-40");
    // Escapes are what makes a line legible on a screen and noise in a file.
    expect(text).not.toContain(ESC);

    // Wait for the front end before sending anything else: while the tree is
    // down nothing reads stdin, so keys queue up and arrive in one chunk — and
    // two `Ctrl+C` in one chunk count as one press.
    const back = running.mark();
    await press(running, "still here");
    await until(() => running.since(back).includes("still here"), "the composer again", () =>
      running.since(back),
    );

    await press(running, ETX, ETX);
    expect(await running.exit).toBe(130);
  });

  /**
   * The complaint this branch answers: on Windows the default editor is
   * Notepad, which opens a window — and taking the frame down for it blanked
   * the conversation, opened Notepad, and brought the frame back when it
   * closed. Nothing about that needed the screen.
   */
  test("an editor with its own window does not take the frame away", async () => {
    const opened: string[] = [];
    const running = await withLongAnswer({
      editor: { needsTerminal: false, open: async (text) => void opened.push(text) },
    });

    await press(running, CTRL_O, "e");
    await until(() => opened.length > 0, "the editor", running.screen);
    expect(opened[0] ?? "").toContain("line-01");

    // The reader is still open, which is the whole difference: `/` only opens
    // a search box when it is. An assertion on the frame never coming down
    // would pass just as well against one that came down and went back up.
    await press(running, "/");
    await until(() => running.screen().includes("search /"), "the search box", running.screen);

    await press(running, ETX, ETX);
    expect(await running.exit).toBe(130);
  });

  test("without a host editor the key says so rather than doing nothing", async () => {
    const running = await withLongAnswer();

    await press(running, CTRL_O, "e");
    await until(
      () => running.screen().includes("no editor available"),
      "the refusal",
      running.screen,
    );

    await press(running, ETX, ETX);
    expect(await running.exit).toBe(130);
  });
});

describe("the classic frame", () => {
  /**
   * There the transcript *is* the terminal's scrollback, so a reader would draw
   * a second copy of the conversation underneath the first. Saying so is the
   * honest answer, and it is the same shape as `/tui` with no argument.
   */
  test("Ctrl+O points at the scrollback the terminal already has", async () => {
    const running = await open(await fakeDeps(), { mode: "classic" });

    await press(running, CTRL_O);
    await until(
      () => running.screen().includes("terminal's own scrollback"),
      "the answer in the classic frame",
      running.screen,
    );

    await press(running, ETX, ETX);
    expect(await running.exit).toBe(130);
  });
});

describe("a question outranks the reader", () => {
  /**
   * Both want the arrows and `Enter`. A card opening behind an open reader
   * would be answered by keys the reader was eating — or worse, answered by
   * accident when somebody pressed `Enter` to run a search.
   */
  test("an approval card closes it", async () => {
    const running = await open(
      await fakeDeps({
        steps: [
          { toolCalls: [{ toolCallId: "c1", toolName: "probe", input: {} }] },
          { text: "all done" },
        ],
      }),
    );

    await press(running, "go", RETURN);
    await until(() => running.screen().includes("wants to run"), "the card", running.screen);

    const asked = running.mark();
    await press(running, CTRL_O);
    await press(running, RETURN);
    // The footer's quit key, not the answer: a running turn would take the
    // first `Ctrl+C` for itself (§8.3.1).
    await until(() => running.since(asked).includes("Ctrl+C:quit"), "the turn to finish", () =>
      running.since(asked),
    );
    expect(running.since(asked)).toContain("all done");

    await press(running, ETX, ETX);
    expect(await running.exit).toBe(130);
  });
});
