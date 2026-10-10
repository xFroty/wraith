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
  /** Modes this session can reach at all. */
  modes: readonly ApprovalMode[];
  /** Why there is no classifier, when auto is reachable and there is none. */
  classifierProblem?: string | undefined;
  /**
   * The open card's request, from which the standing-grant row is derived. It
   * is derived here so the card and the keyboard list the same rows.
   */
  approval?: { request: ApprovalRequest } | undefined;
}

export function approvalRows(options: ApprovalOptions): ApprovalRow[] {
  const rows: ApprovalRow[] = [
    { value: "once", label: "allow once" },
    { value: "turn", label: "allow for the rest of this turn" },
  ];

  // It is the only row that writes to a file, which is why it names what it
  // writes rather than saying "always" and leaving the reader to guess the
  // shape of it. Absent when no honest standing answer exists (`grant.ts`):
  // an offer that would not stop the asking is not made.
  const grant =
    options.approval === undefined ? undefined : standingGrant(options.approval.request);
  if (grant !== undefined) rows.push({ value: "always", label: grant.label });

  // Not offered in `auto`, where the classifier is already in the chain, nor
  // when `auto` is unreachable: a row offering to hand over would promise what
  // just happened.
  if (options.permission !== "auto" && options.modes.includes("auto")) {
    rows.push({
      value: "auto",
      label: "allow, and let the classifier decide from here",
      ...(options.classifierProblem === undefined
        ? {}
        : { disabled: options.classifierProblem }),
    });
  }

  // No row enters `yolo`: a blanket approval one keystroke away is `--yolo`
  // arrived at by accident. The flag exists so the decision leaves a trace
  // where it was made.
  rows.push({ value: "refuse", label: "refuse" });
  return rows;
}
