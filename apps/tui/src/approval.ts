import type { ApprovalRequest } from "@wraith-ai/core";
import { standingGrant } from "./grant";
import type { SelectRow } from "./select";
import type { ApprovalMode } from "./state";

/**
 * What a permission card offers, as data — the card draws this list and `App`
 * acts on it, so it is computed once. Order runs least to most committing.
 * Moving between rows is `select.ts`.
 */

export type ApprovalChoice = "once" | "turn" | "always" | "auto" | "refuse";

export type ApprovalRow = SelectRow<ApprovalChoice>;

export interface ApprovalOptions {
  permission: ApprovalMode;
  /** Modes this session can reach at all (§8.3.1). */
  modes: readonly ApprovalMode[];
  /** Why there is no classifier, when auto is reachable and there is none. */
  classifierProblem?: string | undefined;
  /**
   * The open card's request, from which the standing-grant row is derived.
   *
   * Derived here rather than handed in, because both the card and the keyboard
   * build this list and a row computed on one side would be a row missing from
   * the other — which is the mistake the second call site makes eventually.
   */
  approval?: { request: ApprovalRequest } | undefined;
}

export function approvalRows(options: ApprovalOptions): ApprovalRow[] {
  const rows: ApprovalRow[] = [
    { value: "once", label: "allow once" },
    { value: "turn", label: "allow for the rest of this turn" },
  ];

  // Narrow but permanent, so it sits between the turn-shaped answers and the
  // one that hands the whole session over. It is also the only row that writes
  // to a file, which is why it names what it writes rather than saying "always"
  // and leaving the reader to guess the shape of it. Absent when no honest
  // standing answer exists (`grant.ts`): an offer to stop asking that would not
  // stop the asking is worse than no offer.
  const grant =
    options.approval === undefined ? undefined : standingGrant(options.approval.request);
  if (grant !== undefined) rows.push({ value: "always", label: grant.label });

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
