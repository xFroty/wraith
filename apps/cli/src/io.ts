/**
 * Everything the CLI knows about its own terminal, in one object.
 *
 * It exists so `run` can stream: a command that returns a finished string
 * cannot print a token as it arrives. Passing the streams in rather than
 * reaching for `process` also means a test asserts on what was written instead
 * of capturing a global, and `isTTY` arrives through the same door that
 * decides whether anyone can be asked for approval (§8.2.3, §8.2.4).
 */

export interface Writer {
  write(text: string): void;
}

export interface CliIO {
  out: Writer;
  err: Writer;
  /** Whether stdin is a terminal: is there a person who could answer a prompt. */
  interactive: boolean;
  /** Whether stdout is a terminal: should output carry colour. */
  colour: boolean;
  /** Reads the whole of stdin, for `run` with a piped prompt. */
  readStdin(): Promise<string>;
}

export function processIO(): CliIO {
  return {
    out: { write: (text) => void process.stdout.write(text) },
    err: { write: (text) => void process.stderr.write(text) },
    interactive: process.stdin.isTTY === true,
    // NO_COLOR is a convention worth honouring, and a pipe never wants escapes.
    colour: process.stdout.isTTY === true && process.env.NO_COLOR === undefined,
    readStdin: async () => {
      const chunks: Buffer[] = [];
      for await (const chunk of process.stdin) chunks.push(Buffer.from(chunk));
      return Buffer.concat(chunks).toString("utf8");
    },
  };
}

export interface CapturedIO extends CliIO {
  /** Everything written to stdout, joined. */
  stdout(): string;
  stderr(): string;
}

/** An IO that collects instead of printing. Used by tests, never by the binary. */
export function captureIO(options: Partial<Omit<CliIO, "out" | "err">> = {}): CapturedIO {
  const out: string[] = [];
  const err: string[] = [];
  return {
    out: { write: (text) => void out.push(text) },
    err: { write: (text) => void err.push(text) },
    interactive: options.interactive ?? false,
    colour: options.colour ?? false,
    readStdin: options.readStdin ?? (async () => ""),
    stdout: () => out.join(""),
    stderr: () => err.join(""),
  };
}

/** Writes a line, adding the newline the caller should not have to remember. */
export function writeLine(writer: Writer, text = ""): void {
  writer.write(`${text}\n`);
}
