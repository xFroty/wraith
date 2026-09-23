import { execFile } from "node:child_process";
import { homedir, release } from "node:os";

// What the front end may not ask for itself: `apps/tui` reads no environment,
// so the questions a terminal answers are settled here (§4).

/** The working directory as a person writes it, with `~` for home. */
export function displayPath(cwd: string, home = homedir()): string {
  const path = cwd.replace(/\\/g, "/");
  const root = home.replace(/\\/g, "/").replace(/\/$/, "");
  if (root !== "" && (path === root || path.startsWith(`${root}/`))) {
    return `~${path.slice(root.length)}`;
  }
  return path;
}

/**
 * Whether the console draws from one font and substitutes nothing — the legacy
 * Windows one. Windows Terminal, VS Code and the rest announce themselves.
 */
export function legacyConsole(env: NodeJS.ProcessEnv = process.env): boolean {
  if (process.platform !== "win32") return false;
  return (
    env["WT_SESSION"] === undefined &&
    env["TERM_PROGRAM"] === undefined &&
    env["ConEmuANSI"] === undefined &&
    env["TERM"] === undefined
  );
}

/**
 * The key that makes a drag the terminal's own selection while we hold the
 * mouse (§8.3.5). The two Apple terminals are the exceptions; over ssh the
 * variable rarely travels, and `Shift` is the right guess almost everywhere.
 */
export function nativeSelectKey(env: NodeJS.ProcessEnv = process.env): string {
  if (env["TERM_PROGRAM"] === "iTerm.app") return "Option";
  if (env["TERM_PROGRAM"] === "Apple_Terminal") return "Fn";
  return "Shift";
}

/**
 * The byte `Ctrl+Backspace` arrives as. A Windows console turns Backspace into
 * `\b` and the chord into DEL — Windows Terminal included, since it hands the
 * console whole key events — while an xterm sends DEL for Backspace and `\b`
 * for the chord. Get it backwards and plain Backspace deletes whole words.
 */
export function ctrlBackspace(platform: NodeJS.Platform = process.platform): string {
  return platform === "win32" ? String.fromCharCode(127) : "\b";
}

/** Linux under WSL, whose clipboard is the Windows one. */
export function underWsl(env: NodeJS.ProcessEnv = process.env): boolean {
  if (process.platform !== "linux") return false;
  return env["WSL_DISTRO_NAME"] !== undefined || release().toLowerCase().includes("microsoft");
}

export type OptionReader = (name: string) => Promise<string>;

const readTmuxOption: OptionReader = (name) =>
  new Promise((resolve, reject) => {
    execFile("tmux", ["show-options", "-gv", name], { timeout: 2_000 }, (error, stdout) => {
      if (error !== null) reject(error);
      else resolve(stdout.trim());
    });
  });

/**
 * A warning when tmux will not pass the mouse on (§8.3.3).
 *
 * Without `set -g mouse on` tmux never forwards a mouse report to us, which
 * looks like a front end with a broken wheel and a selection that never
 * copies. Asked once at startup and only inside tmux; a tmux that cannot be
 * asked says nothing, because a guess here would be a false alarm.
 */
export async function tmuxMouseNotice(
  env: NodeJS.ProcessEnv = process.env,
  read: OptionReader = readTmuxOption,
): Promise<string | undefined> {
  if (env["TMUX"] === undefined || env["TMUX"] === "") return undefined;
  try {
    if ((await read("mouse")) !== "off") return undefined;
  } catch {
    return undefined;
  }
  return "tmux has its mouse off, so the wheel and drag-to-copy never reach wraith — add `set -g mouse on` to ~/.tmux.conf";
}
