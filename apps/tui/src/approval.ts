import type { SelectRow } from "./select";
import type { ApprovalMode } from "./state";

/**
 * What a permission card offers, as data — the card draws this list and `App`
 * acts on it, so it is computed once. Order runs least to most committing.
 * Moving between rows is `select.ts`.
 */

export type ApprovalChoice = "once" | "turn" | "auto" | "refuse";

export type ApprovalRow = SelectRow<ApprovalChoice>;

export interface ApprovalOptions {
  permission: ApprovalMode;
  /** Modes this session can reach at all (§8.3.1). */
  modes: readonly ApprovalMode[];
  /** Why there is no classifier, when auto is reachable and there is none. */
  classifierProblem?: string | undefined;
}

export function approvalRows(options: ApprovalOptions): ApprovalRow[] {
  const rows: ApprovalRow[] = [
    { value: "once", label: "allow once" },
    { value: "turn", label: "allow for the rest of this turn" },
  ];

  // Offered only where it means something. In `auto` the classifier is already
  // in the chain and this question is here *because* it did not settle it, so a
  // row promising to hand the next one over would be promising what just
  // happened. And a session that cannot reach `auto` has nothing to hand over
  // to (§8.3.1).
  if (options.permission !== "auto" && options.modes.includes("auto")) {
    rows.push({
      value: "auto",
      label: "allow, and let the classifier decide from here",
      ...(options.classifierProblem === undefined
        ? {}
        : { disabled: options.classifierProblem }),
    });
  }

  // No row enters `yolo`, and that is not an omission: a blanket approval one
  // keystroke away is `--yolo` arrived at by accident, and the flag exists so
  // that decision leaves a trace where it was made (§8.3.1).
  rows.push({ value: "refuse", label: "refuse" });
  return rows;
}
