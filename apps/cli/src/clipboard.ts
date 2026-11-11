import { spawn } from "node:child_process";

/**
 * The system clipboard, for the front end's selection and `/copy`. It reads the
 * environment and spawns processes, which `apps/tui` may not do.
 *
 *   1. One write per copy: a second write can leave the clipboard empty over
 *      RDP. Locally the native tool writes; OSC 52 only falls back.
 *   2. Route: tmux buffer inside tmux, OSC 52 over ssh, native tool elsewhere.
 *   3. OSC 52 carries UTF-8 bytes; a latin1 encoding garbles non-ASCII text.
 *   4. OSC 52 has a size ceiling and gives no answer: `confirmed: false`.
 *   5. A native tool can hang, so it gets a deadline and then the fallback.
 */

export interface CopyReceipt {
  via: string;
  confirmed: boolean;
}

/** What reading an image off the clipboard came to. */
export type ClipboardImage =
  | { kind: "image"; bytes: Uint8Array }
  /** The clipboard holds something else, or nothing. */
  | { kind: "empty" }
  /** Nothing here can read it; `reason` says what would. */
  | { kind: "unavailable"; reason: string };

export interface ClipboardHandle {
  copy(text: string): Promise<CopyReceipt>;
  readImage(): Promise<ClipboardImage>;
}

export interface ClipboardEnvironment {
  platform: NodeJS.Platform;
  env: NodeJS.ProcessEnv;
  /** Whether this is Linux under WSL, where the clipboard is Windows'. */
  wsl: boolean;
}

export interface ClipboardRunner {
  /** Runs a program with `input` on stdin; rejects on a failed start, a non-zero exit or a hang. */
  run(command: string, args: readonly string[], input: string): Promise<void>;
  /** Writes an escape sequence to the terminal, for OSC 52. */
  write(sequence: string): void;
  /**
   * Runs a program and hands back what it printed. Rejects on a non-zero exit
   * or a hang; a program that is not installed rejects with code `ENOENT`.
   */
  read(command: string, args: readonly string[]): Promise<Buffer>;
}

/** Past this size a terminal may choke on an OSC 52 sequence rather than refuse it. */
export const OSC52_MAX_BYTES = 100_000;

/** Long enough for PowerShell to start cold, short enough to fall back while somebody waits. */
const NATIVE_DEADLINE_MS = 5_000;

const ESC = String.fromCharCode(27);
const BEL = String.fromCharCode(7);

/**
 * `ESC ] 52 ; c ; <base64> BEL`, wrapped for tmux's passthrough when asked —
 * where every ESC inside has to be doubled for tmux to hand it on.
 */
export function osc52(text: string, tmux = false): string {
  const bytes = Buffer.from(text, "utf8");
  if (bytes.length > OSC52_MAX_BYTES) {
    throw new Error(
      `${String(bytes.length)} bytes is more than OSC 52 carries (${String(OSC52_MAX_BYTES)})`,
    );
  }

  const sequence = `${ESC}]52;c;${bytes.toString("base64")}${BEL}`;
  return tmux ? `${ESC}Ptmux;${sequence.replaceAll(ESC, `${ESC}${ESC}`)}${ESC}\\` : sequence;
}

export type CopyRoute = "tmux" | "ssh" | "local";

export function copyRoute(environment: ClipboardEnvironment): CopyRoute {
  const { env } = environment;
  if (env["TMUX"] !== undefined && env["TMUX"] !== "") return "tmux";
  if (env["SSH_TTY"] !== undefined || env["SSH_CONNECTION"] !== undefined) return "ssh";
  return "local";
}

interface NativeTool {
  via: string;
  command: string;
  args: readonly string[];
}

/**
 * `InputEncoding` is set first, or PowerShell reads our UTF-8 through the
 * console's code page and non-ASCII text arrives as something else.
 */
const POWERSHELL_COPY =
  "[Console]::InputEncoding = [System.Text.Encoding]::UTF8; Set-Clipboard -Value ([Console]::In.ReadToEnd())";

