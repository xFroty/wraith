import { existsSync } from "node:fs";
import { mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { dirname } from "node:path";
import type { z } from "zod";
import { AgentError } from "../errors";
import type { AppPaths } from "./paths";
import { configSchema, withHostSettings } from "./schema";

/**
 * Writing one setting, from inside the application (§5.10.2).
 *
 * Until now the only write was `config init`: a whole file, created or left
 * alone. That was enough while settings were edited in a text editor, and stops
 * being enough the moment a `/model` command exists — so the operation lands
 * here rather than inside a React component, where it would be untestable and
 * would have to be written again for the next front end.
 */

export type ConfigLayer = "user" | "projectLocal";

export interface SetConfigValue {
  /** Defaults to the personal project layer when there is a project directory. */
  layer?: ConfigLayer;
  /** Dotted, e.g. "defaultModel" or "permissions.classifier.enabled". */
  path: string;
  /** `undefined` removes the key, which is not the same as setting it to null. */
  value: unknown;
}

export interface SetConfigOptions {
  /** The extension `loadConfig` was given, or a host's setting is refused as unknown (§5.10.4). */
  extend?: z.ZodObject;
}

const RENAME_RETRIES = 5;

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function hasPath(source: unknown, path: string): boolean {
  let cursor = source;
  for (const segment of path.split(".")) {
    if (!isPlainObject(cursor) || !Object.hasOwn(cursor, segment)) return false;
    cursor = cursor[segment];
  }
  return true;
}

function invalid(message: string, details: Record<string, unknown> = {}): AgentError {
  return new AgentError("config/invalid", message, { details });
}

/**
 * Which file a change belongs in.
 *
 * Never the team's `.wraith/config.json`: it is committed, and a model switched
 * from a status bar has no business travelling to everyone else's checkout. The
 * personal layer beside it, or the user's own file when this is not a project
 * at all (§5.10.2, rule 2).
 */
export function targetFor(paths: AppPaths, layer?: ConfigLayer): string {
  if (layer === "user") return paths.userConfig;
  const local = paths.projectLocalConfig;
  if (layer === "projectLocal") {
    if (local === undefined) {
      throw invalid(
        `${paths.projectRoot} is not a project: its settings directory is your own. Write to the user layer instead.`,
        { projectRoot: paths.projectRoot },
      );
    }
    return local;
  }
  // The directory of the file itself: in a worktree that is the main checkout's (§5.10).
  return local !== undefined && existsSync(dirname(local)) ? local : paths.userConfig;
}

/** Windows renames fail transiently while an indexer holds the target open. */
async function renameWithRetry(from: string, to: string): Promise<void> {
  for (let attempt = 0; ; attempt += 1) {
    try {
      await rename(from, to);
      return;
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (attempt >= RENAME_RETRIES || (code !== "EPERM" && code !== "EBUSY")) throw error;
      await new Promise((resolve) => setTimeout(resolve, 10 * (attempt + 1)));
    }
  }
}

/**
 * One layer's file, as it was written — never the merge.
 *
 * Exported because settings that hold a list cannot be set without it. "Add
 * this rule" means reading what this file already says and writing it back
 * longer, and a caller reading the merged config instead would copy the team's
 * rules into the personal layer on its way past (§5.10.2, rule 1).
 */
export async function readConfigLayer(path: string): Promise<Record<string, unknown>> {
  let contents: string;
  try {
    contents = await readFile(path, "utf8");
  } catch {
    return {};
  }

  let parsed: unknown;
  try {
    // Same tolerance as the loader: Windows editors add a BOM and JSON.parse
    // refuses it. Written back without one.
    parsed = JSON.parse(contents.replace(/^﻿/, ""));
  } catch (cause) {
    throw new AgentError("config/unreadable", `Config file is not valid JSON: ${path}`, {
      cause,
      details: { path },
    });
  }

  if (!isPlainObject(parsed)) {
    throw new AgentError("config/unreadable", `Config file must contain an object: ${path}`, {
      details: { path },
    });
  }
  return parsed;
}

/** Applies the change to a copy, leaving the caller's object alone. */
export function withValueAt(
  source: Record<string, unknown>,
  path: string,
  value: unknown,
): Record<string, unknown> {
  const segments = path.split(".");
  if (segments.length === 0 || segments.some((segment) => segment === "")) {
    throw invalid(`"${path}" is not a settings path.`, { path });
  }

  const root: Record<string, unknown> = { ...source };
  let cursor = root;

  for (const [index, segment] of segments.entries()) {
    const last = index === segments.length - 1;

    if (last) {
      if (value === undefined) delete cursor[segment];
      else cursor[segment] = value;
      break;
    }

    const existing = cursor[segment];
    if (existing !== undefined && !isPlainObject(existing)) {
      // Overwriting it would silently discard whatever is there; a scalar in
      // the middle of a settings path is a file the user has to look at.
      throw invalid(
        `"${segments.slice(0, index + 1).join(".")}" is not a group of settings, so "${path}" cannot be set.`,
        { path },
      );
    }
    // Copied on the way down, so nothing shared with the caller is mutated.
    const next = isPlainObject(existing) ? { ...existing } : {};
    cursor[segment] = next;
    cursor = next;
  }

  return root;
}

/**
 * Secrets have their own command and their own file (§5.14).
 *
 * `redactConfig` protects what gets printed; nothing protects what gets
 * written, so the refusal is here — otherwise `config set` is a documented way
 * to put an API key into a file that is meant to be shareable.
 */
function assertNotASecret(path: string): void {
  const provider = /^providers\.([^.]+)\.apiKey$/.exec(path)?.[1];
  if (provider !== undefined) {
    // `keyFor` is what a host hangs its own "store it like this" on (§5.15).
    throw invalid("Provider keys are not settings and are never written to a configuration file.", {
      path,
      keyFor: provider,
    });
  }
}

async function namesProviders(paths: AppPaths): Promise<boolean> {
  for (const file of [paths.userConfig, paths.projectConfig, paths.projectLocalConfig]) {
    if (file !== undefined && "providers" in (await readConfigLayer(file))) return true;
  }
  return false;
}

/**
 * Sets one key and answers with the file it changed.
 *
 * Four rules, each of which has cost somebody something:
 *
 *   1. what is written is the layer, never the merged configuration — saving
 *      the merge would freeze today's defaults into the file, and no future
 *      change to a default would ever reach this user again;
 *   2. the file is the personal one (`targetFor`);
 *   3. the path comes back, because writing to the wrong layer is silent and
 *      looks exactly like "the setting did not save" — the shape of the M5 bug
 *      where `config init` wrote to the home directory;
 *   4. the result is validated *before* it lands. A file that fails the schema
 *      breaks the *next* start, by which time the command that broke it is out
 *      of sight — which is precisely how `permissions.classifier.enabled` set
 *      to the string "true" would present itself.
 */
export async function setConfigValue(
  paths: AppPaths,
  change: SetConfigValue,
  options: SetConfigOptions = {},
): Promise<string> {
  assertNotASecret(change.path);

  const target = targetFor(paths, change.layer);
  let layer = await readConfigLayer(target);
  // The default provider exists only until some file names `providers`, so the
  // first entry written would make it vanish; it is written down alongside (§5.10.2, rule 7).
  if (change.path.startsWith("providers.") && !(await namesProviders(paths))) {
    for (const [name, entry] of Object.entries(configSchema.parse({}).providers)) {
      layer = withValueAt(layer, `providers.${name}.type`, entry.type);
    }
  }
  const next = withValueAt(layer, change.path, change.value);

  const parsed = withHostSettings(options.extend).safeParse(next);
  if (!parsed.success) {
    const summary = parsed.error.issues
      .map((issue) => `${issue.path.join(".") || "(root)"}: ${issue.message}`)
      .join("; ");
    throw invalid(`That setting would make the configuration invalid — ${summary}`, {
      path: change.path,
      file: target,
    });
  }
  // The schema strips a name it does not know and still says yes, so a typo
  // would be written and never read back (§5.10.2, rule 8).
  if (change.value !== undefined && !hasPath(parsed.data, change.path)) {
    throw invalid(`"${change.path}" is not a setting.`, { path: change.path, file: target });
  }

  await mkdir(dirname(target), { recursive: true });

  // Written aside and moved into place: a reader — including the next start of
  // this very process — sees the old file or the new one, never half of either.
  const temporary = `${target}.${String(process.pid)}.tmp`;
  try {
    await writeFile(temporary, `${JSON.stringify(next, null, 2)}\n`, "utf8");
    await renameWithRetry(temporary, target);
  } finally {
    await rm(temporary, { force: true }).catch(() => undefined);
  }

  return target;
}
