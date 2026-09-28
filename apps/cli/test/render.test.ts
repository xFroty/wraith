import { describe, expect, test } from "bun:test";
import type { AgentEvent } from "@wraith-ai/core";
import { captureIO } from "../src/io";
import { createRenderer } from "../src/render";

/**
 * L1 — what reaches stdout, without a process.
 *
 * The thing worth pinning here is line discipline: model text arrives without
 * newlines of its own, so anything structural printed mid-sentence has to close
 * the line first or the two collide on one row.
 */

const base = { runId: "run-1", parentRunId: null, ts: 0 };
const event = (payload: Record<string, unknown>): AgentEvent =>
  ({ ...base, ...payload }) as AgentEvent;

describe("text output", () => {
  test("joins streamed fragments into one line", () => {
    const io = captureIO();
    const renderer = createRenderer(io, { json: false });

    renderer.handle(event({ type: "text-delta", text: "hel" }));
    renderer.handle(event({ type: "text-delta", text: "lo" }));
    renderer.finish();

    expect(io.stdout()).toBe("hello\n");
  });

  test("closes an open line before printing anything structural", () => {
    const io = captureIO();
    const renderer = createRenderer(io, { json: false });

    renderer.handle(event({ type: "text-delta", text: "thinking" }));
    renderer.handle(
      event({ type: "tool-call", toolCallId: "c1", toolName: "grep", input: { pattern: "x" } }),
    );
    renderer.finish();

    const lines = io.stdout().split("\n");
    expect(lines[0]).toBe("thinking");
    expect(lines[1]).toContain("grep");
  });

  test("finishing twice does not add a second newline", () => {
    const io = captureIO();
    const renderer = createRenderer(io, { json: false });

    renderer.handle(event({ type: "text-delta", text: "done" }));
    renderer.finish();
    renderer.finish();

    expect(io.stdout()).toBe("done\n");
  });

  /** §M7.6, point 24: at its natural width it outgrew the terminal and scattered. */
  test("a table wider than the terminal is fitted to it", () => {
    const io = captureIO();
    const renderer = createRenderer(io, { json: false, width: 40 });
    const long = "a cell that is much longer than forty columns can hold";

    renderer.handle(event({ type: "text-delta", text: `| name | why |\n|---|---|\n| first | ${long} |\n\n` }));
    renderer.handle(event({ type: "text-delta", text: "After." }));
    renderer.finish();

    const lines = io.stdout().trimEnd().split("\n");
    for (const line of lines) expect(line.length).toBeLessThanOrEqual(40);
    // Wrapped inside its column, so every line of the row still has its separator.
    const row = lines.filter((line) => line.includes("│"));
    expect(row.length).toBeGreaterThan(2);
    expect(new Set(row.map((line) => line.indexOf("│"))).size).toBe(1);
  });

  test("with nothing streamed, finishing writes nothing", () => {
    const io = captureIO();
    createRenderer(io, { json: false }).finish();
    expect(io.stdout()).toBe("");
  });
});

describe("--json", () => {
  test("writes each event verbatim, one per line", () => {
    const io = captureIO();
    const renderer = createRenderer(io, { json: true });

    renderer.handle(event({ type: "text-delta", text: "a\nb" }));
    renderer.handle(event({ type: "step-start", step: 0 }));
    renderer.finish();

    const lines = io.stdout().trim().split("\n");
    expect(lines).toHaveLength(2);
    // A newline inside the payload must not become a line break in the stream,
    // or a consumer parsing line by line sees half an event.
    expect(JSON.parse(lines[0] ?? "")).toMatchObject({ type: "text-delta", text: "a\nb" });
    expect(JSON.parse(lines[1] ?? "")).toMatchObject({ type: "step-start", step: 0 });
  });

  test("passes through event types the renderer has no opinion about", () => {
    const io = captureIO();
    const renderer = createRenderer(io, { json: true });

    renderer.handle(event({ type: "invented-later", detail: 1 }));

    expect(JSON.parse(io.stdout().trim())).toMatchObject({ type: "invented-later" });
  });
});
