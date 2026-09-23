import { spawn } from "node:child_process";

/**
 * The system clipboard, for the front end's selection and `/copy` (§8.3.5).
 *
 * Here rather than in `apps/tui` because every question it asks is about the
 * environment — are we inside tmux, over ssh, on Wayland — and every answer is
 * a child process; the front end may touch neither (§4).
 *
 * Five rules, each from somebody else's bug tracker:
 *
 *   1. **One write per copy.** Windows Terminal copying through OSC 52 and
 *      PowerShell writing the same text again left the clipboard empty on the
 *      far side of RDP (claude-code#87205). Locally the native tool writes;
 *      OSC 52 is the fallback, not a second opinion.
 *   2. **The route** is tmux's own buffer inside tmux, OSC 52 over ssh, and a
 *      native tool everywhere else.
 *   3. **OSC 52 carries UTF-8 bytes.** Encoding the string's latin1 view turned
 *      Cyrillic into mojibake (claude-code#66098); here it would be Polish.
 *   4. **OSC 52 has a ceiling and no answer.** Codex refuses past 100 KB, and a
 *      terminal never says whether it wrote — so the receipt says "unconfirmed".
 *   5. **A native tool can hang** — WSL with an unreachable X display does
 *      (codex#47518) — so it gets a deadline and the fallback after it.
 */

export interface CopyReceipt {
  via: string;
  confirmed: boolean;
}

export interface ClipboardHandle {
  copy(text: string): Promise<CopyReceipt>;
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
}

/** Codex's ceiling: past it a terminal may choke on the sequence rather than refuse it. */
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
 * `InputEncoding` first, or PowerShell reads our UTF-8 through the console's
 * code page and "zażółć" arrives as something else. The same line opencode and
 * Claude Code run.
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

export function createClipboard(
  environment: ClipboardEnvironment,
  runner: ClipboardRunner,
): ClipboardHandle {
  return {
    copy: async (text) => {
      const route = copyRoute(environment);

      // `load-buffer -w` keeps a tmux buffer and hands the text on to the
      // terminal's clipboard itself, so nothing here needs passthrough — unless
      // the tmux is older than 3.2 and does not know `-w`.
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
 * The real runner.
 *
 * Settles on `exit`, not `close`: `xclip` forks a daemon that keeps serving the
 * selection, and the daemon holds our pipes open for as long as it lives — a
 * copy waiting on `close` would wait until somebody copied something else.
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

        // A tool that dies before reading its input breaks the pipe; the exit
        // code says the same thing more usefully.
        child.stdin?.on("error", () => {});
        child.stdin?.end(input, "utf8");
      }),
    write: (sequence) => {
      stdout.write(sequence);
    },
  };
}
