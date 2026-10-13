import { describe, expect, test } from "bun:test";
import { z } from "zod";
import {
  callLine,
  defineTool,
  describeTools,
  isRunningResult,
  toolResultValue,
} from "../../src/index";

/**
 * The seam a host uses to turn tool calls into words.
 *
 * Everything here is about failing softly: a line on a screen is never worth
 * ending a turn for, so every way of not knowing answers `undefined` and the
 * caller shows the raw arguments instead.
 */

const noted = defineTool({
  name: "note",
  description: "Note something.",
  danger: "write",
  inputSchema: z.object({ path: z.string() }),
  describe: (input) => input.path,
  execute: async (input) => ({ wrote: input.path }),
  describeResult: (output) => `wrote ${output.wrote}`,
});

const claimsOnly = defineTool({
  name: "claims_only",
  description: "Claims a path and says nothing else.",
  danger: "read",
  inputSchema: z.object({ path: z.string() }),
  resources: (input) => ({ paths: [input.path] }),
  execute: async () => null,
});

const silent = defineTool({
  name: "silent",
  description: "Declares nothing at all.",
  danger: "safe",
  inputSchema: z.object({ n: z.number() }),
  execute: async () => null,
});

const exploding = defineTool({
  name: "exploding",
  description: "Describes itself badly.",
  danger: "safe",
  inputSchema: z.object({ n: z.number() }),
  describe: () => {
    throw new Error("boom");
  },
  execute: async () => null,
  describeResult: () => {
    throw new Error("boom");
  },
});

const tools = describeTools(
  [noted, claimsOnly, silent, exploding].map((tool) => ({ name: tool.name, tool })),
);

describe("describing a call", () => {
  test("uses what the tool says about itself", () => {
    expect(tools.call("note", { path: "src/a.ts" })).toBe("src/a.ts");
  });

  test("falls back to what the tool claimed for the permission policy", () => {
    expect(tools.call("claims_only", { path: "src/a.ts" })).toBe("src/a.ts");
  });

  test("a tool that declares nothing describes nothing", () => {
    // Not the empty string: the caller distinguishes "no words" from "these
    // words are empty" and shows the raw arguments for the first.
    expect(tools.call("silent", { n: 1 })).toBeUndefined();
  });

  test("a tool nobody has is not an error", () => {
    expect(tools.call("mcp__x__thing", { a: 1 })).toBeUndefined();
    expect(tools.result("mcp__x__thing", { a: 1 })).toBeUndefined();
  });

  test("arguments the tool would reject are shown raw, not guessed at", () => {
    // `describe` re-validates, so malformed arguments throw here — and that is
    // exactly the call a reader most wants to see unedited.
    expect(tools.call("note", { path: 7 })).toBeUndefined();
  });

  test("a description that throws costs a nice line, nothing more", () => {
    expect(tools.call("exploding", { n: 1 })).toBeUndefined();
    expect(tools.result("exploding", { n: 1 })).toBeUndefined();
  });
});

describe("describing a result", () => {
  test("uses what the tool says, when it says anything", () => {
    expect(tools.result("note", { wrote: "src/a.ts" })).toBe("wrote src/a.ts");
    expect(tools.result("claims_only", null)).toBeUndefined();
  });

  /**
   * The registry answers for the tool here, with a shape the tool never
   * returns. `note` reads a field of its own result, so handed this one it
   * would say "wrote undefined".
   */
  test("a call that went to the background is said to be running, not put in the tool's words", () => {
    const running = { status: "running", taskId: "k3f9qa", notice: "Running in the background." };

    expect(tools.result("note", running)).toBe("running in the background as k3f9qa");
    // As a log stores it: the text a model read, unwrapped by whoever replays it.
    const stored = { type: "text", value: JSON.stringify(running) };
    expect(tools.result("note", toolResultValue(stored))).toBe("running in the background as k3f9qa");
    expect(isRunningResult({ status: "running" })).toBe(false);
    expect(isRunningResult({ status: "done", taskId: "k3f9qa" })).toBe(false);
  });
});

describe("the shape of a call line", () => {
  test("is decided in one place, so a prompt and a transcript agree", () => {
    expect(callLine("grep", "TODO in src")).toBe("grep(TODO in src)");
    expect(callLine("list_dir", "")).toBe("list_dir()");
  });
});
