import { chmod, mkdir, readFile, writeFile } from "node:fs/promises";
import { dirname } from "node:path";
import { credentialsSchema, type Credentials } from "@wraith-ai/core";

/**
 * The credentials file, read and written in one place (§5.14).
 *
 * Its own module rather than a private half of `key set`, because a second
 * caller arrived: the TUI's provider screen puts a key in exactly the same
 * place, and a second copy of "read, merge, write with mode 600" is a second
 * place for the mode to be forgotten.
 */

const FILE_MODE = 0o600;

export async function readCredentials(path: string): Promise<Credentials> {
  let contents: string;
  try {
    contents = await readFile(path, "utf8");
  } catch {
    return {};
  }
  // A damaged file is not a reason to refuse to fix it, but it is a reason not
  // to overwrite silently — loadConfig has already reported it by this point.
  const parsed = credentialsSchema.safeParse(JSON.parse(contents.replace(/^﻿/, "")));
  return parsed.success ? parsed.data : {};
}

export async function writeCredentials(path: string, credentials: Credentials): Promise<void> {
  await mkdir(dirname(path), { recursive: true });
  await writeFile(path, `${JSON.stringify(credentials, null, 2)}\n`, {
    encoding: "utf8",
    mode: FILE_MODE,
  });
  // `mode` on writeFile applies to a file being created; an existing one keeps
  // whatever it had. On Windows this is close to a no-op, and the defence there
  // is the profile directory's own access control.
  await chmod(path, FILE_MODE).catch(() => undefined);
}

/** Stores one provider's key, leaving every other entry as it was. */
export async function storeKey(path: string, provider: string, key: string): Promise<void> {
  const credentials = await readCredentials(path);
  credentials[provider] = { apiKey: key };
  await writeCredentials(path, credentials);
}