/** The native tools worth trying here, in order. Empty means there is no clipboard to reach. */
export function nativeTools(environment: ClipboardEnvironment): NativeTool[] {
  const { platform, env, wsl } = environment;

  if (platform === "win32" || wsl) {
    return [
      {
        via: "PowerShell",
        command: "powershell.exe",
        args: ["-NoProfile", "-NonInteractive", "-Command", POWERSHELL_COPY],
      },
    ];
  }
  if (platform === "darwin") return [{ via: "pbcopy", command: "pbcopy", args: [] }];

  const tools: NativeTool[] = [];
  if (env["WAYLAND_DISPLAY"] !== undefined) {
    tools.push({ via: "wl-copy", command: "wl-copy", args: [] });
  }
  if (env["DISPLAY"] !== undefined) {
    tools.push(
      { via: "xclip", command: "xclip", args: ["-selection", "clipboard"] },
      { via: "xsel", command: "xsel", args: ["--clipboard", "--input"] },
    );
  }
  return tools;
}

/**
 * Prints the clipboard's image as base64 PNG, or nothing. `-STA`, because the
 * Windows clipboard answers only a single-threaded apartment.
 */
const POWERSHELL_IMAGE =
  "Add-Type -AssemblyName System.Windows.Forms, System.Drawing; " +
  "$image = [System.Windows.Forms.Clipboard]::GetImage(); " +
  "if ($image) { $stream = New-Object System.IO.MemoryStream; " +
  "$image.Save($stream, [System.Drawing.Imaging.ImageFormat]::Png); " +
  "[Convert]::ToBase64String($stream.ToArray()) }";

/**
 * A terminal pastes text only, so an image has to be fetched from the system
 * clipboard. Over ssh that clipboard is on another machine.
 */
export async function readClipboardImage(
  environment: ClipboardEnvironment,
  runner: ClipboardRunner,
): Promise<ClipboardImage> {
  const { platform, env, wsl } = environment;
  if (copyRoute(environment) === "ssh") {
    return { kind: "unavailable", reason: "over ssh the clipboard is on your own machine; attach a file path instead" };
  }

  const attempt = async (command: string, args: readonly string[], install: string) => {
    try {
      return await runner.read(command, args);
    } catch (error) {
      if ((error as { code?: unknown }).code === "ENOENT") throw unavailable(install);
      return undefined;
    }
  };

  try {
    if (platform === "win32" || wsl) {
      const printed = await attempt(
        "powershell.exe",
        ["-NoProfile", "-NonInteractive", "-STA", "-Command", POWERSHELL_IMAGE],
        "PowerShell is needed to read the clipboard",
      );
      const base64 = printed?.toString("utf8").trim() ?? "";
      return base64 === "" ? { kind: "empty" } : { kind: "image", bytes: Buffer.from(base64, "base64") };
    }

    if (platform === "darwin") {
      // Prints «data PNGf89504E47…», or fails when the clipboard holds no image.
      const printed = await attempt("osascript", ["-e", "the clipboard as «class PNGf»"], "osascript is missing");
      const hex = /«data PNGf([0-9A-Fa-f]+)»/.exec(printed?.toString("utf8") ?? "")?.[1];
      return hex === undefined ? { kind: "empty" } : { kind: "image", bytes: Buffer.from(hex, "hex") };
    }

    if (env["WAYLAND_DISPLAY"] !== undefined) {
      const types = await attempt("wl-paste", ["--list-types"], "install wl-clipboard to paste images");
      if (!(types?.toString("utf8") ?? "").split("\n").some((type) => type.trim() === "image/png")) return { kind: "empty" };
      const bytes = await attempt("wl-paste", ["--type", "image/png"], "install wl-clipboard to paste images");
      return bytes === undefined || bytes.length === 0 ? { kind: "empty" } : { kind: "image", bytes };
    }
    if (env["DISPLAY"] !== undefined) {
      const targets = await attempt("xclip", ["-selection", "clipboard", "-t", "TARGETS", "-o"], "install xclip to paste images");
      if (!(targets?.toString("utf8") ?? "").split("\n").some((type) => type.trim() === "image/png")) return { kind: "empty" };
      const bytes = await attempt("xclip", ["-selection", "clipboard", "-t", "image/png", "-o"], "install xclip to paste images");
      return bytes === undefined || bytes.length === 0 ? { kind: "empty" } : { kind: "image", bytes };
    }
    return { kind: "unavailable", reason: "no graphical session, so no clipboard to read" };
  } catch (error) {
    if (error instanceof Unavailable) return { kind: "unavailable", reason: error.message };
    throw error;
  }
}

