import { composerRows } from "./composer";
import { OVERLAY_ROWS, selectWindow } from "./select";
import { SCROLLBAR_COLUMNS } from "./viewport";

/**
 * Where a click landed, as arithmetic over the fullscreen frame.
 *
 * Computed rather than measured: Ink reports a box's position relative to its
 * parent, so a nested list would have to sum offsets up the tree, and the two
 * things worth clicking sit at the bottom of the frame where the layout is
 * known — the footer, the composer's frame, and above it the panel. A card is
 * never open at the same time as a panel, which is what keeps this exact.
 *
 * The transcript is not in here: its rows are the frame's to report, and a
 * click there is a place in the text rather than a target (`selection.ts`).
 */

/** The footer's row. It stands aside while a panel shows its own keys. */
const FOOTER_ROWS = 1;
/** One rule above the composer's text and one below, since step 9. */
const RULE_ROWS = 1;
/** Border, padding, and the `❯ ` before every composer row. */
const TEXT_LEFT = 4;
/** The same on the right: a padding column and the border. */
const TEXT_RIGHT = 2;

export interface PanelLayout {
  title: boolean;
  rows: number;
  index: number;
  modal: boolean;
}

export interface FrameLayout {
  frameRows: number;
  /** The terminal's width; the scrollbar's columns are taken off here. */
  columns: number;
  draft: string;
  cursor: number;
  /** A hint line, which sits above the composer's frame. */
  hint: boolean;
  panel?: PanelLayout | undefined;
}

export type Hit = { target: "composer"; cursor: number } | { target: "panel"; index: number };

function textWidth(columns: number): number {
  return Math.max(1, columns - SCROLLBAR_COLUMNS - TEXT_LEFT - TEXT_RIGHT);
}

function screenRows(text: string, columns: number): number {
  return Math.max(1, Math.ceil(text.length / textWidth(columns)) || 1);
}

export function hitTest(layout: FrameLayout, click: { row: number; column: number }): Hit | undefined {
  const rows = composerRows({ draft: layout.draft, cursor: layout.cursor });
  const heights = rows.map((row) => screenRows(row.text, layout.columns));
  const composerHeight = heights.reduce((total, height) => total + height, 0);

  const panel = layout.panel;
  const footer = panel === undefined ? FOOTER_ROWS : 0;
  const composerTop = layout.frameRows - footer - RULE_ROWS - composerHeight;

  if (click.row >= composerTop && click.row < composerTop + composerHeight) {
    return { target: "composer", cursor: cursorAt(layout, rows, heights, click, composerTop) };
  }

  if (panel === undefined) return undefined;

  const window = selectWindow(
    panel.rows,
    panel.index,
    panel.modal ? OVERLAY_ROWS.modal : OVERLAY_ROWS.menu,
  );
  // Border, heading, then the "more above" marker: everything drawn before the
  // first row that can be clicked.
  const height = 2 + (panel.title ? 1 : 0) + (window.above > 0 ? 1 : 0) + window.count +
    (window.below > 0 ? 1 : 0) + 1;
  const panelTop = composerTop - RULE_ROWS - (layout.hint ? 1 : 0) - height;
  const firstRow = panelTop + 1 + (panel.title ? 1 : 0) + (window.above > 0 ? 1 : 0);

  if (click.row >= firstRow && click.row < firstRow + window.count) {
    return { target: "panel", index: window.start + (click.row - firstRow) };
  }

  return undefined;
}

function cursorAt(
  layout: FrameLayout,
  rows: readonly { text: string }[],
  heights: readonly number[],
  click: { row: number; column: number },
  composerTop: number,
): number {
  const width = textWidth(layout.columns);
  let offset = 0;
  let top = composerTop;

  for (const [index, row] of rows.entries()) {
    const height = heights[index] ?? 1;
    if (click.row < top + height) {
      const segment = click.row - top;
      const column = Math.max(0, click.column - TEXT_LEFT);
      return offset + Math.min(row.text.length, segment * width + column);
    }
    top += height;
    offset += row.text.length + 1;
  }

  return layout.draft.length;
}
