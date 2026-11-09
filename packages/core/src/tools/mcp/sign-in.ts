import { randomBytes } from "node:crypto";
import {
  auth,
  checkResourceAllowed,
  discoverOAuthServerInfo,
  extractWWWAuthenticateParams,
  OAuthError,
  OAuthErrorCode,
  refreshAuthorization,
  resourceUrlFromServerUrl,
  type AuthProvider,
  type OAuthClientMetadata,
  type OAuthClientProvider,
  type OAuthDiscoveryState,
  type OAuthServerInfo,
  type OAuthTokens,
  type StoredOAuthClientInformation,
} from "@modelcontextprotocol/client";
import { AgentError } from "../../errors";
import { openSignIn, type SignIn } from "../../sign-in/attempt";
import type { McpAuthStore } from "./auth-store";
import type { McpOAuthSettings } from "./config";

/**
 * Signing in to an MCP server, and keeping the sign-in alive.
 *
 * The SDK speaks OAuth: discovery, registration, PKCE, the exchange and the
 * refresh. This file decides when it may: a connection only ever refreshes, and
 * a browser sign-in starts only when the host asks for one.
 */

const CALLBACK_PATH = "/callback";

export interface McpOAuthServer {
  name: string;
  url: string;
  oauth: McpOAuthSettings;
}

export function needsSignIn(name: string, cause?: unknown): AgentError {
  return new AgentError("mcp/needs-sign-in", `The MCP server "${name}" needs a sign-in.`, {
    cause,
    details: { server: name },
  });
}

/** Refusals of the stored sign-in itself, as opposed to a server that could not be reached. */
const REFUSED: readonly string[] = [OAuthErrorCode.InvalidGrant, OAuthErrorCode.InvalidClient, OAuthErrorCode.UnauthorizedClient];

function signInFailed(name: string, message: string, cause?: unknown): AgentError {
  return new AgentError("mcp/sign-in-failed", message, { cause, details: { server: name } });
}

function configuredClient(oauth: McpOAuthSettings): StoredOAuthClientInformation | undefined {
  if (oauth.clientId === undefined) return undefined;
  return { client_id: oauth.clientId, ...(oauth.clientSecret === undefined ? {} : { client_secret: oauth.clientSecret }) };
}

function registeredRedirects(client: StoredOAuthClientInformation | undefined): string[] {
  const uris = (client as { redirect_uris?: unknown } | undefined)?.redirect_uris;
  return Array.isArray(uris) ? uris.filter((uri): uri is string => typeof uri === "string") : [];
}

function clientMetadata(appName: string, redirectUrl: string): OAuthClientMetadata {
  return {
    client_name: appName,
    redirect_uris: [redirectUrl],
    grant_types: ["authorization_code", "refresh_token"],
    response_types: ["code"],
    token_endpoint_auth_method: "none",
  };
}

/**
 * The connection's side: the stored token on every request and, after a 401, a
 * refresh under the store's lock. Never registers a client and never opens a
 * page; with nothing to refresh, or a refresh refused, it fails with
 * `mcp/needs-sign-in`. The refresh is the SDK's step, not its `auth()`, which
 * would print to the console and take an unreachable server for a lost sign-in.
 */
export function connectionAuth(server: McpOAuthServer, store: McpAuthStore): AuthProvider {
  let sent: string | undefined;
  let discovery: OAuthServerInfo | undefined;

  return {
    token: async () => {
      sent = (await store.read(server.name, server.url))?.tokens?.access_token;
      return sent;
    },
    onUnauthorized: async (context) => {
      const { resourceMetadataUrl } = extractWWWAuthenticateParams(context.response);
      await store.modify(server.name, server.url, async (current) => {
        // Refreshed by somebody else while this request was out: the retry takes the new token.
        if (current?.tokens !== undefined && current.tokens.access_token !== sent) return undefined;
        const refreshToken = current?.tokens?.refresh_token;
        const client = configuredClient(server.oauth) ?? current?.client;
        if (refreshToken === undefined || client === undefined) throw needsSignIn(server.name);

        discovery ??= await discoverOAuthServerInfo(server.url, {
          ...(resourceMetadataUrl === undefined ? {} : { resourceMetadataUrl }),
          fetchFn: context.fetchFn,
        });
        const resource = discovery.resourceMetadata?.resource;
        if (
          resource !== undefined &&
          !checkResourceAllowed({ requestedResource: resourceUrlFromServerUrl(server.url), configuredResource: resource })
        ) {
          throw new AgentError("mcp/unavailable", `"${server.name}" names another server as its resource: ${resource}.`);
        }

        let tokens: OAuthTokens;
        try {
          tokens = await refreshAuthorization(discovery.authorizationServerUrl, {
            ...(discovery.authorizationServerMetadata === undefined ? {} : { metadata: discovery.authorizationServerMetadata }),
            clientInformation: client,
            refreshToken,
            ...(resource === undefined ? {} : { resource }),
            fetchFn: context.fetchFn,
          });
        } catch (error) {
          if (error instanceof OAuthError && REFUSED.includes(error.code)) throw needsSignIn(server.name, error);
          // Asked again next time: the metadata may be what changed.
          discovery = undefined;
          throw error;
        }
        const issuer = discovery.authorizationServerMetadata?.issuer ?? discovery.authorizationServerUrl;
        // A server that rotates nothing leaves the old refresh token working.
        return { ...current, tokens: { ...tokens, refresh_token: tokens.refresh_token ?? refreshToken, issuer } };
      });
    },
  };
}

