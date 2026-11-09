import { createHash } from "node:crypto";
import { mkdir, rm } from "node:fs/promises";
import { join } from "node:path";
import type { StoredOAuthClientInformation, StoredOAuthTokens } from "@modelcontextprotocol/client";
import { readTextFile, withFileLock, writeFileAtomically } from "../../config/locked-file";
import { AgentError } from "../../errors";

/**
 * Where MCP sign-ins live, supplied by the host and keyed by the server's name
 * and URL: two names for one URL are two accounts, and a URL that changed is
 * another server.
 */

export interface McpAuthEntry {
  /** The client the server registered for us; absent when the config names one. */
  client?: StoredOAuthClientInformation;
  tokens?: StoredOAuthTokens;
}

/**
 * `modify` is the only write path and runs one at a time per server, across
 * processes too where the store can manage it: a refresh token works once, and
 * two refreshes of the same one can cost the sign-in.
 */
export interface McpAuthStore {
  read(server: string, url: string): Promise<McpAuthEntry | undefined>;
  /** `fn` sees what is stored once the lock is held; returning undefined writes nothing. */
  modify(
    server: string,
    url: string,
    fn: (current: McpAuthEntry | undefined) => Promise<McpAuthEntry | undefined>,
  ): Promise<McpAuthEntry | undefined>;
  delete(server: string, url: string): Promise<void>;
}

/** For tests and for a host with one process and nowhere to keep files. */
export function memoryMcpAuthStore(): McpAuthStore {
  const entries = new Map<string, McpAuthEntry>();
  const queues = new Map<string, Promise<unknown>>();
  const keyOf = (server: string, url: string): string => `${server}\n${url}`;

  function queued<T>(key: string, task: () => Promise<T>): Promise<T> {
    const run = (queues.get(key) ?? Promise.resolve()).then(task);
    queues.set(
      key,
      run.catch(() => undefined),
    );
    return run;
  }

  return {
    read: async (server, url) => entries.get(keyOf(server, url)),
    modify: (server, url, fn) =>
      queued(keyOf(server, url), async () => {
        const current = entries.get(keyOf(server, url));
        const next = await fn(current);
        if (next === undefined) return current;
        entries.set(keyOf(server, url), next);
        return next;
      }),
    delete: (server, url) =>
      queued(keyOf(server, url), async () => {
        entries.delete(keyOf(server, url));
      }),
  };
}

interface StoredFile extends McpAuthEntry {
  url: string;
}

function parseEntry(text: string | undefined, url: string): McpAuthEntry | undefined {
  if (text === undefined) return undefined;
  try {
    const value = JSON.parse(text) as Partial<StoredFile> | null;
    // Another URL under the same name and hash is not this server's sign-in.
    if (value === null || typeof value !== "object" || value.url !== url) return undefined;
    return {
      ...(value.client === undefined ? {} : { client: value.client }),
      ...(value.tokens === undefined ? {} : { tokens: value.tokens }),
    };
  } catch {
    // Unreadable is the same as absent: the answer is to sign in again.
    return undefined;
  }
}

/** One file per server, `<name>-<hash of the URL>.json`, written under a lock file. */
export function fileMcpAuthStore(dir: string): McpAuthStore {
  const fileFor = (server: string, url: string): string => {
    // Names come from config; one with a separator must not pick its own path.
    if (!/^[A-Za-z0-9_-]+$/.test(server)) {
      throw new AgentError("config/invalid", `"${server}" cannot be used as a file name.`, { details: { server } });
    }
    const hash = createHash("sha256").update(url).digest("hex").slice(0, 12);
    return join(dir, `${server}-${hash}.json`);
  };
  const locked = async <T>(server: string, url: string, work: (file: string) => Promise<T>): Promise<T> => {
    const file = fileFor(server, url);
    await mkdir(dir, { recursive: true, mode: 0o700 });
    return withFileLock(
      `${file}.lock`,
      () => work(file),
      () =>
        new AgentError("mcp/sign-in-failed", `Timed out waiting for ${file}.lock. Delete it if no other process is running.`, {
          details: { server },
        }),
    );
  };

  return {
    read: async (server, url) => parseEntry(await readTextFile(fileFor(server, url)), url),

    modify: (server, url, fn) =>
      locked(server, url, async (file) => {
        // Read under the lock: the copy from before waiting may already be spent.
        const current = parseEntry(await readTextFile(file), url);
        const next = await fn(current);
        if (next === undefined) return current;
        const stored: StoredFile = { url, ...next };
        await writeFileAtomically(file, `${JSON.stringify(stored, null, 2)}\n`);
        return next;
      }),

    delete: (server, url) => locked(server, url, (file) => rm(file, { force: true })),
  };
}
