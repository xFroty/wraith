import { createInterface } from "node:readline/promises";
import type { ColourDepth } from "@wraith-ai/ui-kit";

/**
 * Everything the CLI reads from and writes to its terminal, in one object.
 *
 * Commands take it as a parameter instead of reaching for `process`, so a test
 * can assert on what was written.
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
  /** How many colours it can show, which decides whether a diff gets backgrounds. */
  colourDepth: ColourDepth;
  /** Reads the whole of stdin, for `run` with a piped prompt. */
  readStdin(): Promise<string>;
  /** Stdin one line at a time, ending when it closes; `rpc` reads its commands this way. */
  readLines(): AsyncIterable<string>;
  /**
   * Asks for a secret, such as an API key, and reads one line with echo off.
   * Resolves to undefined when the person cancelled with Ctrl+C.
   * A key typed here stays out of shell history and the process list, which
   * is why `key set` takes none as an argument.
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
 * Raw mode rather than readline: readline echoes, and suppressing that reaches
 * into a private method. Raw mode is public API on both platforms, and this
 * only ever runs with a terminal attached.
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
 * relies on it.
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
    // Honours NO_COLOR, and a pipe gets no escapes.
    colour: process.stdout.isTTY === true && process.env.NO_COLOR === undefined,
    colourDepth: colourDepthOf(process.env),
    readStdin: async () => {
      const chunks: Buffer[] = [];
      for await (const chunk of process.stdin) chunks.push(Buffer.from(chunk));
      return Buffer.concat(chunks).toString("utf8");
    },
    readLines: () => createInterface({ input: process.stdin, crlfDelay: Infinity }),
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
    readLines: options.readLines ?? (async function* () {}),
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
