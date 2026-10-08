import { describe, expect, test } from "bun:test";
import { isAgentError } from "../../src/errors";
import {
  credentialSource,
  memoryCredentialStore,
  type OAuthCredential,
  type OAuthMethod,
  REFRESH_MARGIN_MS,
} from "../../src/providers/oauth";

/**
 * The refresh rules, against the in-memory store. The file store's lock is
 * covered in apps/cli; what matters here is that the core looks again under
 * the lock and never refreshes a token somebody else already refreshed.
 */

const NOW = 1_000_000_000_000;
const HOUR = 3_600_000;

function credential(label: string, expires: number): OAuthCredential {
  return { access: `access-${label}`, refresh: `refresh-${label}`, expires };
}

function countingMethod(delayMs = 0): OAuthMethod & { calls: OAuthCredential[] } {
  const calls: OAuthCredential[] = [];
  return {
    calls,
    begin: async () => {
      throw new Error("not used");
    },
    async refresh(current) {
      calls.push(current);
      if (delayMs > 0) await new Promise((resolve) => setTimeout(resolve, delayMs));
      return credential(`${current.refresh}+1`, NOW + HOUR);
    },
  };
}

describe("credentialSource", () => {
  test("a token that is still good is handed out without touching the method", async () => {
    const method = countingMethod();
    const store = memoryCredentialStore({ codex: credential("a", NOW + HOUR) });
    const source = credentialSource(store, "codex", method, { now: () => NOW });

    expect((await source()).access).toBe("access-a");
    expect(method.calls).toHaveLength(0);
  });

  test("a token inside the margin is refreshed, and the result is stored", async () => {
    const method = countingMethod();
    const store = memoryCredentialStore({ codex: credential("a", NOW + REFRESH_MARGIN_MS - 1) });
    const source = credentialSource(store, "codex", method, { now: () => NOW });

    const fresh = await source();

    expect(method.calls.map((call) => call.refresh)).toEqual(["refresh-a"]);
    expect(fresh.refresh).toBe("refresh-refresh-a+1");
    expect(await store.read("codex")).toEqual(fresh);
  });

  /**
   * The case the lock exists for: the loop, the classifier and the titler ask
   * at once. A refresh token is single-use, so a second refresh on the same one
   * would be refused — and might cost the sign-in.
   */
  test("callers asking at once share one refresh", async () => {
    const method = countingMethod(20);
    const store = memoryCredentialStore({ codex: credential("a", NOW - 1) });
    const source = credentialSource(store, "codex", method, { now: () => NOW });

    const results = await Promise.all([source(), source(), source()]);

    expect(method.calls).toHaveLength(1);
    expect(new Set(results.map((result) => result.access)).size).toBe(1);
  });

  test("a refresh done elsewhere while waiting is taken as it is", async () => {
    const method = countingMethod();
    const stale = credential("a", NOW - 1);
    const store = memoryCredentialStore({ codex: stale });
    // What another process leaves behind: the read saw a stale token, the lock a fresh one.
    const racing = {
      ...store,
      read: async () => stale,
    };
    await store.modify("codex", async () => credential("elsewhere", NOW + HOUR));

    const result = await credentialSource(racing, "codex", method, { now: () => NOW })();

    expect(method.calls).toHaveLength(0);
    expect(result.access).toBe("access-elsewhere");
  });

  test("the refresh gets what was read under the lock, not the copy from before", async () => {
    const method = countingMethod();
    const before = credential("before", NOW - 1);
    const store = memoryCredentialStore({ codex: credential("under-lock", NOW - 1) });

    await credentialSource({ ...store, read: async () => before }, "codex", method, { now: () => NOW })();

    expect(method.calls.map((call) => call.refresh)).toEqual(["refresh-under-lock"]);
  });

  /** How somebody signs in is the host's to say; the provider rides in `details` for it. */
  test("no sign-in on file is its own error, and names no command", async () => {
    const source = credentialSource(memoryCredentialStore(), "codex", countingMethod());

    const error = await source().catch((caught: unknown) => caught);

    expect(isAgentError(error) && error.code).toBe("config/not-signed-in");
    expect(isAgentError(error) && error.message).toBe('Provider "codex" is not signed in.');
    expect(isAgentError(error) && error.details).toEqual({ provider: "codex" });
  });

  test("a failed refresh leaves the stored sign-in alone", async () => {
    const stale = credential("a", NOW - 1);
    const store = memoryCredentialStore({ codex: stale });
    const failing: OAuthMethod = {
      begin: async () => {
        throw new Error("not used");
      },
      refresh: async () => {
        throw new Error("network down");
      },
    };

    await expect(credentialSource(store, "codex", failing, { now: () => NOW })()).rejects.toThrow("network down");
    expect(await store.read("codex")).toEqual(stale);
  });

  test("the refresh is given a signal that ends it", async () => {
    let signal: AbortSignal | undefined;
    const method: OAuthMethod = {
      begin: async () => {
        throw new Error("not used");
      },
      async refresh(current, given) {
        signal = given;
        return { ...current, expires: NOW + HOUR };
      },
    };

    await credentialSource(memoryCredentialStore({ codex: credential("a", NOW - 1) }), "codex", method, {
      now: () => NOW,
    })();

    expect(signal).toBeInstanceOf(AbortSignal);
  });
});

describe("memoryCredentialStore", () => {
  test("modify runs one at a time for a provider", async () => {
    const store = memoryCredentialStore();
    const order: string[] = [];
    const slow = (label: string) =>
      store.modify("codex", async () => {
        order.push(`start ${label}`);
        await new Promise((resolve) => setTimeout(resolve, 10));
        order.push(`end ${label}`);
        return credential(label, NOW);
      });

    await Promise.all([slow("one"), slow("two")]);

    expect(order).toEqual(["start one", "end one", "start two", "end two"]);
  });

  test("a failed modify does not jam the ones after it", async () => {
    const store = memoryCredentialStore();
    await store
      .modify("codex", async () => {
        throw new Error("boom");
      })
      .catch(() => undefined);

    expect(await store.modify("codex", async () => credential("after", NOW))).toEqual(credential("after", NOW));
  });

  test("delete forgets the sign-in", async () => {
    const store = memoryCredentialStore({ codex: credential("a", NOW) });
    await store.delete("codex");
    expect(await store.read("codex")).toBeUndefined();
  });
});
