import { stripAnsi } from "@wraith-ai/ui-kit";
import type { TuiState } from "./state";

/**
 * What was read, handed to whatever wants it.
 *
 * The transcript rather than the session: it is what was on the screen, and a
 * second road to the same words is a second thing to keep in step (§8.1).
 */
export function transcriptLines(state: TuiState): string[] {
  return [...state.transcript, ...state.pending].map((line) => line.text);
}

/** The same without colour — escapes are legibility on a screen, noise in a file. */
export function transcriptText(state: TuiState): string {
  return transcriptLines(state).map(stripAnsi).join("\n");
}
