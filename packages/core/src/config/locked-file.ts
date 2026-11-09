import { chmod, open, readFile, rename, rm, stat, writeFile } from "node:fs/promises";

/**
 * A small JSON file that several processes take turns writing: sign-ins whose
 * refresh tokens work once. One writer at a time behind a lock file, and a
 * reader never finds half a file.
 */

const FILE_MODE = 0o600;

/** Twice a refresh's own timeout: a holder still refreshing is never evicted. */
const STALE_LOCK_MS = 30_000;
const LOCK_DEADLINE_MS = 45_000;

const RENAME_ATTEMPTS = 10;
/** What an antivirus or indexer briefly holding the file looks like on Windows. */
const TRANSIENT_RENAME = new Set(["EPERM", "EBUSY", "EACCES"]);

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
const errorCode = (error: unknown) => (error as NodeJS.ErrnoException | undefined)?.code;

/** The file's text, or undefined when there is none or it cannot be read. */
export async function readTextFile(file: string): Promise<string | undefined> {
  try {
    return (await readFile(file, "utf8")).replace(/^﻿/, "");
  } catch {
    return undefined;
  }
}

export async function writeFileAtomically(file: string, text: string): Promise<void> {
  const temp = `${file}.${String(process.pid)}.${String(Date.now())}.tmp`;
  await writeFile(temp, text, { encoding: "utf8", mode: FILE_MODE });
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

/** Runs `work` holding `lock`; `timedOut` is what to throw when it never comes free. */
export async function withFileLock<T>(lock: string, work: () => Promise<T>, timedOut: () => Error): Promise<T> {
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
      if (Date.now() > deadline) throw timedOut();
      await sleep(25 + Math.random() * 75);
    }
  }

  try {
    return await work();
  } finally {
    await rm(lock, { force: true });
  }
}
