import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileCredentialStore } from "../../src/config/credential-file-store";
import { isAgentError } from "../../src/errors";
import type { OAuthCredential } from "../../src/providers/oauth";

/**
 * The lock is the point of this file: a refresh token is single-use,
 * so two processes refreshing at once lose the sign-in. Two stores on one
 * directory stand in for two processes — `open(..., "wx")` excludes by file,
 * not by process, so the race is the same one.
 */

let dir: string;

const credential = (label: string, expires = Date.now() + 3_600_000): OAuthCredential => ({
  access: `access-${label}`,
  refresh: `refresh-${label}`,
  expires,
});
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "wraith-oauth-"));
});

afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

describe("fileCredentialStore", () => {
  test("nothing on file reads as not signed in", async () => {
    expect(await fileCredentialStore(join(dir, "oauth")).read("codex")).toBeUndefined();
  });

  test("a sign-in lands in its own file, and nothing else is left behind", async () => {
    const store = fileCredentialStore(dir);
    await store.modify("codex", async () => credential("a"));

    expect(JSON.parse(readFileSync(join(dir, "codex.json"), "utf8"))).toEqual(credential("a", expect.any(Number) as never));
    expect(await store.read("codex")).toMatchObject({ access: "access-a" });
    expect(existsSync(join(dir, "codex.json.lock"))).toBe(false);
  });

  test.skipIf(process.platform === "win32")("the file is readable by its owner only", async () => {
    await fileCredentialStore(dir).modify("codex", async () => credential("a"));
    expect(statSync(join(dir, "codex.json")).mode & 0o777).toBe(0o600);
  });

  /**
   * The race, as it happens: both see a stale token, both want to
   * refresh. Under the lock the second finds the first one's token and keeps it.
   */
  test("two processes refreshing at once make one refresh between them", async () => {
    const first = fileCredentialStore(dir);
    const second = fileCredentialStore(dir);
    await first.modify("codex", async () => credential("stale", Date.now() - 1));

    let refreshes = 0;
    const refresh = async (current: OAuthCredential | undefined) => {
      if (current !== undefined && current.expires > Date.now()) return undefined;
      refreshes += 1;
      await sleep(50);
      return credential(`fresh-${String(refreshes)}`);
    };

    const [a, b] = await Promise.all([first.modify("codex", refresh), second.modify("codex", refresh)]);

    expect(refreshes).toBe(1);
    expect(a?.access).toBe("access-fresh-1");
    expect(b?.access).toBe("access-fresh-1");
  });

  test("a lock held by a live process is waited for", async () => {
    mkdirSync(dir, { recursive: true });
    const lock = join(dir, "codex.json.lock");
    writeFileSync(lock, "12345");
    setTimeout(() => rmSync(lock, { force: true }), 150);

    const started = Date.now();
    await fileCredentialStore(dir).modify("codex", async () => credential("a"));

    expect(Date.now() - started).toBeGreaterThanOrEqual(100);
  });

  test("a lock left by a process that died is taken over", async () => {
    mkdirSync(dir, { recursive: true });
    const lock = join(dir, "codex.json.lock");
    writeFileSync(lock, "12345");
    const longAgo = new Date(Date.now() - 60_000);
    utimesSync(lock, longAgo, longAgo);

    await fileCredentialStore(dir).modify("codex", async () => credential("a"));

    expect(await fileCredentialStore(dir).read("codex")).toMatchObject({ access: "access-a" });
  });

  test("a failed change releases the lock and leaves the file as it was", async () => {
    const store = fileCredentialStore(dir);
    await store.modify("codex", async () => credential("a"));

    await expect(
      store.modify("codex", async () => {
        throw new Error("refresh failed");
      }),
    ).rejects.toThrow("refresh failed");

    expect(await store.read("codex")).toMatchObject({ access: "access-a" });
    expect(existsSync(join(dir, "codex.json.lock"))).toBe(false);
  });

  test("providers do not share a file", async () => {
    const store = fileCredentialStore(dir);
    await store.modify("codex", async () => credential("a"));
    await store.modify("codex-work", async () => credential("b"));

    expect(await store.read("codex")).toMatchObject({ access: "access-a" });
    expect(await store.read("codex-work")).toMatchObject({ access: "access-b" });
  });

  test("an unreadable file is the same as none", async () => {
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, "codex.json"), "{ not json");
    expect(await fileCredentialStore(dir).read("codex")).toBeUndefined();
  });

  test("delete forgets the sign-in", async () => {
    const store = fileCredentialStore(dir);
    await store.modify("codex", async () => credential("a"));
    await store.delete("codex");

    expect(existsSync(join(dir, "codex.json"))).toBe(false);
    expect(await store.read("codex")).toBeUndefined();
  });

  test("a provider name cannot choose its own path", async () => {
    const error = await fileCredentialStore(dir)
      .read("../escape")
      .catch((e: unknown) => e);
    expect(isAgentError(error) && error.code).toBe("config/invalid");
  });
});
