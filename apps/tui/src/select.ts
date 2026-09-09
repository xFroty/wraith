/**
 * The list widget's arithmetic, shared by the approval card, the session picker
 * and the completion menus. Written per widget it drifts: one wraps, another
 * stops, and neither looks wrong on its own.
 */

export interface SelectRow<T> {
  value: T;
  label: string;
  /** A dimmed second column: a date, a price, a one-line summary. */
  hint?: string;
  /** Present when the row cannot be chosen, and says why in the same breath. */
  disabled?: string;
}

/** Moves by one, wrapping, and never rests on a disabled row. */
export function moveSelection<T>(
  rows: readonly SelectRow<T>[],
  index: number,
  delta: number,
): number {
  if (rows.length === 0) return 0;

  let next = index;
  for (let step = 0; step < rows.length; step += 1) {
    next = (next + delta + rows.length) % rows.length;
    if (rows[next]?.disabled === undefined) return next;
  }
  return index;
}

/** A disabled row answers nothing: whoever pressed has read why it is greyed out. */
export function selectedRow<T>(
  rows: readonly SelectRow<T>[],
  index: number,
): SelectRow<T> | undefined {
  const row = rows[index];
  return row === undefined || row.disabled !== undefined ? undefined : row;
}

/** How tall a list is allowed to be, so the transcript stays visible under it. */
export const OVERLAY_ROWS = { modal: 12, menu: 6 } as const;

export interface SelectWindow {
  start: number;
  count: number;
  above: number;
  below: number;
}

/**
 * Which slice of a long list to draw. Derived from the cursor rather than
 * remembered — a stored scroll offset is a second number that can disagree with
 * the index — so the cursor rides in the middle and the rows move under it.
 */
export function selectWindow(total: number, index: number, height: number): SelectWindow {
  const count = Math.max(1, Math.min(height, Math.max(total, 1)));
  const clamped = Math.max(0, Math.min(index, total - 1));
  const start = Math.max(0, Math.min(clamped - Math.floor(count / 2), total - count));

  return {
    start,
    count,
    above: start,
    below: Math.max(0, total - start - count),
  };
}
