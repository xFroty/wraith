import { spawn } from "node:child_process";
import { writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, win32 } from "node:path";

/**
 * Hands a conversation to the user's editor. It writes to disk and reads the
 * environment, which `apps/tui` may not do.
 *
 * It decides whether the editor needs the terminal: `vim` needs the screen to
 * itself and Notepad does not, and taking the front end down for a windowed
 * editor blanks it for no reason.
 */

export type SuspendOnEdit = "auto" | "always" | "never";

export interface EditorHandle {
  /** Whether opening it needs the terminal, so the front end must stand down. */
  needsTerminal: boolean;
  open(text: string): Promise<void>;
}

/**
 * Editors that open a window of their own. There is no portable way to tell a
 * console program from a windowed one before running it, so this list decides.
 * An editor not named here gives up the terminal: a terminal editor denied the
 * screen is unusable, while a windowed one given it only blinks the front end.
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
  // Windows rules split on both slashes; POSIX ones would keep a `C:\…` path whole.
  const name = win32.basename(first);
  return name.slice(0, name.length - win32.extname(name).length).toLowerCase();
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
          // A windowed editor is not waited on: the file is never read back, so
          // waiting would hold the front end while the window stays open.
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
