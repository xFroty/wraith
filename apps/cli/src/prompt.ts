import { readFile, readdir } from "node:fs/promises";
import { join } from "node:path";
import {
  AgentError,
  type AppPaths,
  TOOL_POLICY_GUIDANCE,
  composeSystemPrompt,
  toPosix,
} from "@wraith-ai/core";
import PRODUCT_PROMPT_FILE from "./prompts/system.md" with { type: "file" };
import type { SessionRoots } from "./roots";

/**
 * The system prompt this application gives its agent.
 *
 * It lives here rather than in the core because it is a product decision, not a
 * contract: anyone building on `@wraith-ai/core` writes their own (§8.2.1).
 * What the core does own is `TOOL_POLICY_GUIDANCE` — the paragraph the
 * permission model depends on, which a consumer could otherwise drop without
 * ever knowing it existed.
 *
 * A project may replace the product half with `.wraith/prompt.md`, and a user
 * with `~/.wraith/prompt.md`. The guidance and the environment block are added
 * either way: an override is a change of personality, not permission to break
 * the tool contract or to work blind.
 *
 * The product half arrives as an **asset import**, not as a path built from
 * `import.meta.dir`. In a compiled binary that directory does not exist —
 * measured, not assumed: the join resolves to `B:\~BUN\root\prompts\system.md`
 * and fails with ENOENT, and because the read below is forgiving the binary
 * would start a perfectly healthy-looking agent with no product prompt at all
 * (§11). Nothing would say so. That is why this one read is *not* forgiving.
 */

/** Enough to recognise the project, short enough not to crowd the prompt. */
const MAX_LISTED_ENTRIES = 40;
const HIDDEN_FROM_LISTING = new Set([".git", "node_modules", ".wraith"]);

async function readIfPresent(path: string): Promise<string | undefined> {
  try {
    return await readFile(path, "utf8");
  } catch {
    return undefined;
  }
}

/**
 * Branch straight from the checkout's own `HEAD`, because spawning git costs a
 * process. Its git directory comes resolved: in a worktree `.git` is a file,
 * and the main checkout's `HEAD` names somebody else's branch (§5.10).
 */
async function gitBranch(paths: AppPaths): Promise<string | undefined> {
  if (paths.gitDir === undefined) return undefined;
  const head = await readIfPresent(join(paths.gitDir, "HEAD"));
  if (head === undefined) return undefined;
  const match = /^ref: refs\/heads\/(.+)$/m.exec(head.trim());
  return match?.[1] ?? "(detached)";
}

/** "on branch x", and whose worktree this is when it is one. */
function describeCheckout(paths: AppPaths, branch: string): string {
  const linked = paths.repoRoot === paths.checkoutRoot ? "" : `, in a worktree of ${paths.repoRoot}`;
  return `on branch ${branch}${linked}`;
}

async function topLevel(root: string): Promise<string[]> {
  try {
    const found = await readdir(root, { withFileTypes: true });
    return found
      .filter((entry) => !HIDDEN_FROM_LISTING.has(entry.name))
      .slice(0, MAX_LISTED_ENTRIES)
      .map((entry) => (entry.isDirectory() ? `${entry.name}/` : entry.name));
  } catch {
    return [];
  }
}

/**
 * What the agent would otherwise spend its first three steps discovering.
 *
 * This is the fix for a real session: with no environment the model probed with
 * `find … | wc -l`, then cmd syntax, then PowerShell, because nothing told it
 * which platform, which shell, or what the project even looks like. Every line
 * here replaces at least one round trip, and round trips are the expensive part.
 */
