import { stripAnsi } from "@wraith-ai/ui-kit";
import { type TuiState, onScreen } from "./state";
import { rowsOf } from "./viewport";

/**
 * What was read, handed to whatever wants it.
 *
 * Reads the transcript, not the session: it is what was on the screen, and a
 * second source would have to be kept in step with it.
 *
 * With a width, tables are fitted to it, for the terminal's scrollback; without
 * one they come at their natural width, which is what an editor wants.
 */
export function transcriptLines(state: TuiState, width?: number): string[] {
  const { transcript, pending } = onScreen(state);
  return [...transcript, ...pending].flatMap((line) =>
    line.table === undefined || width === undefined
      ? [line.text]
      : rowsOf(line, width, 0).map((row) => row.text),
  );
}

/** The same without colour — escapes are legibility on a screen, noise in a file. */
export function transcriptText(state: TuiState): string {
  return transcriptLines(state).map(stripAnsi).join("\n");
}
