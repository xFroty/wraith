import { afterEach, describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { makeTempDir, pngAttachment, type TempDir } from "@wraith-ai/testing";
import type { Attachment } from "../../../src/agent/attachments";
import { isAgentError } from "../../../src/errors";
import { resultText, summarizeArguments } from "../../../src/tools/mcp/tools";

const dirs: TempDir[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) dir.cleanup();
});

function results(attach: (image: Attachment) => void = () => {}): { resultsDir: string; attach: typeof attach } {
  const dir = makeTempDir();
  dirs.push(dir);
  return { resultsDir: dir.path, attach };
}

/** Nowhere to keep anything, and nobody to hand an image to. */
const none = { attach: () => {} };

const savedPath = (text: string): string => /saved to (\S+)\]/.exec(text)?.[1] ?? "";

describe("what an MCP result says to the model", () => {
  test("text blocks, one after another", () => {
    const text = resultText(
      { content: [{ type: "text", text: "one" }, { type: "text", text: "two" }] },
      none,
      "mcp__x__t",
    );
    expect(text).toBe("one\ntwo");
  });

  test("an image is kept in a file, and the model gets where", () => {
    const png = Buffer.from([0x89, 0x50, 0x4e, 0x47]).toString("base64");
    const text = resultText({ content: [{ type: "image", data: png, mimeType: "image/png" }] }, results(), "mcp__x__shot");

    expect(text).toMatch(/^\[image\/png, 4 B, saved to .+\.png\]$/);
    expect(readFileSync(savedPath(text))).toEqual(Buffer.from([0x89, 0x50, 0x4e, 0x47]));
  });

  test("an image with nowhere to keep it is named, not dropped silently", () => {
    const text = resultText({ content: [{ type: "image", data: "AAAA", mimeType: "image/png" }] }, none, "t");
    expect(text).toBe("[image/png, 3 B, not kept]");
  });

  test("an image the vendors take goes to the model as well as to a file", () => {
    const attached: Attachment[] = [];
    const image = pngAttachment(640, 480);
    const text = resultText(
      { content: [{ type: "image", data: image.data, mimeType: "image/png" }] },
      results((one) => attached.push(one)),
      "mcp__x__shot",
    );

    expect(attached).toEqual([image]);
    expect(text).toContain("saved to");
  });

  test("one they would refuse stays a file only", () => {
    const attached: Attachment[] = [];
    resultText(
      { content: [{ type: "image", data: "AAAA", mimeType: "image/png" }] },
      results((one) => attached.push(one)),
      "t",
    );
    expect(attached).toEqual([]);
  });

  test("a resource brings its text, and a link its address", () => {
    const text = resultText(
      {
        content: [
          { type: "resource", resource: { uri: "file:///a.md", text: "# A" } },
          { type: "resource_link", uri: "file:///b.md", name: "b" },
        ],
      },
      none,
      "t",
    );
    expect(text).toBe("[resource file:///a.md]\n# A\n[resource file:///b.md (b)]");
  });

  test("text past the limit is cut on a line, and all of it is kept", () => {
    const line = `${"x".repeat(99)}\n`;
    const long = line.repeat(1_000);
    const text = resultText({ content: [{ type: "text", text: long }] }, results(), "mcp__x__dump");

    expect(text.length).toBeLessThan(long.length);
    expect(text).toContain("Cut at 50 KB of 98 KB.");
    const file = /in (\S+); read on/.exec(text)?.[1] ?? "";
    expect(readFileSync(file, "utf8")).toBe(long);
  });

  test("an error result is a failed call, with the server's words", () => {
    const error = (() => {
      try {
        resultText({ content: [{ type: "text", text: "no such repo" }], isError: true }, none, "t");
      } catch (thrown) {
        return thrown;
      }
      return undefined;
    })();
    expect(isAgentError(error) && error.code).toBe("mcp/tool-error");
    expect((error as Error).message).toBe("no such repo");
  });
});

describe("a call's arguments in one line", () => {
  test("shows the values a person recognises, short", () => {
    expect(summarizeArguments({ owner: "acme", repo: "app", draft: false, labels: ["x"] })).toBe("acme, app, false");
    expect(summarizeArguments({ body: "y".repeat(200) })).toHaveLength(80);
  });
});
