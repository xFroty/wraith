import { describe, expect, test } from "bun:test";
import { isAgentError } from "../../../src/errors";
import { codexAccountId, codexOAuth, parseRedirect } from "../../../src/providers/oauth/openai-codex";

/**
 * The Codex sign-in protocol against a stub token endpoint. What the request
 * carries is asserted field by field, because a wrong one is refused by a
 * server this suite never talks to.
 */

const NOW = 1_700_000_000_000;

function base64Url(text: string): string {
  return btoa(text).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

function jwt(payload: Record<string, unknown>): string {
  return `${base64Url('{"alg":"none"}')}.${base64Url(JSON.stringify(payload))}.signature`;
}

const ACCESS = jwt({ "https://api.openai.com/auth": { chatgpt_account_id: "acct-123" } });

interface Captured {
  url: string;
  body: URLSearchParams;
}

function tokenEndpoint(answer: () => Response): { fetch: typeof globalThis.fetch; requests: Captured[] } {
  const requests: Captured[] = [];
  const fetch = Object.assign(
    async (input: Parameters<typeof globalThis.fetch>[0], init?: RequestInit) => {
      requests.push({ url: String(input), body: new URLSearchParams(String(init?.body)) });
      return answer();
    },
    { preconnect: globalThis.fetch.preconnect },
  );
  return { fetch, requests };
}

const tokens = (fields: Record<string, unknown>) => Response.json(fields);

async function sha256Url(text: string): Promise<string> {
  const digest = new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text)));
  return base64Url(String.fromCharCode(...digest));
}

describe("signing in", () => {
  test("the authorize URL carries the Codex client, PKCE and who we are", async () => {
    const attempt = await codexOAuth({ originator: "wraith" }).begin();
    const url = new URL(attempt.url);

    expect(`${url.origin}${url.pathname}`).toBe("https://auth.openai.com/oauth/authorize");
    expect(url.searchParams.get("client_id")).toBe("app_EMoamEEZ73f0CkXaXp7hrann");
    expect(url.searchParams.get("redirect_uri")).toBe("http://localhost:1455/auth/callback");
    expect(url.searchParams.get("response_type")).toBe("code");
    expect(url.searchParams.get("code_challenge_method")).toBe("S256");
    expect(url.searchParams.get("scope")).toBe("openid profile email offline_access");
    expect(url.searchParams.get("originator")).toBe("wraith");
    expect(url.searchParams.get("state")).not.toBe("");
    expect(attempt.redirect).toEqual({ port: 1455, path: "/auth/callback" });
  });

  test("finishing exchanges the code with the verifier that matches the challenge", async () => {
    const endpoint = tokenEndpoint(() => tokens({ access_token: ACCESS, refresh_token: "r1", expires_in: 7200 }));
    const attempt = await codexOAuth({ originator: "wraith", fetch: endpoint.fetch, now: () => NOW }).begin();
    const url = new URL(attempt.url);

    const credential = await attempt.complete(
      `http://localhost:1455/auth/callback?code=the-code&state=${url.searchParams.get("state") ?? ""}`,
    );

    const request = endpoint.requests[0];
    expect(request?.url).toBe("https://auth.openai.com/oauth/token");
    expect(request?.body.get("grant_type")).toBe("authorization_code");
    expect(request?.body.get("code")).toBe("the-code");
    expect(request?.body.get("redirect_uri")).toBe("http://localhost:1455/auth/callback");
    expect(await sha256Url(request?.body.get("code_verifier") ?? "")).toBe(url.searchParams.get("code_challenge") ?? "");
    expect(credential).toEqual({ access: ACCESS, refresh: "r1", expires: NOW + 7_200_000 });
  });

  test("an answer from a different attempt is refused before anything is sent", async () => {
    const endpoint = tokenEndpoint(() => tokens({}));
    const attempt = await codexOAuth({ originator: "wraith", fetch: endpoint.fetch }).begin();

    const error = await attempt.complete("http://localhost:1455/auth/callback?code=x&state=forged").catch((e: unknown) => e);

    expect(isAgentError(error) && error.code).toBe("config/not-signed-in");
    expect(endpoint.requests).toHaveLength(0);
  });

  test("a bare pasted code is enough", async () => {
    const endpoint = tokenEndpoint(() => tokens({ access_token: ACCESS, refresh_token: "r1" }));
    const attempt = await codexOAuth({ originator: "wraith", fetch: endpoint.fetch }).begin();

    await attempt.complete("  just-the-code \n");

    expect(endpoint.requests[0]?.body.get("code")).toBe("just-the-code");
  });

  test("a declined sign-in says so", async () => {
    const attempt = await codexOAuth({ originator: "wraith" }).begin();
    await expect(attempt.complete("http://localhost:1455/auth/callback?error=access_denied")).rejects.toThrow(
      "access_denied",
    );
  });

  test("a token without an account id is refused, since Codex would not know whom to bill", async () => {
    const endpoint = tokenEndpoint(() => tokens({ access_token: jwt({ sub: "x" }), refresh_token: "r1" }));
    const attempt = await codexOAuth({ originator: "wraith", fetch: endpoint.fetch }).begin();

    const error = await attempt.complete("code").catch((e: unknown) => e);

    expect(isAgentError(error) && error.code).toBe("provider/request-failed");
  });

  test("a missing expires_in counts as an hour", async () => {
    const endpoint = tokenEndpoint(() => tokens({ access_token: ACCESS, refresh_token: "r1" }));
    const attempt = await codexOAuth({ originator: "wraith", fetch: endpoint.fetch, now: () => NOW }).begin();

    expect((await attempt.complete("code")).expires).toBe(NOW + 3_600_000);
  });
});

