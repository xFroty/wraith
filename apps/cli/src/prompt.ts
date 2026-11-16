import { readFile } from "node:fs/promises";
import {
  AgentError,
  type AppPaths,
  TOOL_POLICY_GUIDANCE,
  composeSystemPrompt,
  describeCheckout,
  environmentBlock,
  toPosix,
} from "@wraith-ai/core";
import PRODUCT_PROMPT_FILE from "./prompts/system.md" with { type: "file" };
import type { SessionRoots } from "./roots";

/**
 * The system prompt this application gives its agent. The core owns
 * `TOOL_POLICY_GUIDANCE`, which the permission model depends on.
 *
 * A project may replace the product half with `.wraith/prompt.md`, a user with
 * `~/.wraith/prompt.md`. The guidance and environment block are always added.
 *
 * The product half is an asset import: an `import.meta.dir` path does not
 * resolve in a compiled binary. An unreadable asset throws (`productPrompt`).
 */

async function readIfPresent(path: string): Promise<string | undefined> {
  try {
    return await readFile(path, "utf8");
  } catch {
    return undefined;
  }
}

/** The core's environment block, with the directories this session owns named at its end. */
export function sessionEnvironment(
  paths: AppPaths,
  cwd: string,
  model?: string,
  session?: SessionRoots,
): Promise<string> {
  return environmentBlock({
    cwd,
    paths,
    ...(model === undefined ? {} : { model }),
    ...(session === undefined ? {} : { session: scratchLines(session) }),
  });
}

/** The spelling bash uses for a root, or `undefined` when there is none. */
function shellSpelling(session: SessionRoots, path: string): string | undefined {
  return session.roots.find((root) => root.path === path)?.alias;
}

// One spelling only: the model is not told the bash alias, because nothing
// outside bash translates it. The tools accept it unannounced.
function scratchLines(session: SessionRoots): string[] {
  return [
    `Scratch directory: ${toPosix(session.scratchpad)}`,
    "Put temporary files there — clones, downloads, throwaway scripts — not in the project",
    "and not elsewhere in the system temp directory. It belongs to this session, and the",
    "file tools read and write in it without asking.",
    // Unnamed, a model took a log path outside the workspace for one it may not read.
    `Background task logs: ${toPosix(session.tasksDir)}`,
    "Read them with read_file or grep, without asking. A log stays after its task ends.",
  ];
}

/**
 * The trust boundary, as the classifier's template expects it.
 *
 * Built from the same facts as the environment block. Inside means the
 * workspace this run was pointed at. The application builds it because
 * `agent/` may not read the disk.
 */
export async function trustBoundary(
  paths: AppPaths,
  cwd: string,
  session?: SessionRoots,
): Promise<string> {
  const checkout = await describeCheckout(paths);
  const repository = checkout === undefined ? "not a git repository" : `a git repository ${checkout}`;

  // Ours, and outside the workspace: unnamed, a command writing to the scratch
  // directory would read as one leaving the boundary.
  const named = (label: string, path: string): string => {
    const alias = session === undefined ? undefined : shellSpelling(session, path);
    return `${label} at ${toPosix(path)}${alias === undefined ? "" : ` (${alias} in bash)`}`;
  };
  const own =
    session === undefined
      ? []
      : [
          named("this session's scratch directory", session.scratchpad),
          named("its background task logs", session.tasksDir),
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
 * The prompt shipped with the product. Unlike an override, which may be absent,
 * it must be readable: when it is not, the build is incomplete, and the start
 * fails rather than running a degraded agent.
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
    await sessionEnvironment(paths, cwd, model, session),
    TOOL_POLICY_GUIDANCE,
  );
}
