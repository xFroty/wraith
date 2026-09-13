import { spawn } from "node:child_process";
import { writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, extname, join } from "node:path";

/**
 * Hands a conversation to the user's editor — here rather than in `apps/tui`,
 * which may touch neither the disk nor the environment (§4).
 *
 * The question this file exists to answer is not "which editor" but "does it
 * want the terminal": `vim` needs the screen to itself and Notepad does not,
 * and taking the front end down for the second one blanks it for no reason.
 */

export type SuspendOnEdit = "auto" | "always" | "never";

export interface EditorHandle {
  /** Whether opening it needs the terminal, so the front end must stand down. */
  needsTerminal: boolean;
  open(text: string): Promise<void>;
}

/**
 * Editors that open a window of their own.
 *
 * A list, because nothing can be asked — there is no portable way to tell a
 * console program from a windowed one before running it. The default for
 * anything not named here is to give up the terminal, and that asymmetry is
 * the point: a terminal editor denied the screen is invisible and unusable,
 * while a window editor given it merely blinks the front end away and back.
 */
const WINDOWED = new Set([
  "notepad",
  "notepad++",
  "notepadqq",
  "wordpad",
  "write",
  "code",
  "code-insiders",
  "codium",
  "vscodium",
  "cursor",
  "windsurf",
  "zed",
  "zeditor",
  "subl",
  "sublime_text",
  "atom",
  "gedit",
  "kate",
  "kwrite",
  "mousepad",
  "xed",
  "pluma",
  "leafpad",
  "gvim",
  "mvim",
  "macvim",
  "textedit",
  "bbedit",
  "idea",
  "webstorm",
  "pycharm",
  "phpstorm",
  "rubymine",
  "goland",
  "clion",
  "rider",
  "fleet",
  "open",
  "start",
]);

/**
 * The program out of a command line: `$EDITOR` is a command by convention, not
 * a path, so `code --wait` and `"C:\Program Files\…\notepad++.exe" -multiInst`
 * both have to come back as one lowercase name.
 */
export function editorName(command: string): string {
  const quoted = /^\s*"([^"]+)"/.exec(command);
  const first = quoted?.[1] ?? command.trim().split(/\s+/)[0] ?? "";
  const name = basename(first);
  return name.slice(0, name.length - extname(name).length).toLowerCase();
}

export function opensAWindow(command: string): boolean {
  return WINDOWED.has(editorName(command));
}

/** What to run when nothing is configured. Present on both platforms by default. */
export function editorCommand(): string {
  const configured = (process.env.VISUAL ?? process.env.EDITOR ?? "").trim();
  if (configured !== "") return configured;
  return process.platform === "win32" ? "notepad" : "vi";
}

/** One file per process, reused: repeated reads must not litter the temp dir. */
function transcriptPath(): string {
  return join(tmpdir(), `wraith-transcript-${String(process.pid)}.txt`);
}

export function editorHandle(mode: SuspendOnEdit): EditorHandle {
  const command = editorCommand();
  const needsTerminal =
    mode === "always" ? true : mode === "never" ? false : !opensAWindow(command);

  return {
    needsTerminal,
    open: async (text) => {
      const file = transcriptPath();
      await writeFile(file, text, "utf8");

      // Not deleted afterwards: an editor that returns at once — `EDITOR=code`
      // without `--wait` is the common one — would find the file already gone.
      await new Promise<void>((resolve, reject) => {
        const child = spawn(`${command} "${file}"`, {
          // The shell, because `$EDITOR` is a command line and splitting it
          // ourselves would break `code --wait`.
          shell: true,
          // A windowed editor is handed the file and forgotten: we never read
          // it back, so waiting would only hold the front end hostage to a
          // window the user may leave open for an hour.
          stdio: needsTerminal ? "inherit" : "ignore",
          windowsHide: !needsTerminal,
        });

        child.on("error", reject);
        if (needsTerminal) {
          child.on("close", () => resolve());
          return;
        }
        child.on("spawn", () => {
          child.unref();
          resolve();
        });
      });
    },
  };
}
