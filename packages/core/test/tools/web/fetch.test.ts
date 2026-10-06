import { afterEach, describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { type TempDir, makeTempDir, toolContext } from "@wraith-ai/testing";
import type { AgentError } from "../../../src/errors";
import { createWebFetchTool } from "../../../src/tools/web/fetch";
import { type FakeWeb, type Page, type Seen, fakeWeb } from "./fake-web";

/**
 * L3 — §7.4: `web_fetch` against a real HTTP server on this machine. Nothing
 * here reaches the network: every host is sent to the local server, and the
 * resolver is a table.
 */

let web: FakeWeb | undefined;
let tmp: TempDir | undefined;

afterEach(async () => {
  await web?.close();
  web = undefined;
  tmp?.cleanup();
  tmp = undefined;
});

interface FetchOutput {
  url: string;
  title?: string;
  contentType: string;
  content: string;
  bytes: number;
  truncated: boolean;
  outputPath?: string;
  notice?: string;
  redirect?: string;
}

async function site(
  pages: Record<string, Page | ((seen: Seen) => Page)>,
  addresses: Record<string, readonly string[] | Error> = {},
) {
  const started = await fakeWeb(pages, addresses);
  web = started;
  const tool = createWebFetchTool({ fetch: started.fetch, lookup: started.lookup, userAgent: "wraith-test/1" });
  const context = toolContext({ cwd: process.cwd() });
  return {
    seen: started.seen,
    tool,
    get: (url: string, extra: Record<string, unknown> = {}, ctx = context) =>
      tool.execute({ url, ...extra }, ctx) as Promise<FetchOutput>,
  };
}

async function failure(run: Promise<unknown>): Promise<AgentError> {
  try {
    await run;
  } catch (error) {
    return error as AgentError;
  }
  throw new Error("expected the call to fail");
}

const html = (body: string, title = "Guide"): Page => ({
  headers: { "content-type": "text/html; charset=utf-8" },
  body: `<!doctype html><html><head><title>${title}</title></head><body>${body}</body></html>`,
});

describe("web_fetch — what it declares", () => {
  test("is a network tool that claims the address it was given", () => {
    const tool = createWebFetchTool();
    expect(tool.danger).toBe("network");
    expect(tool.resources({ url: "https://docs.test/a" })).toEqual({ url: "https://docs.test/a" });
    expect(tool.describe({ url: "https://docs.test/a" })).toBe("https://docs.test/a");
  });
});

describe("web_fetch — reading a page", () => {
  test("an HTML page comes back as markdown, with its title and full links", async () => {
    const { get } = await site({
      "docs.test/guide": html('<nav>Menu</nav><h1>Guide</h1><p>See <a href="/api">the API</a>.</p>', "Guide | Docs"),
    });

    const output = await get("https://docs.test/guide");

    const content = "# Guide\n\nSee [the API](https://docs.test/api).";
    expect(output).toEqual({
      url: "https://docs.test/guide",
      title: "Guide | Docs",
      contentType: "text/html",
      content,
      bytes: Buffer.byteLength(content),
      truncated: false,
    });
  });

  test("asks for markdown first and says who it is", async () => {
    const { get, seen } = await site({ "docs.test/guide": html("<p>x</p>") });

    await get("https://docs.test/guide");

    expect(String(seen[0]?.headers.accept)).toStartWith("text/markdown");
    expect(seen[0]?.headers["user-agent"]).toBe("wraith-test/1");
  });

  /** Its own name by default — never a browser's (§7.4). */
  test("the default User-Agent is the application's own name", async () => {
    const started = await fakeWeb({ "docs.test/": html("<p>x</p>") });
    web = started;
    const tool = createWebFetchTool({ fetch: started.fetch, lookup: started.lookup });

    await tool.execute({ url: "https://docs.test/" }, toolContext({ cwd: process.cwd() }));

    expect(String(started.seen[0]?.headers["user-agent"])).toMatch(/^wraith\/\d/);
  });

  test("markdown from the server is returned as it is", async () => {
    const { get } = await site({
      "docs.test/guide": { headers: { "content-type": "text/markdown; charset=utf-8" }, body: "# Guide\n\n<Tabs>raw</Tabs>\n" },
    });

    const output = await get("https://docs.test/guide");

    expect(output.contentType).toBe("text/markdown");
    expect(output.content).toBe("# Guide\n\n<Tabs>raw</Tabs>\n");
    expect(output.title).toBeUndefined();
  });

  test("JSON is formatted", async () => {
    const { get } = await site({
      "api.test/v1": { headers: { "content-type": "application/json" }, body: '{"name":"turndown","tags":["a","b"]}' },
    });

    expect((await get("https://api.test/v1")).content).toBe(
      '{\n  "name": "turndown",\n  "tags": [\n    "a",\n    "b"\n  ]\n}',
    );
  });

  /** Asked for text first, the npm registry answers JSON under `text/plain`. */
  test("JSON served as plain text is formatted too", async () => {
    const { get } = await site({
      "registry.test/pkg": { headers: { "content-type": "text/plain" }, body: '{"version":"1.0.0"}' },
      "registry.test/notes": { headers: { "content-type": "text/plain" }, body: "{not json at all" },
    });

    expect((await get("https://registry.test/pkg")).content).toBe('{\n  "version": "1.0.0"\n}');
    expect((await get("https://registry.test/notes")).content).toBe("{not json at all");
  });

  test("a page in another encoding is decoded as that encoding", async () => {
    const polish = Buffer.from([0xbf, 0xf3, 0xb3, 0xe6]); // "żółć" in windows-1250
    const { get } = await site({
      "stare.test/header": { headers: { "content-type": "text/plain; charset=windows-1250" }, body: polish },
      "stare.test/meta": {
        headers: { "content-type": "text/html" },
        body: Buffer.concat([
          Buffer.from('<html><head><meta charset="windows-1250"></head><body><p>'),
          polish,
          Buffer.from("</p></body></html>"),
        ]),
      },
    });

    expect((await get("https://stare.test/header")).content).toBe("żółć");
    expect((await get("https://stare.test/meta")).content).toBe("żółć");
  });

  test("an encoding nobody knows is read as UTF-8 rather than refused", async () => {
    const { get } = await site({
      "odd.test/": { headers: { "content-type": "text/plain; charset=x-made-up" }, body: "zażółć" },
    });

    expect((await get("https://odd.test/")).content).toBe("zażółć");
  });

  test("a page drawn by JavaScript says so instead of returning nothing", async () => {
    const { get } = await site({ "app.test/": html('<div id="root"></div><script>render()</script>') });

    const output = await get("https://app.test/");

    expect(output.content).toBe("");
    expect(output.notice).toContain("JavaScript");
  });

  test("http is upgraded to https", async () => {
    const { get, seen } = await site({ "docs.test/guide": html("<p>x</p>") });

    const output = await get("http://docs.test/guide");

    expect(output.url).toBe("https://docs.test/guide");
    expect(seen[0]?.scheme).toBe("https:");
  });
});

describe("web_fetch — redirects", () => {
  test("a redirect on the same site is followed, and the answer names where it landed", async () => {
    const { get, seen } = await site({
      "docs.test/old": { status: 301, headers: { location: "https://www.docs.test/new" } },
      "www.docs.test/new": html("<p>Moved here</p>"),
    });

    const output = await get("https://docs.test/old");

    expect(output.url).toBe("https://www.docs.test/new");
    expect(output.content).toBe("Moved here");
    expect(seen.map((request) => request.host)).toEqual(["docs.test", "www.docs.test"]);
  });

  test("a redirect to another host is reported and not followed", async () => {
    const { get, seen } = await site({
      "short.test/x": { status: 302, headers: { location: "https://elsewhere.test/landing" } },
      "elsewhere.test/landing": html("<p>Never read</p>"),
    });

    const output = await get("https://short.test/x");

    expect(output.redirect).toBe("https://elsewhere.test/landing");
    expect(output.content).toBe("");
    expect(output.notice).toContain("was not followed");
    // The other host never heard from us.
    expect(seen.map((request) => request.host)).toEqual(["short.test"]);
  });

  /** A redirect is how a public page points inward, so every hop is checked. */
  test("a redirect onto a private address is refused at that hop", async () => {
    const { get, seen } = await site(
      {
        "docs.test/": { status: 302, headers: { location: "https://www.docs.test/admin" } },
        "www.docs.test/admin": html("<p>Router</p>"),
      },
      { "www.docs.test": ["192.168.1.1"] },
    );

    const error = await failure(get("https://docs.test/"));

    expect(error.message).toContain("192.168.1.1");
    expect(seen.map((request) => request.host)).toEqual(["docs.test"]);
  });

  test("a redirect that never ends is given up on", async () => {
    const { get, seen } = await site({
      "loop.test/": { status: 302, headers: { location: "/a" } },
      "loop.test/a": { status: 302, headers: { location: "/" } },
    });

    const error = await failure(get("https://loop.test/"));

    expect(error.code).toBe("tool/failed");
    expect(error.message).toContain("redirects more than 5 times");
    expect(seen.length).toBe(6);
  });
});

describe("web_fetch — what it refuses", () => {
  test.each([
    ["http://localhost:3000/", "this machine or its network"],
    ["https://intranet/wiki", "this machine or its network"],
    ["http://127.0.0.1:8080/", "local or private address"],
    ["http://169.254.169.254/latest/meta-data/", "local or private address"],
  ])("%s never leaves the tool", async (address, why) => {
    const { get, seen } = await site({});

    const error = await failure(get(address));

    expect(error.code).toBe("tool/failed");
    expect(error.message).toContain(why);
    expect(seen).toEqual([]);
  });

  test("a name that resolves to a private address is refused before any request", async () => {
    const { get, seen } = await site({ "inside.test/": html("<p>x</p>") }, { "inside.test": ["10.0.0.5"] });

    const error = await failure(get("https://inside.test/"));

    expect(error.message).toContain("resolves to 10.0.0.5");
    expect(seen).toEqual([]);
  });

  test("a name that does not resolve is refused", async () => {
    const { get } = await site({}, { "nowhere.test": new Error("ENOTFOUND") });
    expect((await failure(get("https://nowhere.test/"))).message).toContain("could not be resolved");
  });

  /** `https://docs.rs@evil.test/` reads as docs.rs and goes to evil.test. */
  test("an address with a user name in it is refused, naming the real host", async () => {
    const { get, seen } = await site({ "evil.test/": html("<p>x</p>") });

    const error = await failure(get("https://docs.rs@evil.test/"));

    expect(error.code).toBe("tool/invalid-input");
    expect(error.message).toContain("goes to evil.test");
    expect(seen).toEqual([]);
  });

  test.each([
    ["docs.test/guide", "has to start with https://"],
    ["ftp://docs.test/file", "Only http and https"],
    ["file:///etc/passwd", "Only http and https"],
  ])("%s is not an address it fetches", async (address, why) => {
    const { get } = await site({});
    const error = await failure(get(address));
    expect(error.code).toBe("tool/invalid-input");
    expect(error.message).toContain(why);
  });

  test("an image is refused by its type", async () => {
    const { get } = await site({ "img.test/a.png": { headers: { "content-type": "image/png" }, body: "PNG" } });

    const error = await failure(get("https://img.test/a.png"));

    expect(error.code).toBe("tool/binary-file");
    expect(error.message).toContain("image/png");
  });

  test("binary data under a text type is refused by its bytes", async () => {
    const { get } = await site({
      "files.test/blob": { headers: { "content-type": "text/plain" }, body: Buffer.from([0x50, 0x4b, 0x00, 0x00, 0x03]) },
    });

    expect((await failure(get("https://files.test/blob"))).code).toBe("tool/binary-file");
  });

  test("a download over the limit is refused, with or without a declared length", async () => {
    const big = "x".repeat(5 * 1024 * 1024 + 1);
    const { get } = await site({
      "big.test/declared": { headers: { "content-type": "text/plain" }, body: big },
      "big.test/streamed": { headers: { "content-type": "text/plain" }, chunks: [big.slice(0, 3_000_000), big.slice(3_000_000)] },
    });

    for (const path of ["declared", "streamed"]) {
      const error = await failure(get(`https://big.test/${path}`));
      expect(error.code).toBe("tool/too-large");
      expect(error.message).toContain("5.0 MB");
    }
  });
});

describe("web_fetch — when the server says no", () => {
  test("a missing page is an error with its status", async () => {
    const { get } = await site({});

    const error = await failure(get("https://docs.test/gone"));

    expect(error.code).toBe("tool/failed");
    expect(error.message).toContain("https://docs.test/gone answered 404");
    expect(error.details.status).toBe(404);
  });

  test("a bot challenge says retrying will not help", async () => {
    const { get } = await site({
      "guarded.test/": { status: 403, headers: { "cf-mitigated": "challenge" }, body: "<html>Just a moment</html>" },
    });

    expect((await failure(get("https://guarded.test/"))).message).toContain("retrying will not help");
  });

  test("a rate limit says not to retry right away", async () => {
    const { get } = await site({ "busy.test/": { status: 429, body: "slow down" } });
    expect((await failure(get("https://busy.test/"))).message).toContain("do not retry right away");
  });

  test("a connection that fails says which address and why", async () => {
    const refusing = Object.assign(
      async (): Promise<Response> => {
        throw new TypeError("unable to connect");
      },
      { preconnect: globalThis.fetch.preconnect },
    );
    const tool = createWebFetchTool({ fetch: refusing, lookup: async () => ["203.0.113.10"] });

    const error = await failure(tool.execute({ url: "https://down.test/x" }, toolContext({ cwd: process.cwd() })));

    expect(error.code).toBe("tool/failed");
    expect(error.message).toBe("Could not fetch https://down.test/x: unable to connect");
  });

  test("a redirect to something that is not an address is an error", async () => {
    const { get } = await site({ "odd.test/": { status: 302, headers: { location: "https://[bad" } } });
    expect((await failure(get("https://odd.test/"))).message).toContain("which is not an address");
  });

  test("a server that does not answer in time is a timeout", async () => {
    const { get } = await site({ "slow.test/": { delayMs: 3_000, body: "late" } });

    const error = await failure(get("https://slow.test/", { timeout_ms: 1_000 }));

    expect(error.code).toBe("tool/timeout");
    expect(error.message).toContain("slow.test did not answer within 1000 ms");
  });

  /** Cancelling is the user's doing; it must not be reported as the server being slow. */
  test("a cancelled call is not reported as a timeout", async () => {
    const { get } = await site({ "slow.test/": { delayMs: 3_000, body: "late" } });
    const controller = new AbortController();
    setTimeout(() => controller.abort(), 50);

    const error = await failure(
      get("https://slow.test/", {}, toolContext({ cwd: process.cwd(), signal: controller.signal })),
    );

    expect((error as { code?: string }).code).not.toBe("tool/timeout");
  });
});

describe("web_fetch — a page too long to return", () => {
  const lines = Array.from({ length: 4_000 }, (_, index) => `line ${String(index + 1)} of the page`);
  const long: Page = { headers: { "content-type": "text/plain" }, body: lines.join("\n") };

  test("the whole page goes to a file and the start comes back, cut on a line", async () => {
    tmp = makeTempDir("wraith-web-");
    const resultsDir = tmp.file("session-1/tool-results");
    const { get, tool } = await site({ "docs.test/long": long });

    const output = await get("https://docs.test/long", {}, toolContext({ cwd: process.cwd(), resultsDir }));

    expect(output.truncated).toBe(true);
    expect(output.bytes).toBe(Buffer.byteLength(lines.join("\n")));
    expect(Buffer.byteLength(output.content)).toBeLessThanOrEqual(50 * 1024);

    // The file is the whole page, and the part shown is exactly its start.
    const saved = readFileSync(output.outputPath ?? "", "utf8");
    expect(saved).toBe(lines.join("\n"));
    const shown = output.content.split("\n");
    expect(shown).toEqual(lines.slice(0, shown.length));

    // So the line number in the notice is the next line of the file.
    expect(output.notice).toContain(`Only the first ${String(shown.length)} lines are shown`);
    expect(output.notice).toContain(`read_file from offset=${String(shown.length + 1)}`);
    expect(output.notice).toContain(output.outputPath ?? "missing");
    expect(tool.describeResult(output)).toContain("saved to a file");
  });

  test("with nowhere to keep it, the start comes back and the notice says the rest is gone", async () => {
    const { get } = await site({ "docs.test/long": long });

    const output = await get("https://docs.test/long");

    expect(output.truncated).toBe(true);
    expect(output.outputPath).toBeUndefined();
    expect(output.notice).toContain("the rest was not kept");
  });

  test("a page that fits leaves no file", async () => {
    tmp = makeTempDir("wraith-web-");
    const resultsDir = tmp.file("session-1/tool-results");
    const { get } = await site({ "docs.test/short": { headers: { "content-type": "text/plain" }, body: "short" } });

    const output = await get("https://docs.test/short", {}, toolContext({ cwd: process.cwd(), resultsDir }));

    expect(output.truncated).toBe(false);
    expect(output.outputPath).toBeUndefined();
    expect(() => readFileSync(resultsDir)).toThrow();
  });

  /** `read_file` cannot page inside a line, so the notice must not send the model there. */
  test("one endless line is cut on a character and points at the shell", async () => {
    tmp = makeTempDir("wraith-web-");
    const resultsDir = tmp.file("session-1/tool-results");
    const { get } = await site({
      "cdn.test/app.js": { headers: { "content-type": "text/javascript" }, body: "ż".repeat(60_000) },
    });

    const output = await get("https://cdn.test/app.js", {}, toolContext({ cwd: process.cwd(), resultsDir }));

    expect(output.content).not.toContain("�");
    expect(output.content).toMatch(/^ż+$/);
    expect(output.notice).toContain("one long line");
    expect(output.notice).toContain("head -c");
  });
});