export async function environmentBlock(
  paths: AppPaths,
  cwd: string,
  model?: string,
  session?: SessionRoots,
): Promise<string> {
  const branch = await gitBranch(paths);
  const entries = await topLevel(cwd);

  const lines = [
    "## Environment",
    "",
    `Working directory: ${cwd}`,
    `Project root: ${paths.projectRoot}`,
    // Both comparable agents state the model. It changes how much a model
    // hedges and how long an answer it writes, so leaving it out is not neutral.
    ...(model === undefined ? [] : [`Model: ${model}`]),
    `Platform: ${process.platform}`,
    "Shell for the bash tool: bash (POSIX syntax on every platform, Windows included)",
    `Today: ${new Date().toISOString().slice(0, 10)}`,
    `Git repository: ${branch === undefined ? "no" : `yes, ${describeCheckout(paths, branch)}`}`,
  ];

  if (entries.length > 0) {
    lines.push("", `Top level of the working directory: ${entries.join(", ")}`);
  }

  lines.push(
    "",
    "Trust these facts instead of rediscovering them. In particular, do not run",
    "commands to find out which operating system or shell you are on.",
  );

  // Last, because the path names the session: everything above it is the same
  // for every session of this project, and stays one cached prefix (§5.12).
  if (session !== undefined) lines.push("", ...scratchLines(session));

  return lines.join("\n");
}

/** How bash prints a root, when that is not how we do (§5.18). */
function shellSpelling(session: SessionRoots, path: string): string | undefined {
  return session.roots.find((root) => root.path === path)?.alias;
}

function scratchLines(session: SessionRoots): string[] {
  const alias = shellSpelling(session, session.scratchpad);
  return [
    `Scratch directory: ${toPosix(session.scratchpad)}`,
    "Put temporary files there — clones, downloads, throwaway scripts — not in the project",
    "and not elsewhere in the system temp directory. It belongs to this session, and the",
    "file tools read and write in it without asking.",
    ...(alias === undefined ? [] : [`bash prints it as ${alias}; both spellings work in every tool.`]),
  ];
}

/**
 * The trust boundary, as the classifier's template expects it (§5.13).
 *
 * Built from the same facts as the environment block, because they are the same
 * facts: what counts as "inside" is the workspace this run was pointed at. The
 * core cannot assemble this — it would have to read the disk, which `agent/`
 * may not do (§4) — so the application hands it over as a finished sentence.
 */
export async function trustBoundary(
  paths: AppPaths,
  cwd: string,
  session?: SessionRoots,
): Promise<string> {
  const branch = await gitBranch(paths);
  const repository =
    branch === undefined ? "not a git repository" : `a git repository ${describeCheckout(paths, branch)}`;

  // Ours, and outside the workspace: unnamed, a command writing to the scratch
  // directory would read as one leaving the boundary (§5.18).
  const named = (label: string, path: string): string => {
    const alias = session === undefined ? undefined : shellSpelling(session, path);
    return `${label} at ${toPosix(path)}${alias === undefined ? "" : ` (${alias} in bash)`}`;
  };
  const own =
    session === undefined
      ? []
      : [
          named("this session's scratch directory", session.scratchpad),
          ...(session.resultsDir === undefined
            ? []
            : [named("its saved tool output", session.resultsDir)]),
        ];

  return [
    `Inside the trust boundary: the workspace at ${cwd} (${repository}),`,
    `whose project root is ${paths.projectRoot}${own.map((entry) => `; ${entry}`).join("")}.`,
    "Outside it: every other directory, every other repository,",
    "every network host and every cloud account.",
  ].join(" ");
}

/**
 * The prompt shipped with the product, read loudly.
 *
 * An override going missing is normal — most people have none. This one going
 * missing means the asset did not make it into the build, and a degraded agent
 * is a far worse answer than a failed start: the symptom would be worse replies
 * on somebody else's machine, weeks later, with nothing to point at.
 */
async function productPrompt(): Promise<string> {
  try {
    return await readFile(PRODUCT_PROMPT_FILE, "utf8");
  } catch (cause) {
    throw new AgentError(
      "config/unreadable",
      `Could not read the built-in system prompt (${PRODUCT_PROMPT_FILE}). This build is incomplete.`,
      { cause, details: { path: PRODUCT_PROMPT_FILE } },
    );
  }
}

export async function loadSystemPrompt(
  paths: AppPaths,
  cwd: string,
  model?: string,
  session?: SessionRoots,
): Promise<string> {
  const override =
    (paths.projectPrompt === undefined ? undefined : await readIfPresent(paths.projectPrompt)) ??
    (await readIfPresent(paths.userPrompt));
  const product = override ?? (await productPrompt());

  return composeSystemPrompt(
    product,
    await environmentBlock(paths, cwd, model, session),
    TOOL_POLICY_GUIDANCE,
  );
}
