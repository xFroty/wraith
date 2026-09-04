import type { ApprovalMode } from "./state";

/**
 * What a permission card offers, as data.
 *
 * Two consumers need the same list and would otherwise write it twice: the card
 * draws it, and `App` decides what `Enter` on row three means. A list computed
 * in one place and a switch statement in the other is how the fourth row ends
 * up doing what the third one says — the same reason the composer's edits are a
 * module of pure functions rather than code inside the component.
 *
 * The order is from least to most committing, and the cursor starts on the
 * first. Refusing is last and always one key away on `Esc`.
 */

export type ApprovalChoice = "once" | "turn" | "auto" | "refuse";

export interface ApprovalRow {
  choice: ApprovalChoice;
  label: string;
  /** Present when the row cannot be chosen, and says why in the same breath. */
  disabled?: string;
}

export interface ApprovalOptions {
  permission: ApprovalMode;
  /** Modes this session can reach at all (§8.3.1). */
  modes: readonly ApprovalMode[];
  /** Why there is no classifier, when auto is reachable and there is none. */
  classifierProblem?: string | undefined;
}

export function approvalRows(options: ApprovalOptions): ApprovalRow[] {
  const rows: ApprovalRow[] = [
    { choice: "once", label: "allow once" },
    { choice: "turn", label: "allow for the rest of this turn" },
  ];

  // Offered only where it means something. In `auto` the classifier is already
  // in the chain and this question is here *because* it did not settle it, so a
  // row promising to hand the next one over would be promising what just
  // happened. And a session that cannot reach `auto` has nothing to hand over
  // to (§8.3.1).
  if (options.permission !== "auto" && options.modes.includes("auto")) {
    rows.push({
      choice: "auto",
      label: "allow, and let the classifier decide from here",
      ...(options.classifierProblem === undefined
        ? {}
        : { disabled: options.classifierProblem }),
    });
  }

  // No row enters `yolo`, and that is not an omission: a blanket approval one
  // keystroke away is `--yolo` arrived at by accident, and the flag exists so
  // that decision leaves a trace where it was made (§8.3.1).
  rows.push({ choice: "refuse", label: "refuse" });
  return rows;
}

/** Moves the cursor by one, wrapping, and never rests on a disabled row. */
export function moveChoice(
  rows: readonly ApprovalRow[],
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

/**
 * The row a keypress lands on, or nothing.
 *
 * Disabled rows answer `undefined` rather than the row itself: a card that
 * accepted a greyed-out option would be worse than one that never showed it,
 * because the person pressing has already read the reason it is greyed out.
 */
export function chooseRow(
  rows: readonly ApprovalRow[],
  index: number,
): ApprovalRow | undefined {
  const row = rows[index];
  return row === undefined || row.disabled !== undefined ? undefined : row;
}
