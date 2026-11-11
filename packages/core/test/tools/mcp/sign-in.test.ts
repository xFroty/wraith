import { afterEach, describe, expect, test } from "bun:test";
import { makeTempDir, type TempDir } from "@wraith-ai/testing";
import { isAgentError } from "../../../src/errors";
import type { ToolContext } from "../../../src/tools/define";
import { fileMcpAuthStore, memoryMcpAuthStore, type McpAuthStore } from "../../../src/tools/mcp/auth-store";
import type { McpServerConfig } from "../../../src/tools/mcp/config";
import { createMcpServers, type McpServers } from "../../../src/tools/mcp/servers";
import { actAsBrowser, startFakeOAuthServer, type FakeOAuthServer } from "./fake-oauth-server";
import type { FakeTool } from "./fake-server";

/**
 * Signing in to an MCP server at a URL, against a real OAuth server on
 * 127.0.0.1 and the real SDK: who may start a sign-in, how the answer gets
 * back, and refresh tokens that work only once.
 */

const echo: FakeTool = {
  name: "echo",
  answer: (args) => ({ content: [{ type: "text", text: `echo ${String(args["text"])}` }] }),
};

const context: ToolContext = {
  cwd: "/workspace",
  signal: new AbortController().signal,
  logger: { debug() {}, info() {}, warn() {}, error() {} } as never,
  sessionId: "s",
  runId: "r",
  showChange: () => {},
  attach: () => {},
};

const cleanups: (() => Promise<void> | void)[] = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

async function oauthServer(): Promise<FakeOAuthServer> {
  const server = await startFakeOAuthServer(() => [echo]);
  cleanups.push(() => server.close());
  return server;
}

function servers(config: Record<string, McpServerConfig>, auth: McpAuthStore | undefined): McpServers {
  const mcp = createMcpServers(config, { cwd: "/workspace", env: {}, ...(auth === undefined ? {} : { auth }) });
  cleanups.push(() => mcp.close());
  return mcp;
}

function tempDir(): TempDir {
  const dir = makeTempDir("wraith-mcp-auth-");
  cleanups.push(() => dir.cleanup());
  return dir;
}

/** Whether a promise is still waiting, without waiting on it. */
async function pending(promise: Promise<unknown>): Promise<boolean> {
  const marker = Symbol("pending");
  return (await Promise.race([promise.then(() => "settled", () => "settled"), Promise.resolve(marker)])) === marker;
}

async function signedIn(mcp: McpServers, name: string): Promise<void> {
  const signIn = await mcp.signIn(name);
  await actAsBrowser(signIn.url);
  await signIn.done;
}

