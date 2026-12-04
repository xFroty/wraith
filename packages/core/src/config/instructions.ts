import { readFile } from "node:fs/promises";
import path from "node:path";
import { instructionFileBlock } from "../agent/instructions";
import type { ProjectTrust } from "./load";
import type { AppPaths } from "./paths";
import type { Config } from "./schema";

/**
 * AGENTS.md and the files like it: what the user and a project's authors tell
 * the agent. Read here, by the host; the loop puts the text into the history
 * as a message, never into the system prompt, where a repository's words
 * would speak with the application's authority.
 */

export interface InstructionFile {
  path: string;
  /** The user's own file, or one of the project's. */
  scope: "user" | "project";
  /** As read, before any cut. */
  bytes: number;
  /** Cut at `instructions.maxBytes`; the text says so to the model too. */
  truncated: boolean;
}

export interface Instructions {
  /** For `createAgent({ instructions })`: every file in a block naming its path. */
  text: string;
  files: InstructionFile[];
}

/**
 * What decides what may be read: the settings, the paths, and the trust
 * decision they were loaded under. A `LoadedConfig` is one; taking the three
 * together keeps a project's files from being read on a decision made elsewhere.
 */
export interface InstructionSource {
  config: Pick<Config, "instructions">;
  paths: Pick<AppPaths, "userDir" | "checkoutRoot">;
  project: ProjectTrust;
}

export interface LoadInstructionsOptions {
  /** The workspace: files are looked for from the checkout's root down to here. */
  cwd: string;
  /** For tests. Null when the file cannot be read. */
  readFile?: (path: string) => Promise<string | null>;
}

/**
 * The directories a project's files are looked for in, outermost first: the
 * checkout's root down to `cwd`. A worktree is its own checkout, so the main
 * one's copy of a file is never read beside the worktree's.
 */
export function instructionDirs(
  checkoutRoot: string,
  cwd: string,
  pathModule: Pick<typeof path, "relative" | "isAbsolute" | "join" | "sep"> = path,
): string[] {
  const relative = pathModule.relative(checkoutRoot, cwd);
  if (relative === "") return [checkoutRoot];
  if (relative.startsWith("..") || pathModule.isAbsolute(relative)) return [cwd];
  const dirs = [checkoutRoot];
  let current = checkoutRoot;
  for (const part of relative.split(pathModule.sep)) {
    current = pathModule.join(current, part);
    dirs.push(current);
  }
  return dirs;
}

async function defaultRead(file: string): Promise<string | null> {
  try {
    return await readFile(file, "utf8");
  } catch {
    return null;
  }
}

/** The first of `names` that can be read in `dir`. */
async function firstIn(
  dir: string,
  names: readonly string[],
  read: (file: string) => Promise<string | null>,
): Promise<{ path: string; text: string } | undefined> {
  for (const name of names) {
    const file = path.join(dir, name);
    const text = await read(file);
    if (text !== null) return { path: file, text: text.replace(/^\uFEFF/u, "") };
  }
  return undefined;
}

/** Cut to at most `limit` bytes of UTF-8, without leaving half a character. */
function cutToBytes(text: string, limit: number): string {
  return Buffer.from(text, "utf8").subarray(0, limit).toString("utf8").replace(/\uFFFD+$/u, "");
}

/**
 * The user's file, then the project's from the checkout's root down to `cwd`,
 * the project's only when it is trusted. Undefined when there is nothing.
 */
export async function loadInstructions(
  source: InstructionSource,
  options: LoadInstructionsOptions,
): Promise<Instructions | undefined> {
  const { files: names, maxBytes } = source.config.instructions;
  if (names.length === 0 || maxBytes === 0) return undefined;
  const read = options.readFile ?? defaultRead;

  const found: { path: string; text: string; scope: InstructionFile["scope"] }[] = [];
  const own = await firstIn(source.paths.userDir, names, read);
  if (own !== undefined) found.push({ ...own, scope: "user" });
  if (source.project === "trusted") {
    for (const dir of instructionDirs(source.paths.checkoutRoot, options.cwd)) {
      const file = await firstIn(dir, names, read);
      if (file !== undefined) found.push({ ...file, scope: "project" });
    }
  }
  if (found.length === 0) return undefined;

  let left = maxBytes;
  const files: InstructionFile[] = [];
  const blocks: string[] = [];
  for (const file of found) {
    const bytes = Buffer.byteLength(file.text, "utf8");
    const truncated = bytes > left;
    const text = truncated ? cutToBytes(file.text, left) : file.text;
    left = Math.max(0, left - bytes);
    files.push({ path: file.path, scope: file.scope, bytes, truncated });
    const note = truncated ? "\n[The rest of this file was cut: it is over the size limit for instructions.]" : "";
    blocks.push(instructionFileBlock(file.path, `${text.trimEnd()}${note}`));
  }

  const text = [
    `The working directory is ${options.cwd}. The user's own file comes first, then the project's from its root down; where two disagree, the later one wins.`,
    ...blocks,
  ].join("\n\n");
  return { text, files };
}

/**
 * The project's files that would be read if it were trusted, for the trust
 * question and for what an untrusted load reports. The user's own file is not
 * the project's and is never in it.
 */
export function projectInstructionFiles(
  checkoutRoot: string,
  cwd: string,
  names: readonly string[],
  exists: (file: string) => boolean,
  pathModule: Pick<typeof path, "relative" | "isAbsolute" | "join" | "sep"> = path,
): string[] {
  return instructionDirs(checkoutRoot, cwd, pathModule).flatMap((dir) => {
    const name = names.find((candidate) => exists(pathModule.join(dir, candidate)));
    return name === undefined ? [] : [pathModule.join(dir, name)];
  });
}
