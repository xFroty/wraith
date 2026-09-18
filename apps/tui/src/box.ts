import type { Glyphs } from "./glyphs";

// Ink has border styles but no caption in one, and the model belongs in the
// composer's bottom edge — so the arithmetic is here and tested as strings.

export type Edge = "top" | "bottom";

/** A plain rule with its corners, `width` columns wide. */
export function rule(edge: Edge, width: number, glyphs: Glyphs): string {
  if (width <= 0) return "";
  if (width === 1) return glyphs.horizontal;

  const [left, right] =
    edge === "top"
      ? [glyphs.topLeft, glyphs.topRight]
      : [glyphs.bottomLeft, glyphs.bottomRight];
  return `${left}${glyphs.horizontal.repeat(width - 2)}${right}`;
}

export interface CaptionFill {
  /** Rule before the caption, corner included. */
  readonly before: string;
  /** Rule after it, corner included. Two columns of plain edge, as grok does. */
  readonly after: string;
}

/** Where a caption of `captionWidth` sits in the edge, or nothing if it cannot. */
export function captionFill(
  edge: Edge,
  width: number,
  captionWidth: number,
  glyphs: Glyphs,
): CaptionFill | undefined {
  const after = 2;
  const before = width - 2 - captionWidth - after;
  if (captionWidth <= 0 || before < 2) return undefined;

  const [left, right] =
    edge === "top"
      ? [glyphs.topLeft, glyphs.topRight]
      : [glyphs.bottomLeft, glyphs.bottomRight];

  return {
    before: `${left}${glyphs.horizontal.repeat(before)}`,
    after: `${glyphs.horizontal.repeat(after)}${right}`,
  };
}
