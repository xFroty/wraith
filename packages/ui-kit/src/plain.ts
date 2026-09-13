/**
 * Taking the colour back out.
 *
 * This package puts the escapes in, so it is the place that knows how to remove
 * them: a search over the transcript and a conversation written to a file both
 * need the bare text, and neither should carry its own copy of the SGR grammar.
 */

// Built rather than typed: an escape byte in source is invisible, and an
// invisible character is one a careless edit removes unnoticed.
const ESC = String.fromCharCode(27);
const BEL = String.fromCharCode(7);

/** CSI, OSC (terminated by BEL or ST), and the two-byte escapes. */
const ANSI = new RegExp(
  `${ESC}\\[[0-9;?]*[ -/]*[@-~]|${ESC}\\][^${BEL}${ESC}]*(?:${BEL}|${ESC}\\\\)?|${ESC}[@-Z\\\\-_]`,
  "g",
);

export function stripAnsi(text: string): string {
  return text.replace(ANSI, "");
}
