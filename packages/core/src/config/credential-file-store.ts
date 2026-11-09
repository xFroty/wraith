import { mkdir, rm } from "node:fs/promises";
import { join } from "node:path";
import { AgentError } from "../errors";
import type { CredentialStore, OAuthCredential } from "../providers/oauth";
import { readTextFile, withFileLock, writeFileAtomically } from "./locked-file";

/**
 * Sign-ins on disk, one file per provider.
 *
 * Not in `credentials.json`: a token changes while the process runs, and that
 * file is read once into `Config` and written without a lock. Either would
 * sooner or later write a spent refresh token back over a live one.
 * One file per provider, so a refresh of one never rewrites another's entry.
 */

function fileFor(dir: string, provider: string): string {
  // Provider names come from config; one with a separator must not pick its own path.
  if (!/^[A-Za-z0-9._-]+$/.test(provider)) {
    throw new AgentError("config/invalid", `Provider name "${provider}" cannot be used as a file name.`, {
      details: { provider },
    });
  }
  return join(dir, `${provider}.json`);
}

function parseCredential(text: string | undefined): OAuthCredential | undefined {
  if (text === undefined) return undefined;
  try {
    const value = JSON.parse(text) as Partial<OAuthCredential> | null;
    if (typeof value?.access === "string" && typeof value.refresh === "string" && typeof value.expires === "number") {
      return { access: value.access, refresh: value.refresh, expires: value.expires };
    }
  } catch {
    // Unreadable is the same as absent: the answer is to sign in again.
  }
  return undefined;
}

export function fileCredentialStore(dir: string): CredentialStore {
  const locked = async <T>(provider: string, work: (file: string) => Promise<T>): Promise<T> => {
    const file = fileFor(dir, provider);
    await mkdir(dir, { recursive: true, mode: 0o700 });
    return withFileLock(
      `${file}.lock`,
      () => work(file),
      () =>
        new AgentError("provider/request-failed", `Timed out waiting for ${file}.lock. Delete it if no other process is running.`),
    );
  };

  return {
    read: async (provider) => parseCredential(await readTextFile(fileFor(dir, provider))),

    modify: (provider, fn) =>
      locked(provider, async (file) => {
        // Read under the lock: the copy from before waiting may already be spent.
        const current = parseCredential(await readTextFile(file));
        const next = await fn(current);
        if (next === undefined) return current;
        await writeFileAtomically(file, `${JSON.stringify(next, null, 2)}\n`);
        return next;
      }),

    delete: (provider) => locked(provider, (file) => rm(file, { force: true })),
  };
}
