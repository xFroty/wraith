/**
 * Colour as data, so the formatters stay pure and a test can read them.
 *
 * A theme is a set of wrappers: `plainTheme` returns its input untouched.
 * This package never checks whether the output is a terminal; the host picks
 * the theme.
 */

export type Paint = (text: string) => string;

export interface Theme {
  /** Secondary information: step numbers, token counts, timings — and, in prose, everything that frames rather than says: quote bars, list bullets, rules, code comments. */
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

  // Markdown. Kept apart from the verdict colours above: tying `added` to
  // `success` would make recolouring one recolour the other.
  heading: Paint;
  bold: Paint;
  italic: Paint;
  strike: Paint;
  /** Inline code, and the body of a code block that nothing highlighted. */
  code: Paint;
  link: Paint;

  // Diffs.
  added: Paint;
  removed: Paint;
  /**
   * Backgrounds behind added and removed lines, as the escape that turns each
   * on. Absent where the terminal has too few colours for a tint to read; the
   * lines are then coloured instead and their code is not highlighted.
   */
  addedBackground?: string;
  removedBackground?: string;

  // Syntax highlighting. Comments use `dim`.
  keyword: Paint;
  string: Paint;
  number: Paint;
  /** Function, class and section names. */
  title: Paint;
  /** Markup tags and CSS selectors. */
  tag: Paint;
  /** Attribute and property names. */
  attr: Paint;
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
  heading: identity,
  bold: identity,
  italic: identity,
  strike: identity,
  code: identity,
  link: identity,
  added: identity,
  removed: identity,
  keyword: identity,
  string: identity,
  number: identity,
  title: identity,
  tag: identity,
  attr: identity,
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
  heading: sgr("1;36"),
  bold: sgr("1"),
  italic: sgr("3"),
  strike: sgr("9"),
  code: sgr("33"),
  link: sgr("4;34"),
  added: sgr("32"),
  removed: sgr("31"),
  keyword: sgr("35"),
  string: sgr("32"),
  number: sgr("33"),
  title: sgr("94"),
  tag: sgr("36"),
  attr: sgr("34"),
};

/** How many colours the terminal can show. The host finds out; this package never asks. */
export type ColourDepth = "basic" | "256" | "truecolor";

// Tints for a dark terminal: dark enough for syntax colours to read on,
// far enough apart to tell an addition from a removal.
const DIFF_BACKGROUNDS: Record<Exclude<ColourDepth, "basic">, { added: string; removed: string }> = {
  "256": { added: `${ESC}[48;5;22m`, removed: `${ESC}[48;5;52m` },
  truecolor: { added: `${ESC}[48;2;33;58;43m`, removed: `${ESC}[48;2;74;34;29m` },
};

/**
 * Terminals honour NO_COLOR by convention. This package does not read the
 * environment: the caller passes the answer in, and the depth too. The depth
 * decides whether a diff can afford backgrounds.
 */
export function themeFor(options: { colour: boolean; depth?: ColourDepth | undefined }): Theme {
  if (!options.colour) return plainTheme;
  const depth = options.depth ?? "basic";
  if (depth === "basic") return ansiTheme;
  const backgrounds = DIFF_BACKGROUNDS[depth];
  return { ...ansiTheme, addedBackground: backgrounds.added, removedBackground: backgrounds.removed };
}
