/**
 * The model writes `\n` whatever the file holds, and a CRLF file is ordinary:
 * Git for Windows checks out with `core.autocrlf=true`. So text the model
 * writes into a file takes the file's ending, not the other way round.
 */

export type LineEnding = "\r\n" | "\n";

/** Any CRLF makes the file CRLF — the same test opencode and gemini-cli use. */
export function lineEndingOf(text: string): LineEnding {
  return text.includes("\r\n") ? "\r\n" : "\n";
}

export function withLineEnding(text: string, ending: LineEnding): string {
  const lf = text.replaceAll("\r\n", "\n");
  return ending === "\n" ? lf : lf.replaceAll("\n", "\r\n");
}
