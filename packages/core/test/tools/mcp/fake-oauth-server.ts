import { createHash } from "node:crypto";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { fakeServer, type FakeTool } from "./fake-server";

/**
 * An MCP server behind OAuth, on 127.0.0.1, written by hand so a test sees
 * every step: the 401, discovery, registration, the authorization page, PKCE,
 * and refresh tokens that work once, as the real ones do.
 */

export interface FakeOAuthServer {
  /** The MCP endpoint, the URL a config entry names. */
  url: string;
  origin: string;
  /** Answers every refresh this long after it arrives, so two of them can overlap. */
  refreshDelayMs: number;
  /** The next authorization is refused, as when a person clicks "Deny". */
  deny: boolean;
  /** Refreshes fail as a server that is down does, not as one refusing the token. */
  refreshDown: boolean;
  readonly counts: { registrations: number; authorizations: number; exchanges: number; refreshes: number };
  /** Every path asked for, in order. */
  readonly requests: string[];
  /** Access tokens stop working; refresh tokens still do. */
  expireAccessTokens(): void;
  /** Refresh tokens stop working too: only a new sign-in helps. */
  revokeRefreshTokens(): void;
  close(): Promise<void>;
}

interface Client {
  redirectUris: string[];
}

interface Grant {
  clientId: string;
  redirectUri: string;
  challenge: string;
}

const s256 = (verifier: string): string => createHash("sha256").update(verifier).digest("base64url");

async function bodyOf(request: IncomingMessage): Promise<string> {
  const chunks: Buffer[] = [];
  for await (const chunk of request) chunks.push(chunk as Buffer);
  return Buffer.concat(chunks).toString("utf8");
}

function json(response: ServerResponse, status: number, value: unknown, headers: Record<string, string> = {}): void {
  response.writeHead(status, { "Content-Type": "application/json", ...headers }).end(JSON.stringify(value));
}

