/**
 * Colour as data, so the formatters stay pure and a test can read them.
 *
 * A theme is a set of wrappers, not a palette of codes: the plain theme returns
 * its input untouched, which is what a pipe, a log file and a snapshot test all
 * want. Nothing in this package asks whether the output is a terminal — that is
 * the host's question, and the host picks the theme.
 */

export type Paint = (text: string) => string;

export interface Theme {
  /** Secondary information: step numbers, token counts, timings. */
  dim: Paint;
  /** The model's own words. */
  text: Paint;
  /** The model's reasoning, when a provider exposes it. */
  reasoning: Paint;
  /** Tool names and other structural labels. */
  label: Paint;
  success: Paint;
  warning: Paint;
  danger: Paint;
}

const identity: Paint = (text) => text;

export const plainTheme: Theme = {
  dim: identity,
  text: identity,
  reasoning: identity,
  label: identity,
  success: identity,
  warning: identity,
  danger: identity,
};

// Built rather than typed: a literal escape byte in source is invisible, and an
// invisible character is one a careless edit removes without anyone noticing.
const ESC = String.fromCharCode(27);

/** Wraps in an SGR pair, and leaves an empty string alone so nothing dangles. */
function sgr(open: string): Paint {
  return (text) => (text === "" ? text : `${ESC}[${open}m${text}${ESC}[0m`);
}

export const ansiTheme: Theme = {
  dim: sgr("2"),
  text: identity,
  reasoning: sgr("2;3"),
  label: sgr("36"),
  success: sgr("32"),
  warning: sgr("33"),
  danger: sgr("31"),
};

/**
 * Terminals honour NO_COLOR by convention; a caller that reads the environment
 * passes the answer in rather than this package reaching for it.
 */
export function themeFor(options: { colour: boolean }): Theme {
  return options.colour ? ansiTheme : plainTheme;
}
