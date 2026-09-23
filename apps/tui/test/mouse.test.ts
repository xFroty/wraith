import { describe, expect, test } from "bun:test";
import { parseMouse, startMouseTracking } from "../src/mouse";

/**
 * The wheel, and the modes that have to come back off.
 *
 * `parseMouse` distinguishes three answers on purpose: not a mouse report, a
 * mouse report we act on, and a mouse report we only swallow. Collapsing the
 * last two into `undefined` would let a click fall through to the composer and
 * type `[<0;12;7M` into somebody's prompt.
 */

describe("reading a mouse report", () => {
  test("the wheel says which way it turned", () => {
    expect(parseMouse("[<64;12;7M")).toEqual({ kind: "wheel", direction: "up" });
    expect(parseMouse("[<65;12;7M")).toEqual({ kind: "wheel", direction: "down" });
  });

  test("modifiers do not stop it being a wheel", () => {
    // 64 + 4 (shift). Shift-scrolling is still scrolling, and shift is exactly
    // what a terminal sends when somebody reaches for native selection.
    expect(parseMouse("[<68;12;7M")).toEqual({ kind: "wheel", direction: "up" });
  });

  test("a left press carries where it landed, counted from zero", () => {
    expect(parseMouse("[<0;12;7M")).toEqual({ kind: "press", row: 6, column: 11, shift: false });
  });

  test("a press with Shift says so, on the terminals that send it at all", () => {
    expect(parseMouse("[<4;12;7M")).toEqual({ kind: "press", row: 6, column: 11, shift: true });
  });

  /**
   * A drag is what 1002 adds: motion with the button held, flagged by 32. It
   * is the whole of the selection, so it cannot be confused with a press.
   */
  test("motion with the left button held is a drag, and the release ends it", () => {
    expect(parseMouse("[<32;15;7M")).toEqual({ kind: "drag", row: 6, column: 14 });
    expect(parseMouse("[<0;15;7m")).toEqual({ kind: "release", row: 6, column: 14 });
  });

  test("the other buttons, and motion with none held, are swallowed", () => {
    expect(parseMouse("[<2;12;7M")).toEqual({ kind: "other" });
    expect(parseMouse("[<2;12;7m")).toEqual({ kind: "other" });
    // 35 is motion with no button, which only 1003 reports — and a terminal
    // that sends it anyway must not start a selection.
    expect(parseMouse("[<35;12;7M")).toEqual({ kind: "other" });
  });

  test("anything else is not ours", () => {
    expect(parseMouse("a")).toBeUndefined();
    expect(parseMouse("[A")).toBeUndefined();
    expect(parseMouse("[<64;12;7")).toBeUndefined();
  });
});

describe("holding the mouse modes", () => {
  // Built rather than written: an escape byte in source is invisible, and an
  // invisible character is one a careless edit removes unnoticed.
  const ESC = String.fromCharCode(27);

  function recorder() {
    const written: string[] = [];
    return {
      written,
      stream: { write: (text: string) => written.push(text) } as unknown as NodeJS.WriteStream,
    };
  }

  test("the modes go on, and come off in reverse", () => {
    const { written, stream } = recorder();

    const tracking = startMouseTracking(stream);
    expect(written).toEqual([ESC + "[?1000h", ESC + "[?1002h", ESC + "[?1006h"]);

    tracking.stop();
    expect(written.slice(3)).toEqual([ESC + "[?1006l", ESC + "[?1002l", ESC + "[?1000l"]);
  });

  test("hover is never asked for: 1003 floods stdin on every movement", () => {
    const { written, stream } = recorder();

    startMouseTracking(stream).stop();
    expect(written.join("")).not.toContain("1003");
  });

  /**
   * A terminal left tracking spits escapes at every movement of the mouse
   * *after* the program is gone, and looks like a broken terminal rather than
   * a broken wraith. Stopping twice must therefore be safe, because it is
   * called from more than one way out.
   */
  test("stopping twice writes the modes off once", () => {
    const { written, stream } = recorder();

    const tracking = startMouseTracking(stream);
    tracking.stop();
    tracking.stop();

    expect(written).toHaveLength(6);
  });
});
