import type { GlyphSet } from "./state";

// Legacy conhost draws from one font and substitutes nothing, so `❯` and `┃`
// come out as tofu in cmd.exe. Which set to use is the host's answer (§4).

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
};

export function glyphsFor(set: GlyphSet): Glyphs {
  return set === "ascii" ? ASCII : UNICODE;
}
