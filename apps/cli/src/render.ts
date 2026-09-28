import type { AgentEvent } from "@wraith-ai/core";
import {
  createProseStream,
  createToolStream,
  formatEvent,
  type FormatOptions,
  themeFor,
} from "@wraith-ai/ui-kit";
import { type CliIO, type Writer, writeLine } from "./io";
import { createSpinner, silentSpinner, type Spinner } from "./spinner";

/**
 * The event stream, on its way to stdout.
 *
 * Two modes and one rule: `--json` emits the event untouched, one per line, so
 * a consumer parses instead of scraping; text mode goes through `ui-kit`, so
 * whatever the TUI shows later is the same text. Neither mode decides anything
 * about the run — a renderer that filtered events would be a second, invisible
 * contract next to `AgentEvent`.
 */

export interface Renderer {
  handle(event: AgentEvent): void;
  /** Closes an unterminated line of streamed text, if one is open. */
  finish(): void;
}

export function jsonRenderer(out: Writer): Renderer {
  return {
    handle: (event) => writeLine(out, JSON.stringify(event)),
    finish: () => {},
  };
}

export interface TextRendererOptions extends FormatOptions {
  /** Animate while waiting on the model. Off unless stdout is a terminal. */
  progress?: boolean;
  /** Wrap prose to this width. Absent means the terminal's, else no wrapping. */
  width?: number;
}

export function textRenderer(io: CliIO, options: TextRendererOptions = {}): Renderer {
  const theme = themeFor({ colour: io.colour, depth: io.colourDepth });
  const spinner: Spinner = options.progress === true ? createSpinner(io.err) : silentSpinner;
  // Reasoning still streams without line breaks of its own, so the renderer has
  // to remember whether it is mid-line before printing anything structural.
  let openLine = false;

  const closeLine = (): void => {
    if (!openLine) return;
    io.out.write("\n");
    openLine = false;
  };

  /**
   * The model's prose goes out a block at a time rather than a token at a time.
   *
   * A one-shot command writes to a stream it cannot take back, so the live
   * typing effect and formatted markdown are exclusive here: showing tokens as
   * they arrive means showing raw `**` and half-open fences, and a pipe would
   * carry them too. Blocks it is, with the spinner covering the wait — the TUI
   * gets both, because a frame it can redraw is exactly what this lacks (§8.1).
   */
  const prose = createProseStream({
    theme,
    ...(options.width === undefined ? {} : { width: options.width }),
  });
  let proseOpen = false;

  // A call and its result are two events with a step's worth of other events
  // between them; pairing them is the stream's job, in one place for every
  // front end rather than once per host (§8.1).
  const toolStream = createToolStream({ ...options, theme });

  return {
    handle(event: AgentEvent): void {
      if (event.type === "text-delta") {
        proseOpen = true;
        const settled = prose.push(event.text);
        if (settled.length > 0) {
          spinner.stop();
          closeLine();
          for (const line of settled) writeLine(io.out, line);
        }
        // The paragraph in hand shows nothing until it ends, and the first
        // token used to switch the spinner off for good — a long one read as a
        // hang. Not over an open line, which the spinner's `\r` would overwrite.
        if (!openLine) spinner.start("writing…");
        return;
      }

      // Anything about to reach the screen erases the animation first, or the
      // frame is left stranded in the middle of the output. Re-armed after the
      // write, not before it, so `--verbose`'s own step line is not overwritten.
      spinner.stop();

      // Whatever comes next is structure, so the paragraph in hand is finished
      // whether or not a blank line ever arrived to say so.
      if (proseOpen) {
        closeLine();
        for (const line of prose.flush()) writeLine(io.out, line);
        proseOpen = false;
      }

      /**
       * Tools first, and everything they produce goes out through here.
       *
       * `committed` is the only thing stdout can take: a stream nobody can
       * rewind has to be handed lines whose place is already settled, which is
       * exactly what the stream holds back for. `open` — the calls still
       * queued — has nowhere to go in a one-shot command and is dropped.
       */
      const tools = toolStream.push(event);
      if (tools.committed.length > 0) {
        closeLine();
        for (const line of tools.committed) writeLine(io.out, line);
      }
      if (!tools.passthrough) return;

      const rendered = formatEvent(event, theme, options);

      if (rendered.inline !== undefined && rendered.inline !== "") {
        io.out.write(rendered.inline);
        openLine = !rendered.inline.endsWith("\n");
      }

      if (rendered.lines !== undefined && rendered.lines.length > 0) {
        closeLine();
        for (const line of rendered.lines) writeLine(io.out, line);
      }

      // The wait that follows a step boundary is the model's round trip, and it
      // is the one place in a run where nothing is printed for seconds.
      if (event.type === "step-start") spinner.start("thinking…");
      // A summary takes longer still; the next event stops it, as every event does.
      if (event.type === "compaction-start") spinner.start("compacting…");
    },
    finish(): void {
      spinner.stop();
      closeLine();
      // A run that ended some other way than by finishing leaves calls in the
      // queue; they are said out loud rather than swallowed.
      for (const line of toolStream.flush()) writeLine(io.out, line);
      if (!proseOpen) return;
      for (const line of prose.flush()) writeLine(io.out, line);
      proseOpen = false;
    },
  };
}

export function createRenderer(
  io: CliIO,
  options: TextRendererOptions & { json: boolean },
): Renderer {
  return options.json ? jsonRenderer(io.out) : textRenderer(io, options);
}
