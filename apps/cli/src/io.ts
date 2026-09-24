import { createInterface } from "node:readline/promises";
import type { ColourDepth } from "@wraith-ai/ui-kit";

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
  /** How many colours it can show, which decides whether a diff gets backgrounds (§8.1). */
  colourDepth: ColourDepth;
  /** Reads the whole of stdin, for `run` with a piped prompt. */
  readStdin(): Promise<string>;
  /**
   * Asks for something that must not appear on screen — an API key (§5.14).
   * Resolves to undefined when the person cancelled with Ctrl+C.
   *
   * Separate from `readStdin` because it echoes nothing and reads one line:
   * a key typed at a prompt stays out of the shell history and out of the
   * process list, which is the entire reason `key set` does not take it as an
   * argument.
   */
  readSecret(prompt: string): Promise<string | undefined>;
  /** Asks on stderr and reads one echoed line. Undefined when stdin closed first. */
  readLine(prompt: string): Promise<string | undefined>;
}

// Opened and closed per question, so nothing holds stdin when Ink takes it next.
async function readLineFromTerminal(prompt: string): Promise<string | undefined> {
  const readline = createInterface({ input: process.stdin, output: process.stderr });
  try {
    return await readline.question(prompt);
  } catch {
    return undefined;
  } finally {
    readline.close();
  }
}

const CTRL_C = "";
const BACKSPACE = new Set(["", "\b"]);

/**
 * Raw mode rather than readline: readline echoes, and the documented way to
 * suppress that reaches into a private method. Raw mode is public API on both
 * platforms, and this only ever runs with a terminal attached.
 */
async function readSecretFromTerminal(prompt: string): Promise<string | undefined> {
  const stdin = process.stdin;
  process.stderr.write(prompt);

  const wasRaw = stdin.isRaw === true;
  stdin.setRawMode?.(true);
  stdin.resume();
  stdin.setEncoding("utf8");

  return new Promise<string | undefined>((resolve) => {
    let value = "";

    const finish = (result: string | undefined): void => {
      stdin.off("data", onData);
      stdin.setRawMode?.(wasRaw);
      stdin.pause();
      process.stderr.write("\n");
      resolve(result);
    };

    const onData = (chunk: string): void => {
      for (const character of chunk) {
        if (character === "\r" || character === "\n") return finish(value);
        if (character === CTRL_C) return finish(undefined);
        if (BACKSPACE.has(character)) {
          value = value.slice(0, -1);
          continue;
        }
        // Ignore the escape sequences arrow keys and the like arrive as, so a
        // stray keypress cannot end up inside the stored key.
        if (character >= " ") value += character;
      }
      return undefined;
    };

    stdin.on("data", onData);
  });
}

/** Terminals that take 24-bit colour without announcing it in `COLORTERM`. */
const TRUECOLOR_PROGRAMS = new Set(["iTerm.app", "WezTerm", "vscode", "ghostty"]);

/**
 * The colour depth the environment admits to. Windows counts as truecolor: its
 * console has spoken 24-bit escapes since 2017, and the TUI's prompt band
 * already relies on it.
 */
export function colourDepthOf(
  env: Record<string, string | undefined>,
  platform: string = process.platform,
): ColourDepth {
  const announced = env.COLORTERM?.toLowerCase();
  if (announced === "truecolor" || announced === "24bit") return "truecolor";
  if (platform === "win32" || env.WT_SESSION !== undefined) return "truecolor";
  if (TRUECOLOR_PROGRAMS.has(env.TERM_PROGRAM ?? "")) return "truecolor";
  if (env.TERM?.includes("256") === true) return "256";
  return "basic";
}

export function processIO(): CliIO {
  return {
    out: { write: (text) => void process.stdout.write(text) },
    err: { write: (text) => void process.stderr.write(text) },
    interactive: process.stdin.isTTY === true,
    // NO_COLOR is a convention worth honouring, and a pipe never wants escapes.
    colour: process.stdout.isTTY === true && process.env.NO_COLOR === undefined,
    colourDepth: colourDepthOf(process.env),
    readStdin: async () => {
      const chunks: Buffer[] = [];
      for await (const chunk of process.stdin) chunks.push(Buffer.from(chunk));
      return Buffer.concat(chunks).toString("utf8");
    },
    readSecret: readSecretFromTerminal,
    readLine: readLineFromTerminal,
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
    colourDepth: options.colourDepth ?? "basic",
    readStdin: options.readStdin ?? (async () => ""),
    readSecret: options.readSecret ?? (async () => undefined),
    readLine: options.readLine ?? (async () => undefined),
    stdout: () => out.join(""),
    stderr: () => err.join(""),
  };
}

/** Writes a line, adding the newline the caller should not have to remember. */
export function writeLine(writer: Writer, text = ""): void {
  writer.write(`${text}\n`);
}
