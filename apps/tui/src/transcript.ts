import { stripAnsi } from "@wraith-ai/ui-kit";
import type { TuiState } from "./state";
import { rowsOf } from "./viewport";

/**
 * What was read, handed to whatever wants it.
 *
 * The transcript rather than the session: it is what was on the screen, and a
 * second road to the same words is a second thing to keep in step (§8.1).
 *
 * With a width, tables are fitted to it, for the terminal's scrollback; without
 * one they come at their natural width, which is what an editor wants.
 */
export function transcriptLines(state: TuiState, width?: number): string[] {
  return [...state.transcript, ...state.pending].flatMap((line) =>
    line.table === undefined || width === undefined
      ? [line.text]
      : rowsOf(line, width, 0).map((row) => row.text),
  );
}

/** The same without colour — escapes are legibility on a screen, noise in a file. */
export function transcriptText(state: TuiState): string {
  return transcriptLines(state).map(stripAnsi).join("\n");
}
