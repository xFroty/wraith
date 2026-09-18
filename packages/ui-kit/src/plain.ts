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

/** Any SGR sequence, with its parameters. */
const SGR = new RegExp(`${ESC}\\[([0-9;]*)m`, "g");

/** Turns the background off without touching anything else. */
const BACKGROUND_OFF = `${ESC}[49m`;

/** `ESC[m` means `ESC[0m`; a stray empty parameter counts the same. */
function clearsBackground(parameters: string): boolean {
  const codes = parameters === "" ? [""] : parameters.split(";");
  return codes.some((code) => {
    const value = code === "" ? 0 : Number(code);
    return value === 0 || value === 49;
  });
}

/**
 * The same line, painted on `open` from end to end.
 *
 * Every span here closes with a full reset, which clears the background too, so
 * a band behind a painted line comes out holed (§M7, step 9).
 */
export function withBackground(line: string, open: string): string {
  if (line === "" || open === "") return line;
  const body = line.replace(SGR, (match, parameters: string) =>
    clearsBackground(parameters) ? `${match}${open}` : match,
  );
  return `${open}${body}${BACKGROUND_OFF}`;
}
