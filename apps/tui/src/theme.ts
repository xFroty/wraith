import type { DangerLevel } from "@wraith-ai/core";
import type { ApprovalMode, TranscriptRole } from "./state";

/**
 * Colour for the chrome, as Ink props for React components; `ui-kit`'s `Theme`
 * paints the text the package produces. Secondary text uses `dimColor`, which
 * is relative to what is behind it, not a grey, because the classic frame draws
 * on the user's own background, which may be light. Greys are for the
 * fullscreen frame, which paints its own ground. Accents are hex; chalk maps
 * them to the nearest entry of a 256- or 16-colour terminal.
 */

/** A subset of Ink's `<Text>` props, enough to spread onto a `<Text>`. */
export interface TextStyle {
  readonly color?: string;
  readonly dimColor?: boolean;
  readonly bold?: boolean;
}

/**
 * The colours themselves. Nothing outside this file reads them: a component
 * asks for a role, so recolouring is one edit here.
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
   * The row the cursor rests on, in any list. Bold as well as coloured, so the
   * row does not rely on colour alone.
   */
  readonly selected: TextStyle;
  /** The composer's marker: lit when it takes input, dim while a turn runs. */
  readonly prompt: TextStyle;
  readonly promptBusy: TextStyle;
  /** What a running turn is doing, once the model has answered; faded before that. */
  readonly activity: TextStyle;
  /** The border around a picker or a menu. */
  readonly panel: TextStyle;

  // Fullscreen chrome; the classic frame uses none of it.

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
   * Selected text, as the escapes around it. Inverse rather than a colour, so
   * it reads on any ground, the band behind a prompt included.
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
  activity: { color: palette.yellow },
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

// Colour for a context percentage. The thresholds live here, not in the
// components that draw them.
export function contextStyle(percent: number): TextStyle {
  if (percent >= 90) return { color: palette.red };
  if (percent >= 70) return { color: palette.yellow };
  return { dimColor: true };
}
