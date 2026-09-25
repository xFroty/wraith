import { AgentError } from "../../errors";
import type { LoginAttempt, OAuthCredential, OAuthMethod } from "../oauth";

/**
 * Signing in to Codex with a ChatGPT subscription (§5.17).
 *
 * The same client, endpoints and flow as pi and opencode, which are what
 * OpenAI points third-party users at; there is no way to register a client of
 * our own. `originator` is where we say who we are instead of posing as Codex.
 */

const CLIENT_ID = "app_EMoamEEZ73f0CkXaXp7hrann";
const ISSUER = "https://auth.openai.com";
const REDIRECT_PORT = 1455;
const REDIRECT_PATH = "/auth/callback";
const REDIRECT_URI = `http://localhost:${String(REDIRECT_PORT)}${REDIRECT_PATH}`;
const SCOPE = "openid profile email offline_access";
const AUTH_CLAIM = "https://api.openai.com/auth";

/** A token endpoint that leaves out `expires_in` is taken to mean an hour, as opencode does. */
const DEFAULT_EXPIRES_IN_SECONDS = 3600;

export interface CodexOAuthOptions {
  /** Shown to the user on the authorize page and sent with every request. */
  originator: string;
  fetch?: typeof globalThis.fetch;
  now?: () => number;
}

function base64Url(bytes: Uint8Array): string {
  let binary = "";
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

function randomToken(length: number): string {
  return base64Url(crypto.getRandomValues(new Uint8Array(length)));
}

async function challengeFor(verifier: string): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(verifier));
  return base64Url(new Uint8Array(digest));
}

function jwtClaims(token: string): Record<string, unknown> | undefined {
  const payload = token.split(".")[1];
  if (payload === undefined) return undefined;
  try {
    const base64 = payload.replace(/-/g, "+").replace(/_/g, "/");
    const padded = base64.padEnd(base64.length + ((4 - (base64.length % 4)) % 4), "=");
    const claims: unknown = JSON.parse(atob(padded));
    return typeof claims === "object" && claims !== null ? (claims as Record<string, unknown>) : undefined;
  } catch {
    return undefined;
  }
}

function stringField(value: unknown, key: string): string | undefined {
  if (typeof value !== "object" || value === null) return undefined;
  const field = (value as Record<string, unknown>)[key];
  return typeof field === "string" && field !== "" ? field : undefined;
}

/**
 * The ChatGPT account the backend bills, read from the access token itself.
 *
 * Derived on every request rather than stored, as pi does, so a credential is
 * the same three fields for every provider.
 */
export function codexAccountId(accessToken: string): string | undefined {
  const claims = jwtClaims(accessToken);
  if (claims === undefined) return undefined;
  const organisations = claims["organizations"];
  return (
    stringField(claims[AUTH_CLAIM], "chatgpt_account_id") ??
    stringField(claims, "chatgpt_account_id") ??
    (Array.isArray(organisations) ? stringField(organisations[0], "id") : undefined)
  );
}

/** What someone pastes: the whole redirect URL, its query string, or the bare code. */
export function parseRedirect(input: string): { code?: string; state?: string; error?: string } {
  const value = input.trim();
  const fromParams = (params: URLSearchParams) => {
    const result: { code?: string; state?: string; error?: string } = {};
    const code = params.get("code");
    const state = params.get("state");
    const error = params.get("error");
    if (code !== null && code !== "") result.code = code;
    if (state !== null && state !== "") result.state = state;
    if (error !== null && error !== "") result.error = error;
    return result;
  };

  try {
    return fromParams(new URL(value).searchParams);
  } catch {
    // Not a URL.
  }
  if (value.includes("=")) return fromParams(new URLSearchParams(value.replace(/^\?/, "")));
  return value === "" ? {} : { code: value };
}

