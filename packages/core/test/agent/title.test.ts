import { describe, expect, test } from "bun:test";
import { scriptedAnswers, scriptedSummary } from "@wraith-ai/testing";
import { userMessage } from "../../src/agent/messages";
import { cleanTitle, createTitler } from "../../src/agent/title";

/**
 * L1 — the model that names a session (§5.7).
 *
 * Every assertion here is about the same rule: this only ever improves on the
 * title the log fold already derived, so every way it can go wrong has to end
 * in `undefined`. A titler that threw, or that returned a model's apology as a
 * session name, would make sessions worse than having no titler at all.
 */

const exchange = [userMessage("add a --dry-run flag"), { role: "assistant" as const, content: "ok" }];

describe("cleanTitle", () => {
  test("keeps a plain answer", () => {
    expect(cleanTitle("Add a --dry-run flag to the build script")).toBe(
      "Add a --dry-run flag to the build script",
    );
  });

  test("strips the decoration models add", () => {
    expect(cleanTitle('"Fix the ripgrep fallback"')).toBe("Fix the ripgrep fallback");
    expect(cleanTitle("Title: Fix the ripgrep fallback")).toBe("Fix the ripgrep fallback");
    expect(cleanTitle("`Fix the ripgrep fallback`")).toBe("Fix the ripgrep fallback");
    expect(cleanTitle("Fix the ripgrep fallback.")).toBe("Fix the ripgrep fallback");
  });

  test("takes the first line when the model explains itself", () => {
    expect(cleanTitle("Rename the config loader\n\nI chose this because…")).toBe(
      "Rename the config loader",
    );
  });

  /**
   * The model's own way of saying it cannot tell. Accepting it would put the
   * word "unknown" in a session picker, which is worse than the first line of
   * the prompt it would have replaced.
   */
  test("refuses the answer that means no answer", () => {
    expect(cleanTitle("unknown")).toBeUndefined();
    expect(cleanTitle("Unknown.")).toBeUndefined();
    expect(cleanTitle("")).toBeUndefined();
    expect(cleanTitle("   \n  ")).toBeUndefined();
  });

  test("truncates a model that ignored the length", () => {
    const long = cleanTitle("x".repeat(300));
    expect(long).toHaveLength(80);
    expect(long?.endsWith("…")).toBe(true);
  });
});

describe("createTitler", () => {
  test("returns the title and what asking cost", async () => {
    const scripted = scriptedSummary("Add a --dry-run flag to the build script", {
      inputTokens: 120,
      outputTokens: 9,
    });
    const titler = createTitler({
      model: scripted.model as never,
      // A dollar per million either way, so the arithmetic is readable.
      pricing: { input: 1, output: 1 },
    });

    const suggestion = await titler.suggest(exchange);

    expect(suggestion?.title).toBe("Add a --dry-run flag to the build script");
    expect(suggestion?.usage.inputTokens).toBe(120);
    // Priced with the titler's own rates, not the conversation's — a cheap
    // model billed at the run's rate is invisible to every test (§5.16).
    expect(suggestion?.usage.costMicros).toBe(129);
  });

  test("sees the exchange it is naming", async () => {
    const scripted = scriptedSummary("Something");
    await createTitler({ model: scripted.model as never }).suggest(exchange);
    expect(JSON.stringify(scripted.calls[0])).toContain("add a --dry-run flag");
  });

  test("says nothing when the model says nothing usable", async () => {
    const scripted = scriptedSummary("   ");
    expect(await createTitler({ model: scripted.model as never }).suggest(exchange)).toBeUndefined();
  });

  /**
   * The one that matters most: a provider that is down must cost the session
   * its title and nothing else. Throwing here would take down the turn this
   * was meant to decorate.
   */
  test("says nothing when the provider fails", async () => {
    const scripted = scriptedAnswers([{ error: new Error("provider is down") }]);
    expect(await createTitler({ model: scripted.model as never }).suggest(exchange)).toBeUndefined();
  });

  test("does not call the model for an empty exchange", async () => {
    const scripted = scriptedSummary("Something");
    expect(await createTitler({ model: scripted.model as never }).suggest([])).toBeUndefined();
    expect(scripted.calls).toHaveLength(0);
  });
});
