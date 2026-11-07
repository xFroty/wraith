import type { GlyphSet } from "./state";

// Legacy conhost draws from one font and substitutes nothing, so `❯` and `┃`
// come out as tofu in cmd.exe. Which set to use is the host's answer.

export interface Glyphs {
  readonly prompt: string;
  /** Opens a block of the model's own words. */
  readonly message: string;
  readonly accent: string;
  readonly topLeft: string;
  readonly topRight: string;
  readonly bottomLeft: string;
  readonly bottomRight: string;
  readonly horizontal: string;
  readonly track: string;
  readonly thumb: string;
  readonly down: string;
  /** What a call's first line under it hangs from. */
  readonly branch: string;
  /** Opens the line that says what a running turn is doing. */
  readonly activity: string;
}

const UNICODE: Glyphs = {
  prompt: "❯",
  message: "●",
  accent: "┃",
  topLeft: "╭",
  topRight: "╮",
  bottomLeft: "╰",
  bottomRight: "╯",
  horizontal: "─",
  track: "│",
  thumb: "█",
  down: "▼",
  branch: "⎿",
  activity: "✻",
};

// Every glyph one column wide: the frame counts columns, and a fallback that
// changed a width would move the border.
const ASCII: Glyphs = {
  prompt: ">",
  message: "*",
  accent: "|",
  topLeft: "+",
  topRight: "+",
  bottomLeft: "+",
  bottomRight: "+",
  horizontal: "-",
  track: "|",
  thumb: "#",
  down: "v",
  // The one ASCII letter shaped like the corner: down, then right.
  branch: "L",
  activity: "*",
};

export function glyphsFor(set: GlyphSet): Glyphs {
  return set === "ascii" ? ASCII : UNICODE;
}
