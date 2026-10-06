import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import type { HostLookup } from "../../../src/tools/web/address";

/**
 * The public web, on this machine.
 *
 * A real HTTP server answers, so redirects, headers, streamed bodies and status
 * codes are the runtime's own — a stubbed `fetch` would hand back whatever the
 * test built, which is the part that goes wrong. Two things are injected: a
 * `fetch` that sends every host here, and a resolver that answers without DNS.
 */

export interface Page {
  status?: number;
  headers?: Record<string, string>;
  body?: string | Uint8Array;
  /** Sent in pieces with no `Content-Length`, as a streaming server does. */
  chunks?: readonly (string | Uint8Array)[];
  /** How long the server sits on the request before answering. */
  delayMs?: number;
}

export interface Seen {
  /** The host the tool asked for, not the loopback address it reached. */
  host: string;
  scheme: string;
  method: string;
  path: string;
  headers: Record<string, string | string[] | undefined>;
  body: string;
}

export interface FakeWeb {
  fetch: typeof globalThis.fetch;
  lookup: HostLookup;
  /** Every request that arrived, in order. */
  seen: Seen[];
  close(): Promise<void>;
}

/** A public address from the block reserved for documentation. */
export const PUBLIC_ADDRESS = "203.0.113.10";

/**
 * `pages` is keyed by host and path: `"docs.test/guide"`. `addresses` overrides
 * what a host resolves to; an `Error` makes the lookup fail.
 */
export async function fakeWeb(
  pages: Record<string, Page | ((seen: Seen) => Page)>,
  addresses: Record<string, readonly string[] | Error> = {},
): Promise<FakeWeb> {
  const seen: Seen[] = [];

  const server = createServer((request, response) => {
    const parts: Buffer[] = [];
    request.on("data", (part: Buffer) => parts.push(part));
    request.on("end", () => {
      const entry: Seen = {
        host: String(request.headers["x-test-host"] ?? ""),
        scheme: String(request.headers["x-test-scheme"] ?? ""),
        method: request.method ?? "",
        path: request.url ?? "",
        headers: request.headers,
        body: Buffer.concat(parts).toString("utf8"),
      };
      seen.push(entry);

      const found = pages[`${entry.host}${entry.path}`];
      const page: Page =
        found === undefined ? { status: 404, body: "not found" } : typeof found === "function" ? found(entry) : found;

      const answer = (): void => {
        response.writeHead(page.status ?? 200, page.headers ?? {});
        if (page.chunks !== undefined) {
          for (const chunk of page.chunks) response.write(chunk);
          response.end();
          return;
        }
        response.end(page.body ?? "");
      };

      if (page.delayMs === undefined) answer();
      else setTimeout(answer, page.delayMs);
    });
  });

  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address() as AddressInfo;

  const send = async (
    input: Parameters<typeof globalThis.fetch>[0],
    init?: RequestInit,
  ): Promise<Response> => {
    const url = new URL(input instanceof Request ? input.url : String(input));
    const headers = new Headers(init?.headers);
    headers.set("x-test-host", url.host);
    headers.set("x-test-scheme", url.protocol);
    return globalThis.fetch(`http://127.0.0.1:${String(port)}${url.pathname}${url.search}`, {
      ...init,
      headers,
    });
  };

  return {
    fetch: Object.assign(send, { preconnect: globalThis.fetch.preconnect }),
    lookup: async (hostname) => {
      const answer = addresses[hostname] ?? [PUBLIC_ADDRESS];
      if (answer instanceof Error) throw answer;
      return answer;
    },
    seen,
    close: () =>
      new Promise<void>((resolve) => {
        server.closeAllConnections();
        server.close(() => resolve());
      }),
  };
}