export function codexOAuth(options: CodexOAuthOptions): OAuthMethod {
  const fetchImpl = options.fetch ?? globalThis.fetch;
  const now = options.now ?? Date.now;

  async function requestTokens(
    body: Record<string, string>,
    operation: "sign-in" | "refresh",
    previous?: OAuthCredential,
    signal?: AbortSignal,
  ): Promise<OAuthCredential> {
    let response: Response;
    try {
      response = await fetchImpl(`${ISSUER}/oauth/token`, {
        method: "POST",
        headers: { "Content-Type": "application/x-www-form-urlencoded" },
        body: new URLSearchParams(body),
        ...(signal === undefined ? {} : { signal }),
      });
    } catch (cause) {
      throw new AgentError(
        "provider/request-failed",
        `Could not reach ${ISSUER} to ${operation === "refresh" ? "refresh the ChatGPT sign-in" : "finish signing in"}.`,
        { cause },
      );
    }

    if (!response.ok) {
      // The error field only — the body of a token endpoint is not something to echo.
      const reason = stringField(await response.json().catch(() => undefined), "error");
      const details = { status: response.status, ...(reason === undefined ? {} : { reason }) };
      // A refresh the server refuses means the grant is gone: revoked, expired, or
      // spent by somebody else. Only a new sign-in brings it back.
      if (operation === "refresh" && (response.status === 400 || response.status === 401)) {
        throw new AgentError(
          "config/not-signed-in",
          `The ChatGPT sign-in has expired or was revoked (${reason ?? String(response.status)}). Sign in again.`,
          { details },
        );
      }
      throw new AgentError(
        "provider/request-failed",
        `${ISSUER} refused to ${operation === "refresh" ? "refresh the sign-in" : "finish signing in"} (${reason ?? String(response.status)}).`,
        { details },
      );
    }

    const json: unknown = await response.json();
    const access = stringField(json, "access_token");
    // Refresh tokens rotate, but a server that keeps the old one must not sign us out.
    const refresh = stringField(json, "refresh_token") ?? previous?.refresh;
    if (access === undefined || refresh === undefined) {
      throw new AgentError("provider/request-failed", `${ISSUER} answered without the tokens it was asked for.`);
    }
    if (codexAccountId(access) === undefined) {
      throw new AgentError(
        "provider/request-failed",
        "The ChatGPT token carries no account id, so Codex would not know whom to bill.",
      );
    }

    const expiresIn = (json as { expires_in?: unknown }).expires_in;
    const seconds = typeof expiresIn === "number" && expiresIn > 0 ? expiresIn : DEFAULT_EXPIRES_IN_SECONDS;
    return { access, refresh, expires: now() + seconds * 1000 };
  }

  return {
    async begin(): Promise<LoginAttempt> {
      const verifier = randomToken(48);
      const state = randomToken(24);
      const url = new URL(`${ISSUER}/oauth/authorize`);
      url.search = new URLSearchParams({
        response_type: "code",
        client_id: CLIENT_ID,
        redirect_uri: REDIRECT_URI,
        scope: SCOPE,
        code_challenge: await challengeFor(verifier),
        code_challenge_method: "S256",
        id_token_add_organizations: "true",
        codex_cli_simplified_flow: "true",
        state,
        originator: options.originator,
      }).toString();

      return {
        url: url.toString(),
        redirect: { port: REDIRECT_PORT, path: REDIRECT_PATH },
        async complete(redirected) {
          const answer = parseRedirect(redirected);
          if (answer.error !== undefined) {
            throw new AgentError("config/not-signed-in", `Signing in was not completed: ${answer.error}.`);
          }
          // A pasted bare code carries no state, and that is fine; a wrong one is not.
          if (answer.state !== undefined && answer.state !== state) {
            throw new AgentError(
              "config/not-signed-in",
              "That answer belongs to a different sign-in attempt. Start again.",
            );
          }
          if (answer.code === undefined) {
            throw new AgentError("config/not-signed-in", "There is no authorization code in that answer.");
          }
          return requestTokens(
            {
              grant_type: "authorization_code",
              client_id: CLIENT_ID,
              code: answer.code,
              code_verifier: verifier,
              redirect_uri: REDIRECT_URI,
            },
            "sign-in",
          );
        },
      };
    },

    refresh: (current, signal) =>
      requestTokens(
        { grant_type: "refresh_token", client_id: CLIENT_ID, refresh_token: current.refresh },
        "refresh",
        current,
        signal,
      ),
  };
}
