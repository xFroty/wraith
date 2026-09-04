import { describe, expect, test } from "bun:test";
import { approvalRows, chooseRow, moveChoice, type ApprovalRow } from "../src/approval";

/**
 * The card's rows, tested away from the card.
 *
 * Two consumers read this list — the component draws it, `App` acts on it — so
 * the interesting failures are the ones where those two disagree about which
 * row is which. That is arithmetic, and arithmetic is cheaper to hold here than
 * through a rendered frame.
 */

const rows: readonly ApprovalRow[] = [
  { choice: "once", label: "one" },
  { choice: "turn", label: "two" },
  { choice: "auto", label: "three", disabled: "no classifier" },
  { choice: "refuse", label: "four" },
];

describe("the rows a card offers", () => {
  test("start at allow-once and end at refuse", () => {
    const offered = approvalRows({ permission: "ask", modes: ["ask", "auto"] });

    expect(offered[0]?.choice).toBe("once");
    expect(offered.at(-1)?.choice).toBe("refuse");
  });

  test("never offer a way into yolo, even where yolo is reachable", () => {
    const offered = approvalRows({ permission: "ask", modes: ["ask", "auto", "yolo"] });

    expect(offered.map((row) => row.choice)).not.toContain("yolo" as never);
    expect(offered).toHaveLength(4);
  });

  test("drop the classifier row where there is nothing to hand over to", () => {
    expect(approvalRows({ permission: "yolo", modes: ["yolo"] })).toHaveLength(3);
    // In auto it would promise what has just demonstrably not happened.
    expect(approvalRows({ permission: "auto", modes: ["ask", "auto"] })).toHaveLength(3);
  });

  test("keep the classifier row, disabled, when one could not be composed", () => {
    const offered = approvalRows({
      permission: "ask",
      modes: ["ask", "auto"],
      classifierProblem: "model/unknown-alias",
    });

    expect(offered[2]?.choice).toBe("auto");
    expect(offered[2]?.disabled).toBe("model/unknown-alias");
  });
});

describe("moving between rows", () => {
  test("wraps in both directions", () => {
    expect(moveChoice(rows, 0, -1)).toBe(3);
    expect(moveChoice(rows, 3, 1)).toBe(0);
  });

  test("steps over a disabled row rather than resting on it", () => {
    expect(moveChoice(rows, 1, 1)).toBe(3);
    expect(moveChoice(rows, 3, -1)).toBe(1);
  });

  test("stays put when every other row is unavailable", () => {
    const only: readonly ApprovalRow[] = [
      { choice: "once", label: "one" },
      { choice: "auto", label: "two", disabled: "why" },
    ];

    expect(moveChoice(only, 0, 1)).toBe(0);
  });
});

describe("choosing a row", () => {
  test("answers nothing for a disabled row", () => {
    expect(chooseRow(rows, 2)).toBeUndefined();
  });

  test("answers nothing for a number nobody drew", () => {
    expect(chooseRow(rows, 8)).toBeUndefined();
  });

  test("answers the row for anything else", () => {
    expect(chooseRow(rows, 1)?.choice).toBe("turn");
  });
});
