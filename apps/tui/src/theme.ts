import type { DangerLevel } from "@wraith-ai/core";
import type { ApprovalMode, TranscriptRole } from "./state";

/**
 * Colour for the chrome, by role rather than by name (§M7, session 2, step 1).
 *
 * This is deliberately not `Theme` from `ui-kit`. That one is a set of `Paint`
 * wrappers for text the package produces itself — prose, markdown, diffs,
 * syntax — and it travels with `wraith run`, which has no chrome to colour. The
 * borders, bars and cards below are Ink props consumed by React components, so
 * they live with the components. grok-build draws the same line: its theme sits
 * in the render crate, and its minimal mode has no theming at all.
 *
 * Two rules the values follow, both about a background we do not own.
 *
 * Secondary text stays on `dimColor`, not on a grey from the palette. The
 * classic frame draws on the user's own terminal background, which may be
 * light, and a mid-grey that reads well on #0a0a0a is invisible on white.
 * `dimColor` is relative to whatever is already there. Greys arrive with the
 * fullscreen frame, which paints its own ground.
 *
 * Accents are given as hex and left to be downgraded. Chalk maps them to the
 * nearest entry a 256- or 16-colour terminal has, which is the same trick
 * grok-build spells out as quantisation — the difference is that we get it for
 * free and they had to write it, because ratatui does not.
 */

/** A subset of Ink's `<Text>` props: enough to spread, small enough to test. */
export interface TextStyle {
  readonly color?: string;
  readonly dimColor?: boolean;
  readonly bold?: boolean;
}

/**
 * The colours themselves, named for what they are. Nothing outside this file
 * reads them: a component asks for a role, so recolouring is one edit here
 * rather than a search for every place that said "cyan".
 */
const palette = {
  blue: "#7aa2f7",
  teal: "#1abc9c",
  green: "#9ece6a",
  yellow: "#e0af68",
  red: "#f7768e",
  magenta: "#bb9af7",

  // Fullscreen only: it paints its own ground, so a grey can be picked against
  // a known background. Elsewhere that is what `dimColor` is for.
  band: "#242424",
  border: "#3c3c42",
  borderFocus: "#5a5a64",
  track: "#2c2c2c",
  thumb: "#5a5a5a",
  faint: "#6c6c6c",
} as const;

/** `#rrggbb` as the escape that turns that background on, for `withBackground`. */
function background(hex: string): string {
  const value = Number.parseInt(hex.slice(1), 16);
  const [r, g, b] = [(value >> 16) & 255, (value >> 8) & 255, value & 255];
  return `${String.fromCharCode(27)}[48;2;${r};${g};${b}m`;
}

export interface TuiTheme {
  /** Anything that frames rather than says: labels, counters, hints, keys. */
  readonly muted: TextStyle;
  /** Which model is answering, in the status bar. */
  readonly model: TextStyle;
  /** The permission mode, coloured by how much it gives away. */
  readonly mode: Readonly<Record<ApprovalMode, TextStyle>>;
  /** What a tool call would touch, on the approval card. */
  readonly danger: Readonly<Record<DangerLevel, TextStyle>>;
  /**
   * The row the cursor rests on, wherever there is a list to choose from.
   *
   * Bold as well as coloured on purpose: in a 16-colour terminal the accent may
   * quantise to something close to the surrounding text, and "which row am I
   * about to approve" must not depend on telling two blues apart.
   */
  readonly selected: TextStyle;
  /** The composer's marker: lit when it takes input, dim while a turn runs. */
  readonly prompt: TextStyle;
  readonly promptBusy: TextStyle;
  /** The border around a picker or a menu. */
  readonly panel: TextStyle;

  // Fullscreen chrome (§M7, step 9); the classic frame uses none of it.

  /** The bar down the left of a block. `undefined` leaves the column blank. */
  readonly accent: Readonly<Record<TranscriptRole, TextStyle | undefined>>;
  /** The band behind a user prompt, as a colour and as the escape for it. */
  readonly band: TextStyle;
  readonly bandOpen: string;
  readonly location: TextStyle;
  readonly border: TextStyle;
  readonly borderFocus: TextStyle;
  /** Model and mode, written into the composer's bottom edge. */
  readonly caption: TextStyle;
  readonly key: TextStyle;
  readonly keyLabel: TextStyle;
  readonly track: TextStyle;
  readonly thumb: TextStyle;
  /**
   * Selected text, as the escapes around it (§8.3.5). Inverse rather than a
   * colour: it reads on any ground, the band behind a prompt included, and it
   * is what every terminal's own selection looks like.
   */
  readonly selectionOpen: string;
  readonly selectionClose: string;
}

export const tuiTheme: TuiTheme = {
  muted: { dimColor: true },
  model: { color: palette.teal },
  mode: {
    ask: { color: palette.green },
    auto: { color: palette.yellow },
    yolo: { color: palette.red },
  },
  danger: {
    safe: { color: palette.green },
    read: { color: palette.green },
    write: { color: palette.yellow },
    exec: { color: palette.red },
    network: { color: palette.red },
  },
  selected: { color: palette.blue, bold: true },
  prompt: { color: palette.blue },
  promptBusy: { dimColor: true },
  panel: { color: palette.teal },

  accent: {
    user: undefined,
    assistant: undefined,
    tool: { color: palette.faint },
    // Notices read as part of the conversation, not as something done to it.
    system: undefined,
    error: { color: palette.red },
  },
  band: { color: palette.band },
  bandOpen: background(palette.band),
  location: { dimColor: true },
  border: { color: palette.border },
  borderFocus: { color: palette.borderFocus },
  caption: { color: palette.teal },
  key: { bold: true },
  keyLabel: { dimColor: true },
  track: { color: palette.track },
  thumb: { color: palette.thumb },
  selectionOpen: `${String.fromCharCode(27)}[7m`,
  selectionClose: `${String.fromCharCode(27)}[27m`,
};

// A function, not three tokens: the caller has a number, and a component
// turning it into a verdict would be the second place deciding "nearly full".
export function contextStyle(percent: number): TextStyle {
  if (percent >= 90) return { color: palette.red };
  if (percent >= 70) return { color: palette.yellow };
  return { dimColor: true };
}
