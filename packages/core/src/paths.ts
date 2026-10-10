import { isAbsolute, join, relative, resolve, sep } from "node:path";
import { AgentError } from "./errors";

/**
 * Every path a tool touches passes through here. It keeps the agent inside the
 * workspace and gives the permission policy one canonical spelling to match
 * rules against. The permission policy needs it too, so it stays out of
 * `tools/`.
 *
 * `node:path` only, with no filesystem access. Symlinks are not resolved;
 * escaping the workspace through a symlink is possible and accepted for now.
 */

export function toPosix(path: string): string {
  return path.split(sep).join("/").replace(/\\/g, "/");
}

/**
 * An optional path argument, as the workspace root when there is none.
 *
 * An empty or blank string counts as none too; without that, an empty path
 * reaches the permission policy, and `describe` has nothing to say.
 */
export function pathOrRoot(path: string | undefined): string {
  return path === undefined || path.trim() === "" ? "." : path;
}

/**
 * A drive path as a POSIX shell on Windows prints it — `/c/Users/x` from Git
 * Bash, `/mnt/c/…`, `/cygdrive/c/…` — as the path it names. `pwd` hands the
 * model that spelling, and its next `read_file` arrives with it.
 */
export function fromShellPath(path: string, windows: boolean = sep === "\\"): string {
  if (!windows) return path;
  const match = /^\/(?:(?:mnt|cygdrive)\/)?([A-Za-z])(?=\/|$)/.exec(path);
  if (match?.[1] === undefined) return path;
  return `${match[1].toUpperCase()}:${path.slice(match[0].length) || "/"}`;
}

function absoluteFrom(cwd: string, path: string): string {
  const native = fromShellPath(path);
  return isAbsolute(native) ? resolve(native) : resolve(cwd, native);
}

/** Workspace-relative posix spelling, used for rules, claims and display. */
export function workspaceRelative(cwd: string, path: string): string {
  const result = relative(resolve(cwd), absoluteFrom(cwd, path));
  return result === "" ? "." : toPosix(result);
}

export function isInsideWorkspace(cwd: string, path: string): boolean {
  const result = workspaceRelative(cwd, path);
  return result !== ".." && !result.startsWith("../") && !isAbsolute(result);
}

/** A directory outside the workspace that a host opened to the file tools. */
export interface ExtraRoot {
  /** Absolute. */
  path: string;
  /** `write` includes reading. */
  access: "read" | "write";
  /**
   * The same directory as the shell spells it, when no rule can derive that:
   * Git Bash shows the Windows temp directory as `/tmp`. A path under the alias
   * means this root.
   */
  alias?: string;
}

/** Where a tool may act. A `ToolContext` is one, and so are `PolicyOptions`. */
export interface PathScope {
  cwd: string;
  roots?: readonly ExtraRoot[];
}

/**
 * The extra root holding this path, and the path as the disk knows it.
 *
 * Absolute paths only: a relative one always means the workspace, so `../x`
 * cannot wander into a root by accident of where the two directories sit.
 */
function placeInRoot(
  scope: PathScope,
  path: string,
): { root: ExtraRoot; absolute: string } | undefined {
  const spelled = toPosix(path);

  for (const root of scope.roots ?? []) {
    const { alias } = root;
    const native =
      alias !== undefined && (spelled === alias || spelled.startsWith(`${alias}/`))
        ? join(root.path, spelled.slice(alias.length))
        : fromShellPath(path);
    // Checked after the alias is undone, so `<alias>/../x` is still an escape.
    if (isAbsolute(native) && isInsideWorkspace(root.path, native)) {
      return { root, absolute: resolve(native) };
    }
  }
  return undefined;
}

export function extraRootOf(scope: PathScope, path: string): ExtraRoot | undefined {
  return placeInRoot(scope, path)?.root;
}

/**
 * Absolute path, or an AgentError when it leaves the workspace and every root
 * the host opened. A bare `cwd` string is accepted as the scope.
 */
export function resolveInWorkspace(
  scope: string | PathScope,
  path: string,
  access: "read" | "write" = "read",
): string {
  const where: PathScope = typeof scope === "string" ? { cwd: scope } : scope;

  if (isInsideWorkspace(where.cwd, path)) return absoluteFrom(where.cwd, path);

  const placed = placeInRoot(where, path);
  if (placed === undefined) {
    throw new AgentError(
      "tool/path-escape",
      `Path "${path}" is outside the workspace and cannot be used.`,
      { details: { path, cwd: toPosix(where.cwd) } },
    );
  }
  if (access === "write" && placed.root.access === "read") {
    throw new AgentError("tool/path-escape", `Path "${path}" is read-only and cannot be written.`, {
      details: { path, root: toPosix(placed.root.path) },
    });
  }
  return placed.absolute;
}

/**
 * What a tool reports back: workspace-relative inside it, absolute outside.
 *
 * Forward slashes either way — the same string has to work in `read_file` and
 * in bash, where a backslash is an escape.
 */
export function displayPath(cwd: string, path: string): string {
  return isInsideWorkspace(cwd, path) ? workspaceRelative(cwd, path) : toPosix(absoluteFrom(cwd, path));
}
