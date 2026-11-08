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
 * `--json` writes each event untouched, one per line, so a consumer can parse
 * it. Text mode goes through `ui-kit`, so its text matches what the TUI shows.
 * Neither mode decides anything about the run: a filter here would be a second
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
   * The model's prose goes out a block at a time, not a token at a time. A
   * one-shot command cannot take back what it wrote, so tokens shown as they
   * arrive would leave raw `**` and half-open fences in the output, pipes
   * included. The spinner covers the wait.
   */
  const prose = createProseStream({
    theme,
    ...(options.width === undefined ? {} : { width: options.width }),
  });
  let proseOpen = false;

  // A call and its result are two events with other events between them;
  // `createToolStream` pairs them for every front end.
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
        // Nothing shows until the paragraph in hand ends, so the spinner runs,
        // except over an open line, which the spinner's `\r` would overwrite.
        if (!openLine) spinner.start("writing…");
        return;
      }

      // Said by the stream and printed by nobody: the wait goes on, and so does the spinner.
      if (
        event.type === "record" ||
        event.type === "response-start" ||
        event.type === "reasoning-start" ||
        event.type === "reasoning-end" ||
        event.type === "text-start" ||
        (event.type === "reasoning-delta" && options.reasoning !== true)
      ) {
        return;
      }
      if (event.type === "tool-input-start") {
        if (!openLine) spinner.start(`preparing ${event.toolName}…`);
        return;
      }

      // Stopped before anything is printed, or the frame stays in the output.
      // Restarted after the write: a `--verbose` step line is not overwritten.
      spinner.stop();

      // Whatever comes next is structure, so the paragraph in hand is finished
      // whether or not a blank line ever arrived to say so.
      if (proseOpen) {
        closeLine();
        for (const line of prose.flush()) writeLine(io.out, line);
        proseOpen = false;
      }

      /**
       * Only `committed` lines reach stdout: lines whose place is settled. The
       * calls still queued in `open` have nowhere to go in a one-shot command,
       * so they are dropped.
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
