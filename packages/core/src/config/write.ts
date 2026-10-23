import { existsSync } from "node:fs";
import { mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { dirname } from "node:path";
import type { z } from "zod";
import { AgentError } from "../errors";
import type { AppPaths } from "./paths";
import { configSchema, withHostSettings } from "./schema";

/**
 * Writing one setting, from inside the application, into one layer's file.
 */

/** `project` is the team's committed file, written only when a host names it. */
export type ConfigLayer = "user" | "project" | "projectLocal";

export interface SetConfigValue {
  /** Defaults to the personal project layer when there is a project directory. */
  layer?: ConfigLayer;
  /** Dotted, e.g. "defaultModel" or "permissions.classifier.enabled". */
  path: string;
  /** `undefined` removes the key, which is not the same as setting it to null. */
  value: unknown;
}

export interface SetConfigOptions {
  /** The extension `loadConfig` was given, or a host's setting is refused as unknown. */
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
 * Which file a change belongs in. Never the team's `.wraith/config.json`, which
 * is committed, unless asked for by name: the personal layer beside it, or the
 * user's own file when this is not a project at all.
 */
export function targetFor(paths: AppPaths, layer?: ConfigLayer): string {
  if (layer === "user") return paths.userConfig;
  const local = layer === "project" ? paths.projectConfig : paths.projectLocalConfig;
  if (layer !== undefined) {
    if (local === undefined) {
      throw invalid(
        `${paths.projectRoot} is not a project: its settings directory is your own. Write to the user layer instead.`,
        { projectRoot: paths.projectRoot },
      );
    }
    return local;
  }
  // The directory of the file itself: in a worktree that is the main
  // checkout's.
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
 * One layer's file, as it was written, never the merge. Adding a rule reads
 * this file and writes it back longer; reading the merged config would copy the
 * team's rules into the personal layer.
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
      // Overwriting a scalar would silently discard whatever is there.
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
 * Secrets have their own command and their own file.
 *
 * `redactConfig` protects what gets printed; nothing else protects what gets
 * written. Without this refusal, `config set` would put an API key into a file
 * meant to be shareable.
 */
function assertNotASecret(path: string): void {
  const provider = /^providers\.([^.]+)\.apiKey$/.exec(path)?.[1];
  if (provider !== undefined) {
    // `keyFor` is the hook a host uses for its own key storage.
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
 *   - Writes the layer, never the merge. Saving the merge would freeze today's
 *     defaults into the file, so no later default change would reach this user.
 *   - Writes the personal file (`targetFor`).
 *   - Returns that path, because a write to the wrong layer looks like a
 *     setting that did not save.
 *   - Validates the result before it is written: a file that fails the schema
 *     breaks the next start, when the command that wrote it is out of sight.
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
  // first entry written would make it vanish; it is written down alongside.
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
  // would be written and never read back.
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
