import { describe, expect, test } from "bun:test";
import { fakeTerminal, screenOf } from "@wraith-ai/testing";
import { startTui } from "../src/main";
import { fakeDeps } from "./fake-deps";
import type { FrameMode } from "../src/state";

/**
 * What the terminal is showing, rather than what was ever written to it.
 *
 * Every other frontend test here asks the second question, and for most bugs
 * that is enough. It is not enough for a stale row: a front end that draws
 * correctly writes the status bar hundreds of times, and one that leaves a copy
 * behind writes nothing unusual at all. Only the screen state tells them apart,
 * which is what `screenOf` is for.
 *
 * The invariant below is deliberately crude — *one* status bar, ever — because
 * the failure it guards against is not a wrong value in the bar but a second
 * bar sitting above it, left over from a frame that was supposed to be erased.
 */

const ESC = String.fromCharCode(27);
const ETX = String.fromCharCode(3);
const CTRL_O = String.fromCharCode(15);
const SHIFT_TAB = `${ESC}[Z`;
const RETURN = "\r";

/** Long enough that the transcript outgrows the window in either frame. */
const LONG_ANSWER = Array.from({ length: 40 }, (_, index) =>
  `line-${String(index + 1).padStart(2, "0")}`,
).join("\n\n");

interface Probe {
  press(...keys: readonly string[]): Promise<void>;
  /** Rows of the reconstructed screen carrying the status bar. */
  bars(): number;
  screen(): string;
  /** A point in the write stream, to ask what has been drawn since. */
  mark(): number;
  since(mark: number): string;
  done(): Promise<number>;
}

async function open(
  mode: FrameMode,
  size: { columns: number; rows: number },
): Promise<Probe> {
  const terminal = fakeTerminal(size);
  const workspace = await fakeDeps({ steps: [{ text: LONG_ANSWER }] });
  const exit = startTui({
    ...workspace.deps,
    mode,
    // As a real session runs: painted, and with the wheel taken. Both put
    // escapes on the wire that a screen has to survive.
    colour: true,
    mouse: true,
    editor: { needsTerminal: true, open: async () => {} },
    stdin: terminal.stdin,
    stdout: terminal.stdout,
  });

  const state = () => screenOf(terminal.output(), size);

  const probe: Probe = {
    press: async (...keys) => {
      for (const key of keys) {
        terminal.type(key);
        await new Promise((resolve) => setTimeout(resolve, 60));
      }
    },
    bars: () => state().rows.filter((row) => row.includes("stub:vendor/model")).length,
    screen: () => state().text,
    mark: () => terminal.frames().length,
    since: (at) => terminal.frames().slice(at).join(""),
    done: async () => {
      await probe.press(ETX, ETX);
      return exit;
    },
  };

  await probe.press("say a lot", RETURN);
  await new Promise((resolve) => setTimeout(resolve, 500));
  return probe;
}

function onlyOneBar(probe: Probe): void {
  expect({ bars: probe.bars(), screen: probe.screen() }).toMatchObject({ bars: 1 });
}

describe("the screen holds one status bar", () => {
  /**
   * `Shift+Tab` writes a line into the transcript *and* changes the bar, which
   * in the classic frame means a `<Static>` flush and a redraw of the block
   * below it in the same frame — the moment an erase has most to get right.
   */
  for (const mode of ["fullscreen", "classic"] as const) {
    test(`${mode}: after changing the permission mode, repeatedly`, async () => {
      const probe = await open(mode, { columns: 80, rows: 24 });

      for (let turn = 0; turn < 4; turn += 1) {
        await probe.press(SHIFT_TAB);
        onlyOneBar(probe);
      }

      expect(await probe.done()).toBe(130);
    }, 20_000);
  }

  /**
   * Narrow enough that the bar itself wraps to two rows. The chrome then grows
   * by a row, and the viewport only learns that one frame later — so this is
   * where a frame taller than its terminal would scroll and leave a copy.
   */
  test("fullscreen: on a terminal too narrow for the bar to fit one row", async () => {
    const probe = await open("fullscreen", { columns: 60, rows: 24 });

    await probe.press(SHIFT_TAB);
    onlyOneBar(probe);
    await probe.press(SHIFT_TAB);
    onlyOneBar(probe);

    expect(await probe.done()).toBe(130);
  }, 20_000);

  /**
   * Both escapes take the tree down and put it back up, and Ink writes a final
   * frame on unmount. In the classic frame that frame has nowhere to go but the
   * scrollback, which is exactly how a second bar would arrive.
   */
  test("fullscreen: across a suspend and back", async () => {
    const probe = await open("fullscreen", { columns: 80, rows: 24 });

    await probe.press(CTRL_O, "[");
    await new Promise((resolve) => setTimeout(resolve, 300));
    onlyOneBar(probe);

    await probe.press(CTRL_O, "e");
    await new Promise((resolve) => setTimeout(resolve, 300));
    onlyOneBar(probe);

    expect(await probe.done()).toBe(130);
  }, 20_000);

  /**
   * The escape hatch for a terminal that kept a fragment of an old frame.
   *
   * Ink's own `clear()` cannot do this: it re-syncs so the next render writes
   * nothing, which is the opposite of what is wanted. So the redraw goes the
   * way a frame switch does — down and up again — and the assertion is that the
   * whole frame came back, because a repaint that only sent the changed rows
   * would repaint nothing.
   */
  test("Ctrl+L draws the whole frame again, not a diff", async () => {
    const probe = await open("fullscreen", { columns: 80, rows: 24 });
    await new Promise((resolve) => setTimeout(resolve, 200));

    const before = probe.mark();
    await probe.press(String.fromCharCode(12));
    await new Promise((resolve) => setTimeout(resolve, 400));

    // Nothing about either changed, so an incremental frame would carry
    // neither: the bar and the newest line of the conversation both come back
    // only because the whole screen was drawn again.
    expect(probe.since(before)).toContain("stub:vendor/model");
    expect(probe.since(before)).toContain("line-40");
    onlyOneBar(probe);

    // Still alive afterwards: the repaint takes the tree down, so a front end
    // that never came back would look identical up to here.
    await probe.press("still here");
    await new Promise((resolve) => setTimeout(resolve, 200));
    expect(probe.screen()).toContain("still here");

    expect(await probe.done()).toBe(130);
  }, 20_000);

  test("across a frame switch in both directions", async () => {
    const probe = await open("classic", { columns: 80, rows: 24 });

    await probe.press("/tui fullscreen", RETURN);
    await new Promise((resolve) => setTimeout(resolve, 300));
    onlyOneBar(probe);

    await probe.press("/tui classic", RETURN);
    await new Promise((resolve) => setTimeout(resolve, 300));
    onlyOneBar(probe);

    expect(await probe.done()).toBe(130);
  }, 20_000);
});
