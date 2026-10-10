/**
 * Taking the colour back out.
 *
 * This package adds the escapes, so it also removes them. Callers that need
 * bare text use `stripAnsi` rather than their own copy of the SGR grammar.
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
 * `open` is written again after each sequence that clears the background.
 * Every span closes with a full reset, which clears it too, so without this
 * the background would have gaps.
 */
export function withBackground(line: string, open: string): string {
  if (line === "" || open === "") return line;
  const body = line.replace(SGR, (match, parameters: string) =>
    clearsBackground(parameters) ? `${match}${open}` : match,
  );
  return `${open}${body}${BACKGROUND_OFF}`;
}
