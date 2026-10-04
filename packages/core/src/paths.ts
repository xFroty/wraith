import { isAbsolute, relative, resolve, sep } from "node:path";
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

/** Workspace-relative posix spelling, used for rules, claims and display. */
export function workspaceRelative(cwd: string, path: string): string {
  const absolute = isAbsolute(path) ? resolve(path) : resolve(cwd, path);
  const result = relative(resolve(cwd), absolute);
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
}

/** Where a tool may act. A `ToolContext` is one, and so are `PolicyOptions`. */
export interface PathScope {
  cwd: string;
  roots?: readonly ExtraRoot[];
}

/**
 * The extra root holding this path, if one does.
 *
 * Absolute paths only: a relative one always means the workspace, so `../x`
 * cannot wander into a root by accident of where the two directories sit.
 */
export function extraRootOf(scope: PathScope, path: string): ExtraRoot | undefined {
  if (!isAbsolute(path)) return undefined;
  return scope.roots?.find((root) => isInsideWorkspace(root.path, path));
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

  if (isInsideWorkspace(where.cwd, path)) {
    return isAbsolute(path) ? resolve(path) : resolve(where.cwd, path);
  }

  const root = extraRootOf(where, path);
  if (root === undefined) {
    throw new AgentError(
      "tool/path-escape",
      `Path "${path}" is outside the workspace and cannot be used.`,
      { details: { path, cwd: toPosix(where.cwd) } },
    );
  }
  if (access === "write" && root.access === "read") {
    throw new AgentError("tool/path-escape", `Path "${path}" is read-only and cannot be written.`, {
      details: { path, root: toPosix(root.path) },
    });
  }
  return resolve(path);
}

/**
 * What a tool reports back: workspace-relative inside it, absolute outside.
 *
 * Forward slashes either way — the same string has to work in `read_file` and
 * in bash, where a backslash is an escape (§5.18).
 */
export function displayPath(cwd: string, path: string): string {
  return isInsideWorkspace(cwd, path)
    ? workspaceRelative(cwd, path)
    : toPosix(isAbsolute(path) ? resolve(path) : resolve(cwd, path));
}
