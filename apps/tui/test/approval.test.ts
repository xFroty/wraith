import { describe, expect, test } from "bun:test";
import { approvalRows } from "../src/approval";

/** The card's rows, tested away from the card. Movement is in `select.test.ts`. */

describe("the rows a card offers", () => {
  test("start at allow-once and end at refuse", () => {
    const offered = approvalRows({ permission: "ask", modes: ["ask", "auto"] });

    expect(offered[0]?.value).toBe("once");
    expect(offered.at(-1)?.value).toBe("refuse");
  });

  test("never offer a way into yolo, even where yolo is reachable", () => {
    const offered = approvalRows({ permission: "ask", modes: ["ask", "auto", "yolo"] });

    expect(offered.map((row) => row.value)).not.toContain("yolo" as never);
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

    expect(offered[2]?.value).toBe("auto");
    expect(offered[2]?.disabled).toBe("model/unknown-alias");
  });
});
