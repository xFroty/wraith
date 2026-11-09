import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  startFakeOAuthServer,
  type FakeOAuthServer,
} from "../../../packages/core/test/tools/mcp/fake-oauth-server";
import { mcpLogin } from "../src/commands/mcp";
import { type CapturedIO, captureIO } from "../src/io";

/**
 * `mcp login` with somebody at the terminal whose browser is elsewhere: the
 * page is not opened over SSH, and the address pasted back finishes it. The
 * process test covers the browser coming back by itself.
 */

let home: string;
let fake: FakeOAuthServer;
const previousHome = process.env.WRAITH_HOME;
const scope = () => ({ cwd: home, project: "untrusted" as const });

beforeEach(async () => {
  home = mkdtempSync(join(tmpdir(), "wraith-mcp-login-"));
  process.env.WRAITH_HOME = home;
  fake = await startFakeOAuthServer(() => [{ name: "echo" }]);
  writeFileSync(join(home, "config.json"), JSON.stringify({ mcpServers: { docs: { url: fake.url } } }));
});

afterEach(async () => {
  await fake.close();
  rmSync(home, { recursive: true, force: true });
  if (previousHome === undefined) delete process.env.WRAITH_HOME;
  else process.env.WRAITH_HOME = previousHome;
});

describe("mcp login", () => {
  test("over SSH the page is not opened, and a pasted address finishes the sign-in after a wrong one", async () => {
    const opened: string[] = [];
    let asked = 0;
    // Plays the person: opens the page elsewhere and pastes where the browser ended up.
    const io: CapturedIO = captureIO({
      interactive: true,
      readLine: async () => {
        asked += 1;
        const page = /(http:\/\/127\.0\.0\.1:\d+\/authorize\?\S+)/.exec(io.stderr())?.[1] ?? "";
        const answer = await fetch(page, { redirect: "manual" });
        const landed = new URL(answer.headers.get("location") ?? "");
        if (asked === 1) landed.searchParams.set("state", "from-an-older-tab");
        return landed.href;
      },
    });

    const output = await mcpLogin("docs", io, scope(), {
      noBrowser: false,
      env: { SSH_CONNECTION: "10.0.0.1 50000 10.0.0.2 22" },
      openBrowser: (url) => void opened.push(url),
    });

    expect(opened).toEqual([]);
    expect(io.stderr()).toContain("No browser was opened here: this is an SSH session.");
    expect(io.stderr()).toContain("belongs to another sign-in");
    expect(asked).toBe(2);
    expect(output).toContain('Signed in to "docs": 1 tools.');
  });

  test("with a display and no SSH the page is opened here", async () => {
    const opened: string[] = [];
    const io = captureIO();
    const login = mcpLogin("docs", io, scope(), {
      noBrowser: false,
      env: { DISPLAY: ":0" },
      openBrowser: (url) => {
        opened.push(url);
        // The browser coming back by itself.
        void fetch(url, { redirect: "follow" });
      },
    });

    expect(await login).toContain('Signed in to "docs"');
    expect(opened).toHaveLength(1);
  });
});
