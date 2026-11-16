import { describe, expect, test } from "bun:test";
import { renderToString } from "ink";
import { defaultCompactionPolicy } from "@wraith-ai/core";
import { plainText } from "@wraith-ai/testing";
import { Composer } from "../src/components/Composer";
import { Footer, footerHints } from "../src/components/Footer";
import { MessageList } from "../src/components/MessageList";
import { Scrollbar } from "../src/components/Scrollbar";
import { TopBar } from "../src/components/TopBar";
import { glyphsFor } from "../src/glyphs";
import type { TranscriptLine, TuiState } from "../src/state";
import { tuiTheme } from "../src/theme";

/**
 * The fullscreen chrome.
 *
 * Colour itself is guarded rather than asserted (`theme.test.ts`): Ink emits
 * none without a TTY. What is assertable is everything that is not colour — the
 * band, which is an escape inside the line rather than an Ink prop, the glyphs,
 * the widths, and which keys are offered.
 */

const glyphs = glyphsFor("unicode");

function state(patch: Partial<TuiState> = {}): TuiState {
  return {
    transcript: [],
    pending: [],
    glyphs: "unicode",
    cwd: "~/projects/wraith",
    queue: [],
    status: "idle",
    permission: "ask",
    modes: ["ask", "auto"],
    permissions: {},
    approvalChoice: 0,
    model: { ref: "default", id: "some/model", provider: "vendor" },
    draft: "",
    cursor: 0,
    attachments: [],
    history: [],
    scroll: 0,
    frame: "fullscreen",
    ...patch,
  };
}

const line = (text: string, role: TranscriptLine["role"]): TranscriptLine => ({ text, role });

describe("the transcript blocks", () => {
  test("a prompt is banded end to end, and the band survives the paint", () => {
    // The band is an escape inside the line, not an Ink prop, because every
    // line arrives painted and `ui-kit` closes each span with a full reset.
    const painted = `${String.fromCharCode(27)}[2mdim${String.fromCharCode(27)}[0m tail`;
    const frame = renderToString(
      <MessageList rows={[line(painted, "user")]} width={20} glyphs={glyphs} />,
    );

    expect(frame).toContain(tuiTheme.bandOpen);
    // The words after the reset are still on the band: Ink re-emits the stream
    // from its own cell grid, so the only proof is where the background is
    // turned off — after the last word, not at the reset in the middle.
    expect(frame.indexOf(`${String.fromCharCode(27)}[49m`)).toBeGreaterThan(frame.indexOf("tail"));
  });

  /**
   * The regression for a hole at the right end of the band: what is pinned
   * right is painted, so counting its characters books columns the escapes
   * never occupy.
   */
  test("a painted timestamp does not shorten the row it sits in", () => {
    const stamp = `${String.fromCharCode(27)}[2m21:41${String.fromCharCode(27)}[0m`;
    const drawn = plainText(
      renderToString(
        <MessageList rows={[{ text: "siema", role: "user", right: stamp }]} width={40} glyphs={glyphs} />,
      ),
    );

    expect(drawn).toHaveLength(40);
    expect(drawn.endsWith("21:41  ")).toBe(true);
  });

  test("a tool block carries the accent bar, an answer does not", () => {
    const tool = plainText(
      renderToString(<MessageList rows={[line("→ grep", "tool")]} width={20} glyphs={glyphs} />),
    );
    const answer = plainText(
      renderToString(<MessageList rows={[line("hello", "assistant")]} width={20} glyphs={glyphs} />),
    );

    expect(tool).toContain(glyphs.accent);
    expect(answer).not.toContain(glyphs.accent);
    // The column stays reserved either way, so content does not shift about as
    // the roles change.
    expect(answer.startsWith("   hello")).toBe(true);
  });

  test("without a width there is no chrome, which is the classic frame", () => {
    const frame = plainText(
      renderToString(<MessageList rows={[line("hello", "user")]} />),
    );

    expect(frame.trim()).toBe("hello");
  });
});

