import { EventEmitter } from "node:events";
import { PassThrough } from "node:stream";

/**
 * A terminal that is not one: streams a full-screen application can be driven
 * through from a test.
 *
 * `useInput` needs raw mode, which needs a tty, so the input stream reports
 * itself as one. Tests run the real component tree, turn loop and SDK
 * through it. The TUI and CLI chat tests both use it.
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
 * A real stream wearing a terminal's clothes. Ink reads keys through
 * `readable`, not `data`, so an emitter that only fires `data` answers no
 * keystroke. Only `isTTY`, which Ink checks before offering raw mode, and
 * `setRawMode` are added.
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
// so a careless edit removes it without anybody noticing.
const ESC = String.fromCharCode(27);
const BEL = String.fromCharCode(7);
const ANSI = new RegExp(
  `${ESC}\\[[0-9;?]*[ -/]*[@-~]|${ESC}\\][^${BEL}${ESC}]*(?:${BEL}|${ESC}\\\\)?|${ESC}[@-Z\\\\-_]`,
  "g",
);

/**
 * Strips ANSI so an assertion reads like the text on screen.
 *
 * A test matching on escape codes fails when a colour changes, not when
 * anything broke.
 */
export function plainText(frame: string): string {
  return frame.replace(ANSI, "");
}
