// One set on every terminal, Windows included: a console Windows Terminal took
// over from conhost carries no `WT_SESSION`, so guessing from the environment
// sent ASCII to the most common Windows setup.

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

export const GLYPHS: Glyphs = {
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
