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
    expect(parseMouse("[<0;12;7M")).toEqual({ kind: "click", row: 6, column: 11 });
  });

  test("the release and the other buttons are swallowed, not acted on", () => {
    // Acting on the release as well would answer every question twice.
    expect(parseMouse("[<0;12;7m")).toEqual({ kind: "other" });
    expect(parseMouse("[<2;12;7M")).toEqual({ kind: "other" });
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
    expect(written).toEqual([ESC + "[?1000h", ESC + "[?1006h"]);

    tracking.stop();
    expect(written.slice(2)).toEqual([ESC + "[?1006l", ESC + "[?1000l"]);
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

    expect(written).toHaveLength(4);
  });
});