export interface McpSignInStart<T> {
  server: McpOAuthServer;
  store: McpAuthStore;
  appName: string;
  /** The host's own address for the browser to come back to; without it, a port on 127.0.0.1. */
  redirectUrl?: string;
  timeoutMs: number;
  /** Runs once the tokens are stored: connects the server again and says how that went. */
  signedIn(): Promise<T>;
}

/** A browser sign-in; the tokens are written only once the exchange succeeded. */
export async function startMcpSignIn<T>(start: McpSignInStart<T>): Promise<SignIn<T>> {
  const { server, store } = start;
  const fixedClient = configuredClient(server.oauth);
  const stored = await store.read(server.name, server.url);
  const state = randomBytes(32).toString("base64url");

  // A registered client is bound to its redirect URI: keep the port it was registered with.
  const registeredPort = registeredRedirects(stored?.client)
    .map((uri) => (URL.canParse(uri) ? new URL(uri) : undefined))
    .find((uri) => uri?.hostname === "127.0.0.1")?.port;
  const port = server.oauth.callbackPort ?? (registeredPort === undefined ? 0 : Number(registeredPort));

  const session: {
    client?: StoredOAuthClientInformation;
    codeVerifier?: string;
    discovery?: OAuthDiscoveryState;
    authorizationUrl?: URL;
  } = {};
  let provider: OAuthClientProvider | undefined;

  const providerFor = (redirectUrl: string): OAuthClientProvider => {
    const storedClient = registeredRedirects(stored?.client).includes(redirectUrl) ? stored?.client : undefined;
    return {
      redirectUrl,
      clientMetadata: clientMetadata(start.appName, redirectUrl),
      state: () => state,
      clientInformation: () => session.client ?? fixedClient ?? storedClient,
      saveClientInformation: (client) => {
        session.client = client;
      },
      // A sign-in never refreshes: it is how somebody switches accounts, too.
      tokens: () => undefined,
      saveTokens: async (tokens) => {
        const client = fixedClient === undefined ? (session.client ?? storedClient) : undefined;
        await store.modify(server.name, server.url, async () => ({ ...(client === undefined ? {} : { client }), tokens }));
      },
      saveCodeVerifier: (verifier) => {
        session.codeVerifier = verifier;
      },
      codeVerifier: () => {
        if (session.codeVerifier === undefined) throw signInFailed(server.name, "This sign-in has no PKCE verifier.");
        return session.codeVerifier;
      },
      discoveryState: () => session.discovery,
      saveDiscoveryState: (discovered) => {
        session.discovery = discovered;
      },
      redirectToAuthorization: (url) => {
        session.authorizationUrl = url;
      },
    };
  };

  return openSignIn<T>({
    redirect:
      start.redirectUrl === undefined
        ? { port, anyPortIfTaken: server.oauth.callbackPort === undefined, path: CALLBACK_PATH }
        : { url: start.redirectUrl },
    appName: start.appName,
    timeoutMs: start.timeoutMs,
    failure: (message, cause) => signInFailed(server.name, message, cause),
    prepare: async (redirectUrl) => {
      provider = providerFor(redirectUrl);
      try {
        await auth(provider, { serverUrl: server.url, forceReauthorization: true });
      } catch (error) {
        const reason = error instanceof Error ? error.message : String(error);
        throw signInFailed(server.name, `Could not start the sign-in to "${server.name}": ${reason}`, error);
      }
      if (session.authorizationUrl === undefined) {
        throw signInFailed(server.name, `"${server.name}" gave no page to sign in on.`);
      }
      return { url: session.authorizationUrl.href, state };
    },
    finish: async (code, iss) => {
      if (provider === undefined) throw signInFailed(server.name, "The sign-in was never started.");
      await auth(provider, { serverUrl: server.url, authorizationCode: code, ...(iss === undefined ? {} : { iss }) });
      return start.signedIn();
    },
  });
}
