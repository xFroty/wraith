import type { AgentEvent } from "@wraith-ai/core";
import { formatEvent, themeFor, type FormatOptions } from "@wraith-ai/ui-kit";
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
}

export function textRenderer(io: CliIO, options: TextRendererOptions = {}): Renderer {
  const theme = themeFor({ colour: io.colour });
  const spinner: Spinner = options.progress === true ? createSpinner(io.err) : silentSpinner;
  // Model text streams without line breaks of its own, so the renderer has to
  // remember whether it is mid-line before printing anything structural.
  let openLine = false;

  const closeLine = (): void => {
    if (!openLine) return;
    io.out.write("\n");
    openLine = false;
  };

  return {
    handle(event: AgentEvent): void {
      // Anything about to reach the screen erases the animation first, or the
      // frame is left stranded in the middle of the output. Re-armed after the
      // write, not before it, so `--verbose`'s own step line is not overwritten.
      spinner.stop();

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
    },
    finish(): void {
      spinner.stop();
      closeLine();
    },
  };
}

export function createRenderer(
  io: CliIO,
  options: TextRendererOptions & { json: boolean },
): Renderer {
  return options.json ? jsonRenderer(io.out) : textRenderer(io, options);
}
