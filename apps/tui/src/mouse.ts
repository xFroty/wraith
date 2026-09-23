/**
 * The wheel, and why it has to be taken from the terminal to work at all.
 *
 * In the alternate screen there is no scrollback, so a terminal left in charge
 * of the wheel scrolls the *primary* buffer — the shell and the command that
 * launched us. Turning the wheel then shows the last thing typed at the prompt
 * instead of the conversation, which is worse than nothing: it looks like the
 * application scrolled and lost the chat.
 *
 * The fix is to ask for mouse reports, which means taking the terminal's own
 * selection away — there is no protocol for "wheel only", and nobody has
 * avoided that trade (§8.3.3). So the selection is ours too (§8.3.5), and
 * `tui.mouse` and `WRAITH_DISABLE_MOUSE` give the terminal all of it back.
 *
 * Ink has nothing for any of this, so the modes and the parser are ours.
 */

const ESC = String.fromCharCode(27);

/**
 * 1000 reports presses, 1002 adds motion while a button is held — which is a
 * drag and nothing else — and 1006 asks for SGR encoding, the one that survives
 * a terminal wider than 223 columns. No 1003: hover floods stdin on every
 * movement of the mouse (§8.3.3).
 */
const MODES = ["1000", "1002", "1006"] as const;

export type MouseEvent =
  | { kind: "wheel"; direction: "up" | "down" }
  /**
   * Left button down, in rows and columns counted from zero. `shift` is rare:
   * most terminals keep Shift for their own selection and never send it.
   */
  | { kind: "press"; row: number; column: number; shift: boolean }
  /** The pointer moved with the left button held (1002). */
  | { kind: "drag"; row: number; column: number }
  | { kind: "release"; row: number; column: number }
  /** A button we do not act on: recognised so it is swallowed. */
  | { kind: "other" };

// Bit fields of the SGR button number.
const LOW_BITS = 3;
const SHIFT = 4;
const MOTION = 32;
const WHEEL = 64;

/**
 * `CSI < button ; column ; row M|m`, with the escape already stripped by Ink.
 *
 * Returns nothing for input that is not a mouse report, so the caller can tell
 * "not mine" from "mine, and nothing to do" — a click that fell through to the
 * composer would type `[<0;12;7M` into somebody's prompt.
 */
export function parseMouse(input: string): MouseEvent | undefined {
  const match = /^\[<(\d+);(\d+);(\d+)([Mm])$/.exec(input);
  if (match === null) return undefined;

  const button = Number(match[1]);
  // The modifier bits sit between the wheel bit and the button — shift-scrolling
  // is still scrolling.
  if ((button & WHEEL) !== 0) {
    return { kind: "wheel", direction: (button & 1) === 0 ? "up" : "down" };
  }

  // Only the left button means anything here. The others are swallowed, which
  // on a terminal that forwards the right button costs its paste (§8.3.5).
  if ((button & LOW_BITS) !== 0) return { kind: "other" };

  const row = Number(match[3]) - 1;
  const column = Number(match[2]) - 1;

  if (match[4] === "m") return { kind: "release", row, column };
  if ((button & MOTION) !== 0) return { kind: "drag", row, column };
  return { kind: "press", row, column, shift: (button & SHIFT) !== 0 };
}

export interface MouseTracking {
  stop(): void;
}

/**
 * Turns reporting on, and guarantees it goes off again.
 *
 * The modes are cleared in reverse order and on every way out, including the
 * ones that do not run our code: a terminal left tracking spits escape codes at
 * every twitch of the mouse *after* the program is gone, and looks like a
 * broken terminal rather than a broken wraith. That is the same family as
 * closing the session log (§8.2.4), so it is one function called from
 * everywhere rather than a line copied about.
 */
export function startMouseTracking(stdout: NodeJS.WriteStream): MouseTracking {
  let stopped = false;

  const off = (): void => {
    if (stopped) return;
    stopped = true;
    try {
      for (const mode of [...MODES].reverse()) stdout.write(`${ESC}[?${mode}l`);
    } catch {
      // A stream already torn down during shutdown is not worth throwing over.
    }
    process.off("exit", off);
  };

  try {
    for (const mode of MODES) stdout.write(`${ESC}[?${mode}h`);
  } catch {
    stopped = true;
    return { stop: () => {} };
  }

  process.on("exit", off);
  return { stop: off };
}