describe("MCP sign-in", () => {
  test("a server that asks for a sign-in waits for one, and registers nothing by itself", async () => {
    const fake = await oauthServer();
    const mcp = servers({ docs: { url: fake.url } }, memoryMcpAuthStore());
    await mcp.settled();

    expect(mcp.status()).toEqual([{ name: "docs", state: "needs-sign-in", transport: "http", tools: 0 }]);
    expect(fake.counts.registrations).toBe(0);
    expect(fake.requests).not.toContain("POST /register");
  });

  test("a sign-in through the browser stores the tokens and connects the server", async () => {
    const fake = await oauthServer();
    const store = memoryMcpAuthStore();
    const mcp = servers({ docs: { url: fake.url } }, store);
    await mcp.settled();

    const signIn = await mcp.signIn("docs");
    expect(signIn.listening).toBe(true);
    expect(signIn.url.startsWith(`${fake.origin}/authorize?`)).toBe(true);
    const redirect = new URL(new URL(signIn.url).searchParams.get("redirect_uri") ?? "");
    expect(redirect.hostname).toBe("127.0.0.1");

    const browser = await actAsBrowser(signIn.url);
    expect(browser.status).toBe(200);
    expect(browser.page).toContain("Signed in");

    expect(await signIn.done).toEqual({ name: "docs", state: "connected", transport: "http", tools: 1 });
    expect(fake.counts).toMatchObject({ registrations: 1, authorizations: 1, exchanges: 1 });
    const stored = await store.read("docs", fake.url);
    expect(stored?.tokens?.access_token).toStartWith("access-");
    expect(stored?.client?.client_id).toStartWith("client-");

    const tool = (await mcp.toolSource().list()).find((candidate) => candidate.name === "docs__echo");
    expect(await tool?.execute({ text: "hi" }, context)).toBe("echo hi");
  });

  test("the host's own route finishes a sign-in, and a wrong address leaves it waiting", async () => {
    const fake = await oauthServer();
    const mcp = servers({ docs: { url: fake.url } }, memoryMcpAuthStore());
    await mcp.settled();

    const signIn = await mcp.signIn("docs", { redirectUrl: "https://app.example/mcp/callback" });
    expect(signIn.listening).toBe(false);
    const answer = await fetch(signIn.url, { redirect: "manual" });
    const location = new URL(answer.headers.get("location") ?? "");
    expect(location.origin + location.pathname).toBe("https://app.example/mcp/callback");

    const forged = new URL(location);
    forged.searchParams.set("state", "someone-else");
    const refused = await signIn.complete(forged.href).catch((error: unknown) => error);
    expect(isAgentError(refused) && refused.code).toBe("mcp/sign-in-failed");
    expect(String(refused)).toContain("another sign-in");
    expect(await pending(signIn.done)).toBe(true);

    // What a route in Express receives: the path, without the host.
    await signIn.complete(location.pathname + location.search);
    expect((await signIn.done).state).toBe("connected");
  });

  test("a refused sign-in ends with the server's reason, in the browser and for the host", async () => {
    const fake = await oauthServer();
    const mcp = servers({ docs: { url: fake.url } }, memoryMcpAuthStore());
    await mcp.settled();

    fake.deny = true;
    const signIn = await mcp.signIn("docs");
    const browser = await actAsBrowser(signIn.url);
    expect(browser.status).toBe(400);
    expect(browser.page).toContain("access_denied");

    const failure = await signIn.done.catch((error: unknown) => error);
    expect(isAgentError(failure) && failure.code).toBe("mcp/sign-in-failed");
    expect(String(failure)).toContain("access_denied");
    expect(mcp.status()[0]?.state).toBe("needs-sign-in");
  });

  test("cancelling ends the sign-in and lets go of its port", async () => {
    const fake = await oauthServer();
    const mcp = servers({ docs: { url: fake.url } }, memoryMcpAuthStore());
    await mcp.settled();

    const signIn = await mcp.signIn("docs");
    const redirect = new URL(signIn.url).searchParams.get("redirect_uri") ?? "";
    signIn.cancel();

    const failure = await signIn.done.catch((error: unknown) => error);
    expect(String(failure)).toContain("cancelled");
    expect(await fetch(`${redirect}?code=x&state=${signIn.state}`).catch(() => "closed")).toBe("closed");
  });

  test("a sign-in kept in a file outlives the process that made it", async () => {
    const fake = await oauthServer();
    const dir = tempDir();
    const first = servers({ docs: { url: fake.url } }, fileMcpAuthStore(dir.path));
    await first.settled();
    await signedIn(first, "docs");
    await first.close();

    const second = servers({ docs: { url: fake.url } }, fileMcpAuthStore(dir.path));
    await second.settled();
    expect(second.status()[0]?.state).toBe("connected");
    expect(fake.counts.authorizations).toBe(1);
  });

  test("an expired token is refreshed once for two processes sharing the file", async () => {
    const fake = await oauthServer();
    const dir = tempDir();
    const first = servers({ docs: { url: fake.url } }, fileMcpAuthStore(dir.path));
    await first.settled();
    await signedIn(first, "docs");
    await first.close();

    fake.expireAccessTokens();
    // Both 401s are out before either refresh comes back: only the lock keeps the second from spending the token again.
    fake.refreshDelayMs = 200;
    const a = servers({ docs: { url: fake.url } }, fileMcpAuthStore(dir.path));
    const b = servers({ docs: { url: fake.url } }, fileMcpAuthStore(dir.path));
    await Promise.all([a.settled(), b.settled()]);

    expect(a.status()[0]?.state).toBe("connected");
    expect(b.status()[0]?.state).toBe("connected");
    expect(fake.counts.refreshes).toBe(1);
  });

  test("a refresh token that stopped working asks for a sign-in again", async () => {
    const fake = await oauthServer();
    const store = memoryMcpAuthStore();
    const mcp = servers({ docs: { url: fake.url } }, store);
    await mcp.settled();
    await signedIn(mcp, "docs");

    fake.expireAccessTokens();
    fake.revokeRefreshTokens();
    const tool = (await mcp.toolSource().list()).find((candidate) => candidate.name === "docs__echo");
    const failure = await tool?.execute({ text: "hi" }, context).catch((error: unknown) => error);

    expect(isAgentError(failure) && failure.code).toBe("mcp/unavailable");
    expect(String(failure)).toContain("needs a sign-in");
    expect(mcp.status()[0]).toMatchObject({ state: "needs-sign-in", tools: 0 });
    expect(await mcp.toolSource().list()).toEqual([]);
  });

  test("a sign-in server that is down is a failure to connect, and the sign-in is kept", async () => {
    const fake = await oauthServer();
    const store = memoryMcpAuthStore();
    const first = servers({ docs: { url: fake.url } }, store);
    await first.settled();
    await signedIn(first, "docs");
    const tokens = (await store.read("docs", fake.url))?.tokens;

    fake.expireAccessTokens();
    fake.refreshDown = true;
    const second = servers({ docs: { url: fake.url } }, store);
    await second.settled();

    expect(second.status()[0]?.state).toBe("failed");
    expect((await store.read("docs", fake.url))?.tokens).toEqual(tokens);

    fake.refreshDown = false;
    await second.reconnect("docs");
    expect(second.status()[0]?.state).toBe("connected");
  });

  test("signing out forgets the tokens and the server asks again", async () => {
    const fake = await oauthServer();
    const store = memoryMcpAuthStore();
    const mcp = servers({ docs: { url: fake.url } }, store);
    await mcp.settled();
    await signedIn(mcp, "docs");

    await mcp.signOut("docs");
    expect(await store.read("docs", fake.url)).toBeUndefined();
    expect(mcp.status()[0]?.state).toBe("needs-sign-in");
  });

  test("without a store, a server that asks for a sign-in says what is missing", async () => {
    const fake = await oauthServer();
    const mcp = servers({ docs: { url: fake.url } }, undefined);
    await mcp.settled();

    expect(mcp.status()[0]).toMatchObject({ state: "failed" });
    expect(mcp.status()[0]?.error).toContain('"auth" store');
    const refused = await mcp.signIn("docs").catch((error: unknown) => error);
    expect(isAgentError(refused) && refused.code).toBe("mcp/sign-in-failed");
  });

  test("an entry that sends its own Authorization header is never signed in", async () => {
    const fake = await oauthServer();
    const mcp = servers({ docs: { url: fake.url, headers: { Authorization: "Bearer wrong" } } }, memoryMcpAuthStore());
    await mcp.settled();

    expect(mcp.status()[0]?.error).toContain("refused the Authorization header");
    const refused = await mcp.signIn("docs").catch((error: unknown) => error);
    expect(String(refused)).toContain("Authorization header");
    expect(fake.counts.registrations).toBe(0);
  });

  test("a server that runs as a command does not sign in", async () => {
    const mcp = servers({ local: { command: "some-server" } }, memoryMcpAuthStore());
    const refused = await mcp.signIn("local").catch((error: unknown) => error);
    expect(String(refused)).toContain("only a server at a URL signs in");
  });
});
