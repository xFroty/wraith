import type { Writer } from "./io";

/**
 * Something to look at while the model thinks.
 *
 * The wait for the first token can be several seconds on a long context, and an
 * empty screen then reads as a hung approval prompt.
 *
 * It writes to stderr, because stdout carries the run's output and may be
 * redirected to a file.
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
