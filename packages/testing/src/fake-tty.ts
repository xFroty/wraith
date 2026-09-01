import { EventEmitter } from "node:events";
import { PassThrough } from "node:stream";

/**
 * A terminal that is not one: streams a full-screen application can be driven
 * through from a test.
 *
 * It exists because `useInput` needs raw mode, and raw mode needs a tty. The
 * alternatives were a pty — a native dependency we do not have on Windows — or
 * never testing the input half at all. Handing the application its streams
 * costs one optional field on its contract and buys a test that runs the real
 * component tree, the real turn loop and the real SDK (§M7, step 6).
 *
 * Kept here rather than beside one suite because two packages drive it: the
 * TUI's own component tests and the CLI's end-to-end chat test.
 */

export interface FakeTerminal {
  stdin: NodeJS.ReadStream;
  stdout: NodeJS.WriteStream;
  /** Every write, in order. Ink emits one per committed frame. */
  frames(): string[];
  /** The last frame, or an empty string before the first one. */
  lastFrame(): string;
  /** Everything ever written, concatenated — for text that has scrolled away. */
  output(): string;
  /** Feeds keystrokes the way a terminal delivers them. */
  type(text: string): void;
  resize(columns: number, rows: number): void;
}

class FakeOutput extends EventEmitter {
  written: string[] = [];
  isTTY = true;

  constructor(
    public columns: number,
    public rows: number,
  ) {
    super();
  }

  write(data: string): boolean {
    this.written.push(data);
    return true;
  }
}

/**
 * A real stream wearing a terminal's clothes.
 *
 * Hand-rolling the emitter was the first attempt and it was silently wrong:
 * Ink 7 reads keys through `readable` and `stdin.read()`, not through `data`,
 * so a fake that only emitted `data` rendered perfectly and answered no
 * keystroke at all. `PassThrough` gets the buffering, `unshift` and encoding
 * right because it is the real implementation; the two terminal-only bits —
 * `isTTY`, which is what Ink checks before offering raw mode, and
 * `setRawMode` — are all that is added.
 */
class FakeInput extends PassThrough {
  isTTY = true;
  isRaw = false;

  setRawMode(raw: boolean): this {
    this.isRaw = raw;
    return this;
  }

  ref(): this {
    return this;
  }

  unref(): this {
    return this;
  }
}

export interface FakeTerminalOptions {
  columns?: number;
  rows?: number;
}

export function fakeTerminal(options: FakeTerminalOptions = {}): FakeTerminal {
  const output = new FakeOutput(options.columns ?? 80, options.rows ?? 24);
  const input = new FakeInput();

  return {
    stdin: input as unknown as NodeJS.ReadStream,
    stdout: output as unknown as NodeJS.WriteStream,
    frames: () => [...output.written],
    lastFrame: () => output.written[output.written.length - 1] ?? "",
    output: () => output.written.join(""),
    type: (text) => void input.write(text),
    resize: (columns, rows) => {
      output.columns = columns;
      output.rows = rows;
      output.emit("resize");
    },
  };
}

// Built rather than written as literals: an escape byte in source is invisible,
// and an invisible character is one a careless edit removes without anybody
// noticing (the same reason `ui-kit`'s theme builds its own).
const ESC = String.fromCharCode(27);
const BEL = String.fromCharCode(7);
const ANSI = new RegExp(
  `${ESC}\\[[0-9;?]*[ -/]*[@-~]|${ESC}\\][^${BEL}${ESC}]*(?:${BEL}|${ESC}\\\\)?|${ESC}[@-Z\\\\-_]`,
  "g",
);

/**
 * Strips ANSI so an assertion reads like the text on screen.
 *
 * A test matching on escape codes fails the day a colour changes, which is not
 * the day anything broke.
 */
export function plainText(frame: string): string {
  return frame.replace(ANSI, "");
}