describe("the top bar", () => {
  test("says where we are and how full the window is", () => {
    const bar = plainText(
      renderToString(
        <TopBar
          state={state({
            contextLimit: 10_000,
            contextPolicy: defaultCompactionPolicy,
            lastInputTokens: 4_000,
          })}
          width={60}
        />,
      ),
    );

    expect(bar).toContain("~/projects/wraith");
    expect(bar).toContain("% ctx");
  });

  test("a narrow terminal keeps the end of the path, which is the part that names it", () => {
    const bar = plainText(renderToString(<TopBar state={state()} width={16} />));

    expect(bar).toContain("wraith");
    expect(bar).not.toContain("projects");
  });

  test("queued prompts are counted where the money is", () => {
    const bar = plainText(
      renderToString(<TopBar state={state({ queue: [{ text: "next", attachments: [] }] })} width={60} />),
    );

    expect(bar).toContain("+1 queued");
  });
});

describe("the composer's frame", () => {
  test("carries the model and the mode in its bottom edge", () => {
    const frame = plainText(
      renderToString(<Composer state={state()} width={50} glyphs={glyphs} />),
    );

    expect(frame).toContain("vendor:some/model");
    expect(frame).toContain("ask");
    expect(frame).toContain(glyphs.topLeft);
    expect(frame).toContain(glyphs.bottomRight);
  });

  test("the sides run down every row of the draft, wrapped ones included", () => {
    const draft = `one\n${"long ".repeat(12)}`;
    const rows = plainText(
      renderToString(<Composer state={state({ draft, cursor: draft.length })} width={30} glyphs={glyphs} />),
    ).split("\n");

    // Everything between the two rules: the break and the wrap both add rows.
    const body = rows.slice(1, -1);
    expect(body.length).toBeGreaterThan(2);
    for (const row of body) {
      expect(row.startsWith(glyphs.track)).toBe(true);
      expect(row.trimEnd().endsWith(glyphs.track)).toBe(true);
    }
  });

  test("a frame too narrow for the caption is still a frame", () => {
    const frame = plainText(
      renderToString(<Composer state={state()} width={12} glyphs={glyphs} />),
    );

    expect(frame).toContain(glyphs.bottomLeft);
    expect(frame).not.toContain("vendor:some/model");
  });
});

describe("the scrollbar", () => {
  test("nothing to scroll means an empty track, not a full one", () => {
    const bar = plainText(
      renderToString(<Scrollbar total={3} height={5} above={0} glyphs={glyphs} />),
    );

    expect(bar).not.toContain(glyphs.thumb);
  });

  test("a long conversation gets a thumb, and it is one column wide", () => {
    const rows = plainText(
      renderToString(<Scrollbar total={100} height={5} above={50} glyphs={glyphs} />),
    ).split("\n");

    expect(rows.filter((row) => row.includes(glyphs.thumb)).length).toBeGreaterThan(0);
    for (const row of rows) expect(row.length).toBeLessThanOrEqual(1);
  });
});

describe("the keys along the bottom", () => {
  test("the way back appears only once there is something below", () => {
    expect(footerHints(state()).map((hint) => hint.key)).not.toContain("End");
    expect(footerHints(state({ scroll: 4 })).map((hint) => hint.key)).toContain("End");
  });

  test("a running turn offers the one key that stops it", () => {
    expect(footerHints(state({ status: "running" })).map((hint) => hint.key)).toContain("Esc");
  });

  /** The card prints its own keys; a second row saying the same costs a row. */
  test("nothing is drawn while a card is open", () => {
    const frame = plainText(
      renderToString(
        <Footer
          state={state({
            approval: {
              request: {
                approvalId: "a1",
                toolCallId: "c1",
                toolName: "bash",
                input: {},
                danger: "exec",
                claim: { command: "ls" },
                summary: "bash would run",
              },
              run: "session-1\nrun-1",
              resolve: () => {},
            },
          })}
        />,
      ),
    );

    expect(frame.trim()).toBe("");
  });
});
