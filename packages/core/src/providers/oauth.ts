import { WRAITH, type AppIdentity } from "../app";
import { AgentError } from "../errors";

/**
 * Signing in with a subscription instead of a key (§5.17).
 *
 * The core knows the protocol — when a token is stale and how to refresh it —
 * and the host knows the disk. The store is the whole of that boundary, the
 * same split as `CapabilityCache`: nothing here opens a file.
 */

export interface OAuthCredential {
  access: string;
  refresh: string;
  /** Epoch milliseconds. */
  expires: number;
}

/**
 * Where sign-ins live, supplied by the host and keyed by provider name.
 *
 * `modify` is the only write path, and it runs one at a time per provider —
 * across processes too, where the store can manage it (a file lock). Refresh
 * tokens are single-use, so two refreshes racing on the same token lose the
 * sign-in; the lock plus a second look under it is what prevents that.
 */
export interface CredentialStore {
  read(provider: string): Promise<OAuthCredential | undefined>;
  /**
   * `fn` sees what is stored at the moment the lock is held. Returning
   * undefined leaves the entry as it is; the result is what is stored after.
   */
  modify(
    provider: string,
    fn: (current: OAuthCredential | undefined) => Promise<OAuthCredential | undefined>,
  ): Promise<OAuthCredential | undefined>;
  delete(provider: string): Promise<void>;
}

/** One sign-in in progress: a page to open and a way to finish from where it lands. */
export interface LoginAttempt {
  url: string;
  /** Where the browser comes back to; the host listens there when it can. */
  redirect: { port: number; path: string };
  /** Takes the full redirect URL, or the bare code when that is all somebody has. */
  complete(redirected: string): Promise<OAuthCredential>;
}

/** How one kind of provider signs in. Protocol only — no terminal, no browser, no disk. */
export interface OAuthMethod {
  begin(): Promise<LoginAttempt>;
  refresh(current: OAuthCredential, signal: AbortSignal): Promise<OAuthCredential>;
}

/** Lazy, like provider factories, and told whose name to sign in under. */
export type OAuthMethodLoader = (app: AppIdentity) => Promise<OAuthMethod>;

/** Refresh ahead of expiry, so a token never dies between the check and the request. */
export const REFRESH_MARGIN_MS = 5 * 60_000;

/**
 * Well under the file store's stale-lock threshold: a refresh that outlived it
 * would see its lock taken over while still holding a token, and the race the
 * lock exists to prevent would be back.
 */
export const REFRESH_TIMEOUT_MS = 15_000;

export interface CredentialSourceOptions {
  app?: AppIdentity;
  now?: () => number;
}

export function notSignedIn(provider: string, app: AppIdentity = WRAITH): AgentError {
  return new AgentError(
    "config/not-signed-in",
    `Provider "${provider}" is not signed in. Run "${app.name} login ${provider}".`,
    { details: { provider } },
  );
}

/**
 * A valid credential on every call, refreshed under the store's lock when due.
 *
 * Holds no state of its own: several callers in one process queue on the same
 * lock as callers in other processes, and whoever comes second finds a fresh
 * token under it and refreshes nothing.
 */
export function credentialSource(
  store: CredentialStore,
  provider: string,
  method: OAuthMethod,
  options: CredentialSourceOptions = {},
): () => Promise<OAuthCredential> {
  const now = options.now ?? Date.now;
  const app = options.app ?? WRAITH;
  const expiresSoon = (credential: OAuthCredential): boolean =>
    now() + REFRESH_MARGIN_MS >= credential.expires;

  return async () => {
    const stored = await store.read(provider);
    if (stored !== undefined && !expiresSoon(stored)) return stored;

    const next = await store.modify(provider, async (current) => {
      if (current === undefined) return undefined;
      // Someone else refreshed while we waited for the lock.
      if (!expiresSoon(current)) return undefined;
      // What was read under the lock, not the copy from before it: a sign-in
      // in between would otherwise be refreshed with a token already spent.
      return method.refresh(current, AbortSignal.timeout(REFRESH_TIMEOUT_MS));
    });

    if (next === undefined) throw notSignedIn(provider, app);
    return next;
  };
}

/**
 * For tests and for a library host with one user and nowhere to keep files.
 * Serialises per provider in-process, which is all "one at a time" can mean here.
 */
export function memoryCredentialStore(
  initial: Record<string, OAuthCredential> = {},
): CredentialStore {
  const entries = new Map(Object.entries(initial));
  const queues = new Map<string, Promise<unknown>>();

  function queued<T>(provider: string, task: () => Promise<T>): Promise<T> {
    const run = (queues.get(provider) ?? Promise.resolve()).then(task);
    queues.set(
      provider,
      run.catch(() => undefined),
    );
    return run;
  }

  return {
    read: async (provider) => entries.get(provider),

    modify: (provider, fn) =>
      queued(provider, async () => {
        const current = entries.get(provider);
        const next = await fn(current);
        if (next === undefined) return current;
        entries.set(provider, next);
        return next;
      }),

    delete: (provider) =>
      queued(provider, async () => {
        entries.delete(provider);
      }),
  };
}
