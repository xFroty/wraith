import { chmod, mkdir, open, readFile, rename, rm, stat, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { AgentError, type CredentialStore, type OAuthCredential } from "@wraith-ai/core";

/**
 * Sign-ins on disk, one file per provider (§5.17).
 *
 * Apart from `credentials.json` because a token changes while the process
 * runs: that file is read once into `Config` and written without a lock, and
 * either would sooner or later write a spent refresh token back over a live one.
 * One file per provider, so a refresh of one never rewrites another's entry.
 */

const FILE_MODE = 0o600;
const DIR_MODE = 0o700;

/** Twice the core's refresh timeout: a holder still refreshing is never evicted. */
const STALE_LOCK_MS = 30_000;
const LOCK_DEADLINE_MS = 45_000;

const RENAME_ATTEMPTS = 10;
/** What an antivirus or indexer briefly holding the file looks like on Windows. */
const TRANSIENT_RENAME = new Set(["EPERM", "EBUSY", "EACCES"]);

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
const errorCode = (error: unknown) => (error as NodeJS.ErrnoException | undefined)?.code;

function fileFor(dir: string, provider: string): string {
  // Provider names come from config; one with a separator must not pick its own path.
  if (!/^[A-Za-z0-9._-]+$/.test(provider)) {
    throw new AgentError("config/invalid", `Provider name "${provider}" cannot be used as a file name.`, {
      details: { provider },
    });
  }
  return join(dir, `${provider}.json`);
}

function parseCredential(text: string): OAuthCredential | undefined {
  try {
    const value = JSON.parse(text.replace(/^﻿/, "")) as Partial<OAuthCredential> | null;
    if (
      typeof value?.access === "string" &&
      typeof value.refresh === "string" &&
      typeof value.expires === "number"
    ) {
      return { access: value.access, refresh: value.refresh, expires: value.expires };
    }
  } catch {
    // Unreadable is the same as absent: the answer is to sign in again.
  }
  return undefined;
}

async function readCredential(file: string): Promise<OAuthCredential | undefined> {
  try {
    return parseCredential(await readFile(file, "utf8"));
  } catch {
    return undefined;
  }
}

/** Reads take no lock, so a reader must never find half a file. */
async function writeAtomically(file: string, credential: OAuthCredential): Promise<void> {
  const temp = `${file}.${String(process.pid)}.${String(Date.now())}.tmp`;
  await writeFile(temp, `${JSON.stringify(credential, null, 2)}\n`, { encoding: "utf8", mode: FILE_MODE });
  await chmod(temp, FILE_MODE).catch(() => undefined);

  for (let attempt = 1; ; attempt += 1) {
    try {
      await rename(temp, file);
      return;
    } catch (error) {
      if (!TRANSIENT_RENAME.has(errorCode(error) ?? "") || attempt >= RENAME_ATTEMPTS) {
        await rm(temp, { force: true });
        throw error;
      }
      await sleep(20 * attempt);
    }
  }
}

async function isStale(lock: string): Promise<boolean> {
  try {
    return Date.now() - (await stat(lock)).mtimeMs > STALE_LOCK_MS;
  } catch {
    // Gone already: the next attempt will simply take it.
    return false;
  }
}

async function withLock<T>(lock: string, work: () => Promise<T>): Promise<T> {
  const deadline = Date.now() + LOCK_DEADLINE_MS;
  for (;;) {
    try {
      const handle = await open(lock, "wx");
      await handle.writeFile(String(process.pid));
      await handle.close();
      break;
    } catch (error) {
      if (errorCode(error) !== "EEXIST") throw error;
      // A process killed mid-refresh must not lock everybody out for good.
      if (await isStale(lock)) {
        await rm(lock, { force: true });
        continue;
      }
      if (Date.now() > deadline) {
        throw new AgentError("provider/request-failed", `Timed out waiting for ${lock}. Delete it if no other process is running.`);
      }
      await sleep(25 + Math.random() * 75);
    }
  }

  try {
    return await work();
  } finally {
    await rm(lock, { force: true });
  }
}

export function fileCredentialStore(dir: string): CredentialStore {
  const lockFor = async (provider: string): Promise<{ file: string; lock: string }> => {
    const file = fileFor(dir, provider);
    await mkdir(dir, { recursive: true, mode: DIR_MODE });
    return { file, lock: `${file}.lock` };
  };

  return {
    read: async (provider) => readCredential(fileFor(dir, provider)),

    async modify(provider, fn) {
      const { file, lock } = await lockFor(provider);
      return withLock(lock, async () => {
        // Read under the lock: the copy from before waiting may already be spent.
        const current = await readCredential(file);
        const next = await fn(current);
        if (next === undefined) return current;
        await writeAtomically(file, next);
        return next;
      });
    },

    async delete(provider) {
      const { file, lock } = await lockFor(provider);
      await withLock(lock, () => rm(file, { force: true }));
    },
  };
}
