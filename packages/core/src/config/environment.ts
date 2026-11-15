import { readFile, readdir } from "node:fs/promises";
import { basename, join } from "node:path";
import type { AppPaths } from "./paths";

/**
 * The facts an agent would otherwise spend its first steps discovering, as a
 * fragment of its system prompt. Every line replaces at least one round trip.
 *
 * Here, not in `agent/`, because it reads the disk.
 */

/** Enough to recognise the project, short enough not to crowd the prompt. */
const MAX_LISTED_ENTRIES = 40;

export interface EnvironmentOptions {
  /** The workspace root: where the shell starts and relative paths resolve. */
  cwd: string;
  paths: Pick<AppPaths, "projectDir" | "projectRoot" | "repoRoot" | "checkoutRoot" | "gitDir">;
  /** Stated when given: a model told what it is hedges less and answers at its own length. */
  model?: string;
  /**
   * Lines that name the session, such as its scratch directory. They go last:
   * everything above is the same for every session of a project, and stays one
   * cached prefix.
   */
  session?: readonly string[];
}

export async function environmentBlock(options: EnvironmentOptions): Promise<string> {
  const { cwd, paths, model } = options;
  const checkout = await describeCheckout(paths);
  // The application's own directory is hidden with the two that crowd out everything else.
  const own = paths.projectDir === undefined ? [] : [basename(paths.projectDir)];
  const entries = await topLevel(cwd, new Set([".git", "node_modules", ...own]));

  const lines = [
    "## Environment",
    "",
    `Working directory: ${cwd}`,
    `Project root: ${paths.projectRoot}`,
    ...(model === undefined ? [] : [`Model: ${model}`]),
    `Platform: ${process.platform}`,
    "Shell for the bash tool: bash (POSIX syntax on every platform, Windows included)",
    `Today: ${new Date().toISOString().slice(0, 10)}`,
    `Git repository: ${checkout === undefined ? "no" : `yes, ${checkout}`}`,
  ];

  if (entries.length > 0) {
    lines.push("", `Top level of the working directory: ${entries.join(", ")}`);
  }

  lines.push(
    "",
    "Trust these facts instead of rediscovering them. In particular, do not run",
    "commands to find out which operating system or shell you are on.",
  );

  if (options.session !== undefined && options.session.length > 0) {
    lines.push("", ...options.session);
  }

  return lines.join("\n");
}

/**
 * "on branch x", and whose worktree this is when it is one. Undefined outside a
 * repository.
 */
export async function describeCheckout(
  paths: Pick<AppPaths, "repoRoot" | "checkoutRoot" | "gitDir">,
): Promise<string | undefined> {
  const branch = await gitBranch(paths.gitDir);
  if (branch === undefined) return undefined;
  const linked = paths.repoRoot === paths.checkoutRoot ? "" : `, in a worktree of ${paths.repoRoot}`;
  return `on branch ${branch}${linked}`;
}

/**
 * Read from the checkout's own `HEAD`, because spawning git costs a process.
 * The git directory comes resolved: in a worktree `.git` is a file, and the
 * main checkout's `HEAD` names somebody else's branch.
 */
async function gitBranch(gitDir: string | undefined): Promise<string | undefined> {
  if (gitDir === undefined) return undefined;
  let head: string;
  try {
    head = await readFile(join(gitDir, "HEAD"), "utf8");
  } catch {
    return undefined;
  }
  const match = /^ref: refs\/heads\/(.+)$/m.exec(head.trim());
  return match?.[1] ?? "(detached)";
}

async function topLevel(root: string, hidden: ReadonlySet<string>): Promise<string[]> {
  try {
    const found = await readdir(root, { withFileTypes: true });
    return found
      .filter((entry) => !hidden.has(entry.name))
      .slice(0, MAX_LISTED_ENTRIES)
      .map((entry) => (entry.isDirectory() ? `${entry.name}/` : entry.name));
  } catch {
    return [];
  }
}
