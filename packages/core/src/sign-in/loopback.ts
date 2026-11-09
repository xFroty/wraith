import type { IncomingMessage, ServerResponse } from "node:http";

/**
 * Where a browser on this machine comes back to after a sign-in: a server on
 * 127.0.0.1 that answers one path and hands every address it gets to `onRedirect`.
 */

export interface Loopback {
  /** The address to name as the redirect URI, port included. */
  redirectUrl: string;
  /** The answer to the next request on the path, or an error to show in the browser. */
  onRedirect(handler: (address: string) => Promise<void>): void;
  close(): void;
}

const escapeHtml = (text: string): string =>
  text.replace(/[&<>"']/g, (char) => `&#${String(char.charCodeAt(0))};`);

function page(appName: string, title: string, body: string): string {
  return `<!doctype html><meta charset="utf-8"><title>${escapeHtml(appName)}</title>
<body style="font-family:system-ui;margin:4rem auto;max-width:32rem">
<h1>${escapeHtml(title)}</h1><p>${escapeHtml(body)}</p></body>`;
}

/** Undefined when the port is taken: then only an address the host passes on can finish. */
export async function listenOnLoopback(port: number, path: string, appName: string): Promise<Loopback | undefined> {
  // Imported here, so a host without `node:http` can load the core and sign in through its own route.
  const { createServer } = await import("node:http");
  let handler: ((address: string) => Promise<void>) | undefined;
  let actualPort = port;

  const server = createServer((request: IncomingMessage, response: ServerResponse) => {
    const address = new URL(request.url ?? "/", `http://127.0.0.1:${String(actualPort)}`);
    // Browsers also ask for icons, prefetch and reload: only an answer from the sign-in counts.
    const answer = address.searchParams.has("code") || address.searchParams.has("error");
    if (request.method !== "GET" || address.pathname !== path || !answer || handler === undefined) {
      response.writeHead(404).end();
      return;
    }
    // Answered after the exchange, so the page never says "signed in" for a code that was refused.
    handler(address.href).then(
      () => {
        response
          .writeHead(200, { "Content-Type": "text/html; charset=utf-8" })
          .end(page(appName, "Signed in", "You can close this tab and go back to where you started."));
      },
      (error: unknown) => {
        response
          .writeHead(400, { "Content-Type": "text/html; charset=utf-8" })
          .end(page(appName, "Not signed in", error instanceof Error ? error.message : String(error)));
      },
    );
  });

  const listening = await new Promise<boolean>((resolve) => {
    server.once("error", () => resolve(false));
    // 127.0.0.1, not localhost: localhost may resolve to ::1 here and to 127.0.0.1 in the browser.
    server.listen(port, "127.0.0.1", () => {
      actualPort = (server.address() as { port: number }).port;
      resolve(true);
    });
  });
  if (!listening) return undefined;

  return {
    redirectUrl: `http://127.0.0.1:${String(actualPort)}${path}`,
    onRedirect: (next) => {
      handler = next;
    },
    close: () => {
      server.close();
    },
  };
}
