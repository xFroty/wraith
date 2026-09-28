import type { Writer } from "./io";

/**
 * Something to look at while the model thinks.
 *
 * The silence between a step starting and the first token arriving is a whole
 * model round trip — several seconds on a long context. With nothing on screen
 * it reads as a hung approval prompt, which is exactly how a real session was
 * misread. This is the cheapest possible fix and it is stateful, which is why
 * it lives here and not in `ui-kit`.
 *
 * It writes to stderr: stdout carries the run's output and may be redirected to
 * a file, and a file full of spinner frames helps nobody.
 */

const FRAMES = ["⠋", "⠙", "⠹", "⠸", "⠼", "⠴", "⠦", "⠧", "⠇", "⠏"];
const INTERVAL_MS = 80;

export interface Spinner {
  /** Does nothing while the same label is already turning, so it can be called per event. */
  start(label: string): void;
  /** Erases the line if one is showing. Safe to call at any time. */
  stop(): void;
}

/** A spinner that does nothing, for pipes, `--json` and tests. */
export const silentSpinner: Spinner = { start: () => {}, stop: () => {} };

export function createSpinner(err: Writer): Spinner {
  let timer: ReturnType<typeof setInterval> | undefined;
  let turning: string | undefined;
  let width = 0;
  let frame = 0;

  const erase = (): void => {
    if (width === 0) return;
    err.write(`\r${" ".repeat(width)}\r`);
    width = 0;
  };

  const draw = (label: string): void => {
    erase();
    const line = `${FRAMES[frame % FRAMES.length] ?? ""} ${label}`;
    frame += 1;
    err.write(line);
    width = line.length;
  };

  return {
    start(label: string): void {
      if (timer !== undefined && turning === label) return;
      this.stop();
      turning = label;
      draw(label);
      // Unreferenced so a finished run is never held open by an animation.
      timer = setInterval(() => draw(label), INTERVAL_MS);
      timer.unref?.();
    },
    stop(): void {
      if (timer !== undefined) {
        clearInterval(timer);
        timer = undefined;
      }
      turning = undefined;
      erase();
    },
  };
}
