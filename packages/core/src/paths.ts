import { isAbsolute, join, relative, resolve, sep } from "node:path";
import { AgentError } from "./errors";

/**
 * Every path a tool touches passes through here.
 *
 * Two jobs: keep the agent inside its workspace, and give the permission policy
 * one canonical spelling to match rules against. A rule saying `src/**` cannot
 * work if one call reports `src/a.ts` and another `H:\proj\src\a.ts`.
 *
 * It sits at the root next to `glob.ts` rather than under `tools/` because the
 * permission policy needs it too, and a policy reaching into the tool directory
 * would be the wrong way round — it is also the one knot that would have to be
 * untied first if the package is ever split into portable and Node-only
 * entrypoints (§5.10).
 *
 * `node:path` only: no filesystem. Symlinks are not resolved, because a check
 * that sometimes hits the disk and sometimes does not is worse than one that
 * never does. Escaping via a symlink is possible and accepted for now.
 */

export function toPosix(path: string): string {
  return path.split(sep).join("/").replace(/\\/g, "/");
}

/**
 * An optional path argument, as the workspace root when there is none.
 *
 * `?? "."` is not enough: models send `""` as often as they omit the field, and
 * an empty string passes `??` — which claimed an empty path to the permission
 * policy and left `describe` with nothing to say (§5.4).
 */
export function pathOrRoot(path: string | undefined): string {
  return path === undefined || path.trim() === "" ? "." : path;
}

/**
 * A drive path as a POSIX shell on Windows prints it — `/c/Users/x` from Git
 * Bash, `/mnt/c/…`, `/cygdrive/c/…` — as the path it names. `pwd` hands the
 * model that spelling, and its next `read_file` arrives with it (§5.18).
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

/** A directory outside the workspace that a host opened to the file tools (§5.18). */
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
 * the host opened. A bare `cwd` still works, for callers older than the roots.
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
 * in bash, where a backslash is an escape (§5.18).
 */
export function displayPath(cwd: string, path: string): string {
  return isInsideWorkspace(cwd, path) ? workspaceRelative(cwd, path) : toPosix(absoluteFrom(cwd, path));
}