export async function startFakeOAuthServer(tools: () => FakeTool[]): Promise<FakeOAuthServer> {
  const clients = new Map<string, Client>();
  const codes = new Map<string, Grant>();
  const access = new Set<string>();
  const refresh = new Map<string, string>();
  let serial = 0;
  const next = (prefix: string): string => `${prefix}-${String((serial += 1))}`;

  const issue = (clientId: string): Record<string, unknown> => {
    const token = next("access");
    const refreshToken = next("refresh");
    access.add(token);
    refresh.set(refreshToken, clientId);
    return { access_token: token, token_type: "Bearer", expires_in: 3600, refresh_token: refreshToken };
  };

  let origin = "";
  const fake: FakeOAuthServer = {
    url: "",
    origin: "",
    refreshDelayMs: 0,
    deny: false,
    refreshDown: false,
    counts: { registrations: 0, authorizations: 0, exchanges: 0, refreshes: 0 },
    requests: [],
    expireAccessTokens: () => access.clear(),
    revokeRefreshTokens: () => refresh.clear(),
    close: () => new Promise((resolve) => server.close(() => resolve())),
  };

  const mcp = async (request: IncomingMessage, response: ServerResponse): Promise<void> => {
    const token = /^Bearer (.+)$/.exec(request.headers.authorization ?? "")?.[1];
    if (token === undefined || !access.has(token)) {
      json(response, 401, { error: "invalid_token" }, {
        "WWW-Authenticate": `Bearer resource_metadata="${origin}/.well-known/oauth-protected-resource/mcp"`,
      });
      return;
    }
    if (request.method !== "POST") {
      response.writeHead(405).end();
      return;
    }
    const message = JSON.parse(await bodyOf(request)) as { id?: number | string };
    if (message.id === undefined) {
      response.writeHead(202).end();
      return;
    }
    const server = fakeServer(tools, (reply) => json(response, 200, reply));
    server.receive(message as never);
  };

  const server = createServer((request, response) => {
    const address = new URL(request.url ?? "/", origin);
    fake.requests.push(`${request.method ?? "GET"} ${address.pathname}`);
    void (async () => {
      switch (address.pathname) {
        case "/mcp":
          return mcp(request, response);

        case "/.well-known/oauth-protected-resource/mcp":
          return json(response, 200, { resource: `${origin}/mcp`, authorization_servers: [origin] });

        case "/.well-known/oauth-authorization-server":
          return json(response, 200, {
            issuer: origin,
            authorization_endpoint: `${origin}/authorize`,
            token_endpoint: `${origin}/token`,
            registration_endpoint: `${origin}/register`,
            response_types_supported: ["code"],
            grant_types_supported: ["authorization_code", "refresh_token"],
            code_challenge_methods_supported: ["S256"],
            token_endpoint_auth_methods_supported: ["none"],
            authorization_response_iss_parameter_supported: true,
          });

        case "/register": {
          const metadata = JSON.parse(await bodyOf(request)) as { redirect_uris?: string[] };
          const clientId = next("client");
          clients.set(clientId, { redirectUris: metadata.redirect_uris ?? [] });
          fake.counts.registrations += 1;
          return json(response, 201, { ...metadata, client_id: clientId });
        }

        case "/authorize": {
          const params = address.searchParams;
          const clientId = params.get("client_id") ?? "";
          const redirectUri = params.get("redirect_uri") ?? "";
          const challenge = params.get("code_challenge");
          if (clients.get(clientId)?.redirectUris.includes(redirectUri) !== true) {
            return json(response, 400, { error: "invalid_request", error_description: "unknown client or redirect_uri" });
          }
          if (challenge === null || params.get("code_challenge_method") !== "S256") {
            return json(response, 400, { error: "invalid_request", error_description: "PKCE is required" });
          }
          fake.counts.authorizations += 1;
          const back = new URL(redirectUri);
          back.searchParams.set("state", params.get("state") ?? "");
          back.searchParams.set("iss", origin);
          if (fake.deny) {
            fake.deny = false;
            back.searchParams.set("error", "access_denied");
          } else {
            const code = next("code");
            codes.set(code, { clientId, redirectUri, challenge });
            back.searchParams.set("code", code);
          }
          response.writeHead(302, { Location: back.href }).end();
          return;
        }

        case "/token": {
          const form = new URLSearchParams(await bodyOf(request));
          if (form.get("grant_type") === "authorization_code") {
            const grant = codes.get(form.get("code") ?? "");
            codes.delete(form.get("code") ?? "");
            if (
              grant === undefined ||
              grant.clientId !== form.get("client_id") ||
              grant.redirectUri !== form.get("redirect_uri") ||
              s256(form.get("code_verifier") ?? "") !== grant.challenge
            ) {
              return json(response, 400, { error: "invalid_grant" });
            }
            fake.counts.exchanges += 1;
            return json(response, 200, issue(grant.clientId));
          }
          if (form.get("grant_type") === "refresh_token") {
            fake.counts.refreshes += 1;
            await new Promise((resolve) => setTimeout(resolve, fake.refreshDelayMs));
            if (fake.refreshDown) {
              response.writeHead(503).end("down for maintenance");
              return;
            }
            const old = form.get("refresh_token") ?? "";
            const clientId = refresh.get(old);
            // Single use: the second refresh with the same token is refused.
            refresh.delete(old);
            if (clientId === undefined) return json(response, 400, { error: "invalid_grant" });
            return json(response, 200, issue(clientId));
          }
          return json(response, 400, { error: "unsupported_grant_type" });
        }

        default:
          response.writeHead(404).end();
      }
    })().catch((error: unknown) => {
      if (!response.headersSent) json(response, 500, { error: String(error) });
    });
  });

  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  origin = `http://127.0.0.1:${String((server.address() as { port: number }).port)}`;
  fake.origin = origin;
  fake.url = `${origin}/mcp`;
  return fake;
}

/** Plays the browser: opens the page, follows the redirect to wherever it points, and reads what it shows. */
export async function actAsBrowser(url: string): Promise<{ location: string; status: number; page: string }> {
  const answer = await fetch(url, { redirect: "manual" });
  const location = answer.headers.get("location");
  if (location === null) throw new Error(`No redirect from the authorization page: ${String(answer.status)} ${await answer.text()}`);
  const landed = await fetch(location);
  return { location, status: landed.status, page: await landed.text() };
}
