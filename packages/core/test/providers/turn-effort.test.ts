import { describe, expect, test } from "bun:test";
import type { ModelMessage } from "ai";
import {
  type ExplicitEffort,
  effortOf,
  planTurnEfforts,
  type Prompt,
  type PromptMessage,
  quickestEffort,
  stampEffort,
  TURN_OPTIONS_KEY,
} from "../../src/providers/turn-effort";

/**
 * L1 — effort per turn (§5.9.1). The render has to be a pure function of the
 * history: the prefix of every request must be the prefix of the next one, or
 * the change that was meant to keep the cache restarts it.
 */

const user = (text: string): PromptMessage => ({ role: "user", content: [{ type: "text", text }] });

const answer = (text: string, effort?: ExplicitEffort): PromptMessage => ({
  role: "assistant",
  content: [{ type: "text", text }],
  ...(effort === undefined ? {} : { providerOptions: { [TURN_OPTIONS_KEY]: { effort } } }),
});

const marker = (level: ExplicitEffort): PromptMessage => ({ role: "system", content: `effort:${level}` });

const system: PromptMessage = { role: "system", content: "you are an agent" };

const markers = (prompt: Prompt): string[] =>
  prompt.flatMap((message, index) =>
    message.role === "system" && message.content.startsWith("effort:")
      ? [`${String(index)}:${message.content.slice(7)}`]
      : [],
  );

describe("stamps", () => {
  test("only an answer carries the level it was produced at", () => {
    const stamped = stampEffort({ role: "assistant", content: "hi" }, "high");
    expect(effortOf(stamped)).toBe("high");
    expect(stampEffort({ role: "user", content: "hi" }, "high")).toEqual({ role: "user", content: "hi" });
  });

  test("no choice leaves the message as it was", () => {
    const message: ModelMessage = { role: "assistant", content: "hi" };
    expect(stampEffort(message, undefined)).toBe(message);
  });
});

describe("quickestEffort", () => {
  test("none where the model lists it", () => {
    expect(quickestEffort({ reasoningEfforts: ["none", "low", "high"] })).toBe("none");
  });

  /** GPT-6.1 Sol: no `none`, and a bare `none` got every first stage refused. */
  test("otherwise the lowest level it lists", () => {
    expect(quickestEffort({ reasoningEfforts: ["low", "medium", "high", "xhigh", "max"] })).toBe("low");
    expect(quickestEffort({ reasoningEfforts: ["high", "minimal"] })).toBe("minimal");
  });

  test("low when the catalog does not know, nothing when it says the model does not reason", () => {
    expect(quickestEffort(null)).toBe("low");
    expect(quickestEffort({ reasoningEfforts: ["max"] })).toBe("low");
    expect(quickestEffort({ reasoning: false })).toBeUndefined();
  });
});

describe("planTurnEfforts", () => {
  test("a conversation nobody set effort in stays untouched", () => {
    const prompt = [system, user("a"), answer("b"), user("c")];
    expect(planTurnEfforts(prompt, undefined, marker)).toEqual({ prompt, base: undefined });
  });

  test("the first explicit level becomes the request's, with no marker", () => {
    const plan = planTurnEfforts([system, user("a"), answer("b"), user("c")], "high", marker);
    expect(plan?.base).toBe("high");
    expect(markers(plan?.prompt ?? [])).toEqual([]);
  });

  test("a change goes just before the turn it applies to", () => {
    const plan = planTurnEfforts([system, user("a"), answer("b", "high"), user("c")], "low", marker);
    expect(plan?.base).toBe("high");
    expect(markers(plan?.prompt ?? [])).toEqual(["3:low"]);
  });

  test("every request's prefix is the prefix of the next one", () => {
    const history = [system, user("a"), answer("b", "high"), user("c"), answer("d", "low")];
    const before = planTurnEfforts([...history, user("e")], "low", marker)?.prompt ?? [];
    const after =
      planTurnEfforts([...history, user("e"), answer("f", "low"), user("g")], "high", marker)?.prompt ?? [];

    expect(after.slice(0, before.length)).toEqual(before);
    expect(markers(after)).toEqual(["3:low", "8:high"]);
  });

  test("the steps of one turn add nothing: the stamps agree with the level asked", () => {
    const prompt = [
      system,
      user("a"),
      answer("b", "high"),
      user("c"),
      answer("calling a tool", "low"),
      { role: "tool", content: [] } as PromptMessage,
    ];
    expect(markers(planTurnEfforts(prompt, "low", marker)?.prompt ?? [])).toEqual(["3:low"]);
  });

  test("a turn that never got an answer changes nothing", () => {
    const plan = planTurnEfforts(
      [system, user("a"), answer("b", "high"), user("cancelled"), user("c"), answer("d", "high"), user("e")],
      "high",
      marker,
    );
    expect(markers(plan?.prompt ?? [])).toEqual([]);
  });

  test("a return to the default cannot be said per turn, so the request says it", () => {
    expect(planTurnEfforts([system, user("a"), answer("b", "high"), user("c")], undefined, marker)).toBeUndefined();
    // and it stays that way: the history keeps the return
    expect(
      planTurnEfforts([system, user("a"), answer("b", "high"), user("c"), answer("d"), user("e")], "low", marker),
    ).toBeUndefined();
  });

  test("none goes by request, never per turn", () => {
    expect(planTurnEfforts([system, user("a")], "none", marker)).toBeUndefined();
  });
});