class Unavailable extends Error {}

function unavailable(reason: string): Unavailable {
  return new Unavailable(reason);
}

export function createClipboard(
  environment: ClipboardEnvironment,
  runner: ClipboardRunner,
): ClipboardHandle {
  return {
    readImage: () => readClipboardImage(environment, runner),
    copy: async (text) => {
      const route = copyRoute(environment);

      // `load-buffer -w` sends the text to the terminal's clipboard, so no
      // passthrough is needed unless tmux is older than 3.2 and lacks `-w`.
      if (route === "tmux") {
        try {
          await runner.run("tmux", ["load-buffer", "-w", "-"], text);
          return { via: "tmux", confirmed: false };
        } catch {
          runner.write(osc52(text, true));
          return { via: "OSC 52 through tmux", confirmed: false };
        }
      }

      if (route === "ssh") {
        runner.write(osc52(text));
        return { via: "OSC 52", confirmed: false };
      }

      for (const tool of nativeTools(environment)) {
        try {
          await runner.run(tool.command, tool.args, text);
          return { via: tool.via, confirmed: true };
        } catch {
          // The next tool, and after the last one the terminal.
        }
      }

      runner.write(osc52(text));
      return { via: "OSC 52", confirmed: false };
    },
  };
}

/**
 * Settles on `exit`, not `close`: `xclip` forks a daemon that holds our pipes
 * open while it serves the selection, and a copy waiting on `close` would wait
 * until somebody copied something else.
 */
export function processRunner(stdout: NodeJS.WriteStream): ClipboardRunner {
  return {
    run: (command, args, input) =>
      new Promise<void>((resolve, reject) => {
        const child = spawn(command, [...args], {
          stdio: ["pipe", "ignore", "ignore"],
          windowsHide: true,
        });

        const deadline = setTimeout(() => {
          child.kill();
          reject(new Error(`${command} did not finish`));
        }, NATIVE_DEADLINE_MS);

        child.on("error", (error) => {
          clearTimeout(deadline);
          reject(error);
        });
        child.on("exit", (code) => {
          clearTimeout(deadline);
          if (code === 0) resolve();
          else reject(new Error(`${command} exited with ${String(code)}`));
        });

        // A tool that dies before reading its input breaks the pipe; its exit
        // code reports the same failure.
        child.stdin?.on("error", () => {});
        child.stdin?.end(input, "utf8");
      }),
    write: (sequence) => {
      stdout.write(sequence);
    },
    read: (command, args) =>
      new Promise<Buffer>((resolve, reject) => {
        const child = spawn(command, [...args], { stdio: ["ignore", "pipe", "ignore"], windowsHide: true });
        const chunks: Buffer[] = [];
        const deadline = setTimeout(() => {
          child.kill();
          reject(new Error(`${command} did not finish`));
        }, NATIVE_DEADLINE_MS);

        child.stdout?.on("data", (chunk: Buffer) => chunks.push(chunk));
        child.on("error", (error) => {
          clearTimeout(deadline);
          reject(error);
        });
        // `close`, not `exit`: the output has to be read to its end.
        child.on("close", (code) => {
          clearTimeout(deadline);
          if (code === 0) resolve(Buffer.concat(chunks));
          else reject(new Error(`${command} exited with ${String(code)}`));
        });
      }),
  };
}
