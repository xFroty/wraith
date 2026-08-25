import { describe, expect, test } from "bun:test";
import { captureIO } from "../src/io";
import { createRenderer } from "../src/render";
import { createSpinner, silentSpinner } from "../src/spinner";

/**
 * L1 — the animation, and more importantly where it is *not*.
 *
 * The rule worth pinning: nothing about progress may reach stdout. That stream
 * is the run's output and is routinely redirected into a file.
 */

const base = { runId: "run-1", parentRunId: null, ts: 0 };
const event = (payload: Record<string, unknown>) => ({ ...base, ...payload }) as never;

describe("the spinner", () => {
  test("draws, then erases what it drew", () => {
    const written: string[] = [];
    const spinner = createSpinner({ write: (text) => void written.push(text) });

    spinner.start("thinking…");
    spinner.stop();

    expect(written[0]).toContain("thinking…");
    // The erase has to cover the frame exactly, or the tail of it survives.
    const drawn = written[0]?.length ?? 0;
    expect(written[1]).toBe(`\r${" ".repeat(drawn)}\r`);
  });

  test("stopping without starting writes nothing", () => {
    const written: string[] = [];
    createSpinner({ write: (text) => void written.push(text) }).stop();
    expect(written).toEqual([]);
  });

  test("the silent one is inert, for pipes and tests", () => {
    silentSpinner.start("x");
    silentSpinner.stop();
  });
});

describe("progress inside the renderer", () => {
  test("goes to stderr and never to stdout", () => {
    const io = captureIO({ colour: true });
    const renderer = createRenderer(io, { json: false, progress: true });

    renderer.handle(event({ type: "step-start", step: 0 }));
    renderer.handle(event({ type: "text-delta", text: "hello" }));
    renderer.finish();

    expect(io.stdout()).toBe("hello\n");
    expect(io.stderr()).toContain("thinking…");
  });

  test("is erased before the model's first word lands", () => {
    const io = captureIO({ colour: true });
    const renderer = createRenderer(io, { json: false, progress: true });

    renderer.handle(event({ type: "step-start", step: 0 }));
    renderer.handle(event({ type: "text-delta", text: "hello" }));

    // A carriage return after the frame means the line was cleared, not left
    // for the answer to be printed on top of.
    expect(io.stderr().endsWith("\r")).toBe(true);
  });

  test("off by default, so a pipe stays clean", () => {
    const io = captureIO();
    const renderer = createRenderer(io, { json: false });

    renderer.handle(event({ type: "step-start", step: 0 }));
    renderer.finish();

    expect(io.stderr()).toBe("");
  });
});
