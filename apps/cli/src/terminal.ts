import { homedir } from "node:os";

// What the front end may not ask for itself: `apps/tui` reads no environment,
// so the two questions a terminal answers are settled here (§4).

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
