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

  test("starting the same label again leaves the animation alone", () => {
    const written: string[] = [];
    const spinner = createSpinner({ write: (text) => void written.push(text) });

    spinner.start("writing…");
    spinner.start("writing…");
    spinner.stop();

    // One frame and one erase: a restart per call would redraw on every delta.
    expect(written).toHaveLength(2);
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

  /**
   * Prose goes out a block at a time, so the first token prints nothing. It
   * used to switch the spinner off anyway, and a long paragraph then sat on a
   * blank screen until it ended.
   */
  test("keeps turning while the paragraph in hand is held back", () => {
    const io = captureIO({ colour: true });
    const renderer = createRenderer(io, { json: false, progress: true });

    renderer.handle(event({ type: "step-start", step: 0 }));
    renderer.handle(event({ type: "text-delta", text: "a paragraph that has not end" }));

    expect(io.stdout()).toBe("");
    expect(io.stderr()).toContain("writing…");
    renderer.finish();
  });

  test("is erased before any of the answer lands", () => {
    // One log for both streams, because what matters is the order between them.
    const log: Array<{ to: "out" | "err"; text: string }> = [];
    const io = {
      ...captureIO({ colour: true }),
      out: { write: (text: string) => void log.push({ to: "out", text }) },
      err: { write: (text: string) => void log.push({ to: "err", text }) },
    };
    const renderer = createRenderer(io, { json: false, progress: true });

    renderer.handle(event({ type: "step-start", step: 0 }));
    renderer.handle(event({ type: "text-delta", text: "first paragraph\n\n" }));
    renderer.handle(event({ type: "text-delta", text: "second" }));

    const first = log.findIndex((entry) => entry.to === "out");
    expect(log[first]?.text).toBe("first paragraph\n");
    // A carriage return right before means the frame was cleared, not left for
    // the answer to be printed on top of.
    const before = log.slice(0, first).filter((entry) => entry.to === "err").at(-1);
    expect(before?.text.endsWith("\r")).toBe(true);
    renderer.finish();
  });

  /**
   * Found after `response-start` arrived: it stopped the spinner at the first chunk, which
   * OpenAI sends at once, and encrypted reasoning then sat on a blank screen.
   */
  test("keeps turning through what the stream announces, and names a call being written", () => {
    const err: string[] = [];
    const io = { ...captureIO({ colour: true }), err: { write: (text: string) => void err.push(text) } };
    const renderer = createRenderer(io, { json: false, progress: true });

    renderer.handle(event({ type: "step-start", step: 0 }));
    renderer.handle(event({ type: "response-start", step: 0 }));
    renderer.handle(event({ type: "reasoning-start", step: 0, index: 0 }));
    // Hidden reasoning prints nothing, so it must not stop the wait either.
    renderer.handle(event({ type: "reasoning-delta", step: 0, index: 0, text: "weighing it" }));
    renderer.handle(event({ type: "reasoning-end", step: 0, index: 0, text: "weighing it" }));
    expect(err.at(-1)).toContain("thinking…");

    renderer.handle(event({ type: "tool-input-start", toolCallId: "c1", toolName: "write_file" }));
    expect(err.at(-1)).toContain("preparing write_file…");
    renderer.finish();
  });

  test("does not start over a line the reasoning left open", () => {
    const io = captureIO({ colour: true });
    const renderer = createRenderer(io, { json: false, progress: true, reasoning: true });

    renderer.handle(event({ type: "reasoning-delta", text: "weighing it up" }));
    renderer.handle(event({ type: "text-delta", text: "the answer" }));

    // The spinner's `\r` would put its frame over the reasoning line.
    expect(io.stderr()).not.toContain("writing…");
    renderer.finish();
  });

  test("off by default, so a pipe stays clean", () => {
    const io = captureIO();
    const renderer = createRenderer(io, { json: false });

    renderer.handle(event({ type: "step-start", step: 0 }));
    renderer.finish();

    expect(io.stderr()).toBe("");
  });
});
