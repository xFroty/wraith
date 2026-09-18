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

/** Absolute path, or an AgentError when it would leave the workspace. */
export function resolveInWorkspace(cwd: string, path: string): string {
  if (!isInsideWorkspace(cwd, path)) {
    throw new AgentError(
      "tool/path-escape",
      `Path "${path}" is outside the workspace and cannot be used.`,
      { details: { path, cwd: toPosix(cwd) } },
    );
  }
  return isAbsolute(path) ? resolve(path) : resolve(cwd, path);
}
