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
 * avoided that trade (§8.3.3). Hence `tui.mouse` and `WRAITH_DISABLE_MOUSE`,
 * from the first day rather than after the first person over ssh cannot copy.
 *
 * Ink has nothing for any of this, so the modes and the parser are ours.
 */

const ESC = String.fromCharCode(27);

/**
 * 1000 reports button presses, 1006 asks for them in SGR encoding — which is
 * the one that survives a terminal wider than 223 columns. No 1002 and no 1003:
 * drag means our own selection, which means our own clipboard on five
 * platforms, and hover floods stdin on every movement (§8.3.3).
 */
const MODES = ["1000", "1006"] as const;

export type MouseEvent =
  | { kind: "wheel"; direction: "up" | "down" }
  /** Left button down, in rows and columns counted from zero. */
  | { kind: "click"; row: number; column: number }
  /** A release or a button we do not act on: recognised so it is swallowed. */
  | { kind: "other" };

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
  // Bit 6 marks the wheel; the low bits then say which way. The bits between
  // are modifiers — shift-scrolling is still scrolling.
  if ((button & 64) !== 0) {
    return { kind: "wheel", direction: (button & 1) === 0 ? "up" : "down" };
  }

  // Only the press, and only the left button: acting on the release too would
  // answer every question twice.
  if (match[4] !== "M" || (button & 3) !== 0) return { kind: "other" };

  return { kind: "click", row: Number(match[3]) - 1, column: Number(match[2]) - 1 };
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