describe("refreshing", () => {
  const previous = { access: ACCESS, refresh: "r1", expires: NOW };

  test("sends the refresh token and keeps the new one", async () => {
    const endpoint = tokenEndpoint(() => tokens({ access_token: ACCESS, refresh_token: "r2", expires_in: 60 }));
    const method = codexOAuth({ originator: "wraith", fetch: endpoint.fetch, now: () => NOW });

    const next = await method.refresh(previous, new AbortController().signal);

    expect(endpoint.requests[0]?.body.get("grant_type")).toBe("refresh_token");
    expect(endpoint.requests[0]?.body.get("refresh_token")).toBe("r1");
    expect(next).toEqual({ access: ACCESS, refresh: "r2", expires: NOW + 60_000 });
  });

  test("a server that does not rotate leaves the old refresh token in place", async () => {
    const endpoint = tokenEndpoint(() => tokens({ access_token: ACCESS }));
    const next = await codexOAuth({ originator: "wraith", fetch: endpoint.fetch }).refresh(
      previous,
      new AbortController().signal,
    );
    expect(next.refresh).toBe("r1");
  });

  test("a refused refresh means signing in again, and says why without echoing the body", async () => {
    const endpoint = tokenEndpoint(() =>
      Response.json({ error: "refresh_token_reused", error_description: "secret-ish detail" }, { status: 401 }),
    );
    const error = await codexOAuth({ originator: "wraith", fetch: endpoint.fetch })
      .refresh(previous, new AbortController().signal)
      .catch((e: unknown) => e);

    expect(isAgentError(error) && error.code).toBe("config/not-signed-in");
    expect(error instanceof Error && error.message).toContain("refresh_token_reused");
    expect(error instanceof Error && error.message).not.toContain("secret-ish detail");
  });

  test("a server failure is a request failure, not a lost sign-in", async () => {
    const endpoint = tokenEndpoint(() => new Response("oops", { status: 503 }));
    const error = await codexOAuth({ originator: "wraith", fetch: endpoint.fetch })
      .refresh(previous, new AbortController().signal)
      .catch((e: unknown) => e);

    expect(isAgentError(error) && error.code).toBe("provider/request-failed");
  });
});

describe("the account id", () => {
  test("comes from the auth claim, then the top level, then the first organisation", () => {
    expect(codexAccountId(ACCESS)).toBe("acct-123");
    expect(codexAccountId(jwt({ chatgpt_account_id: "top" }))).toBe("top");
    expect(codexAccountId(jwt({ organizations: [{ id: "org-1" }] }))).toBe("org-1");
  });

  test("is absent from anything that is not a JWT", () => {
    expect(codexAccountId("not-a-token")).toBeUndefined();
    expect(codexAccountId("a.!!!.c")).toBeUndefined();
  });
});

describe("parseRedirect", () => {
  test("reads a whole URL, a query string, or a bare code", () => {
    expect(parseRedirect("http://localhost:1455/auth/callback?code=c&state=s")).toEqual({ code: "c", state: "s" });
    expect(parseRedirect("?code=c&state=s")).toEqual({ code: "c", state: "s" });
    expect(parseRedirect("c")).toEqual({ code: "c" });
    expect(parseRedirect("  ")).toEqual({});
  });
});
