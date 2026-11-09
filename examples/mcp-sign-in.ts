/**
 * Signing in to an MCP server at a URL from a program of your own.
 *
 * The core speaks OAuth and listens on 127.0.0.1 for the browser to come back;
 * the page is yours to show, since only you know where the person is. Somebody
 * whose browser runs on another machine pastes the address it ended up on, and
 * that goes to `complete`. The tokens land where `wraith mcp login` keeps its
 * own, so either one signs in for both.
 *
 * Run it with:  bun run examples/mcp-sign-in.ts https://mcp.linear.app/mcp
 */

import { join } from "node:path";
import { createInterface } from "node:readline/promises";
import { createMcpServers, fileMcpAuthStore, loadConfig } from "@wraith-ai/core";

export async function main(url: string): Promise<void> {
  const cwd = process.cwd();
  const { paths } = loadConfig({ cwd, project: "untrusted" });
  const mcp = createMcpServers(
    { remote: { url } },
    { cwd, env: process.env, auth: fileMcpAuthStore(join(paths.userOAuthDir, "mcp")) },
  );

  try {
    // A listing, not a turn: here the first answer is the whole point.
    await mcp.settled();
    if (mcp.status()[0]?.state === "needs-sign-in") {
      const signIn = await mcp.signIn("remote");
      process.stdout.write(`Open this page to sign in:\n\n  ${signIn.url}\n\n`);

      const terminal = createInterface({ input: process.stdin, output: process.stdout });
      let over = false;
      terminal
        .question("Waiting for the browser… or paste the address it ended up on: ")
        .then((address) => signIn.complete(address))
        // After `done` the prompt was closed on purpose; before it, a wrong address leaves the sign-in waiting.
        .catch((error: unknown) => {
          if (!over) process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`);
        });
      try {
        await signIn.done;
      } finally {
        over = true;
        terminal.close();
      }
    }

    const [server] = mcp.status();
    process.stdout.write(`\n${server?.name ?? "remote"}: ${server?.state ?? "?"}, ${String(server?.tools ?? 0)} tools\n`);
  } finally {
    await mcp.close();
  }
}

if (import.meta.main) {
  await main(process.argv[2] ?? "https://mcp.linear.app/mcp");
}
