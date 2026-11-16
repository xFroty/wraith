import { describe, expect, test } from "bun:test";
import type { LanguageModelMiddleware } from "ai";
import { openrouterEffort, withTurnUpdates } from "../../../src/providers/factories/openrouter";
import { TURN_EFFORT_MODELS, TURN_OPTIONS_KEY } from "../../../src/providers/turn-effort";

/**
 * L1 — effort on OpenRouter. The vendor's SDK never reads the
 * portable `reasoning`, so what reaches the request is decided here; the
 * end-to-end half, through the real SDK and a real body, is in `run.e2e`.
 */

type Transform = NonNullable<LanguageModelMiddleware["transformParams"]>;
type Params = Parameters<Transform>[0]["params"];

async function transform(perTurn: boolean, params: Partial<Params>): Promise<Params> {
  const middleware = openrouterEffort(perTurn);
  return (middleware.transformParams as Transform)({
    type: "stream",
    params: { prompt: [], ...params } as Params,
    model: {} as never,
  });
}

const user = (text: string) => ({ role: "user" as const, content: [{ type: "text" as const, text }] });
const answer = (text: string, effort: string) => ({
  role: "assistant" as const,
  content: [{ type: "text" as const, text }],
  providerOptions: { [TURN_OPTIONS_KEY]: { effort } },
});

describe("effort on OpenRouter", () => {
  test("the portable level lands where this vendor reads it", async () => {
    const params = await transform(false, { reasoning: "high" });
    expect(params.providerOptions?.["openrouter"]?.["reasoning"]).toEqual({ effort: "high" });
  });

  test("none too — the classifier's first stage depends on it", async () => {
    const params = await transform(false, { reasoning: "none" });
    expect(params.providerOptions?.["openrouter"]?.["reasoning"]).toEqual({ effort: "none" });
  });

  test("no choice sends nothing, and the provider decides", async () => {
    for (const reasoning of [undefined, "provider-default"] as const) {
      const params = await transform(false, reasoning === undefined ? {} : { reasoning });
      expect(params.providerOptions?.["openrouter"]).toBeUndefined();
    }
  });

  test("a profile's own reasoning wins whole, never merged", async () => {
    const own = { reasoning: { max_tokens: 2_000 }, usage: { include: true } };
    const params = await transform(false, { reasoning: "high", providerOptions: { openrouter: own } });
    expect(params.providerOptions?.["openrouter"]).toEqual(own);
  });

  test("other options of this vendor survive", async () => {
    const params = await transform(false, {
      reasoning: "low",
      providerOptions: { openrouter: { usage: { include: true } } },
    });
    expect(params.providerOptions?.["openrouter"]).toEqual({
      usage: { include: true },
      reasoning: { effort: "low" },
    });
  });

  test("a listed model keeps the session's first level and marks the change", async () => {
    const params = await transform(true, {
      reasoning: "low",
      prompt: [user("a"), answer("b", "high"), user("c")],
    });

    expect(params.providerOptions?.["openrouter"]?.["reasoning"]).toEqual({ effort: "high" });
    expect(params.prompt.map((message) => message.role)).toEqual(["user", "assistant", "system", "user"]);
  });

  test("max goes per turn like any other level", async () => {
    const params = await transform(true, {
      reasoning: "max",
      prompt: [user("a"), answer("b", "low"), user("c")],
    });

    expect(params.providerOptions?.["openrouter"]?.["reasoning"]).toEqual({ effort: "low" });
    expect(params.prompt[2]).toEqual({ role: "system", content: "\u0000turn-effort:max" });
  });

  test("a listed model that cannot say it per turn goes by request", async () => {
    const params = await transform(true, {
      reasoning: "none",
      prompt: [user("a"), answer("b", "high"), user("c")],
    });

    expect(params.providerOptions?.["openrouter"]?.["reasoning"]).toEqual({ effort: "none" });
    expect(params.prompt.map((message) => message.role)).toEqual(["user", "assistant", "user"]);
  });

  test("the list names models OpenRouter documents, in its own ids", () => {
    expect(TURN_EFFORT_MODELS.has("anthropic/claude-fable-5.1")).toBe(true);
    expect(TURN_EFFORT_MODELS.has("anthropic/claude-fable-5")).toBe(false);
  });
});

describe("the marker in the body", () => {
  test("becomes the documented configuration update", async () => {
    const params = await transform(true, {
      reasoning: "low",
      prompt: [user("a"), answer("b", "high"), user("c")],
    });
    const marker = params.prompt[2] as { content: string };
    const body = JSON.stringify({
      messages: [
        { role: "user", content: "a" },
        { role: "assistant", content: "b" },
        { role: "system", content: [{ type: "text", text: marker.content }] },
        { role: "user", content: "c" },
      ],
    });

    expect(JSON.parse(withTurnUpdates(body)).messages[2]).toEqual({
      role: "system",
      content: "",
      configuration_update: { reasoning: { effort: "low" } },
    });
  });

  test("a body without one is passed on as it came", () => {
    const body = JSON.stringify({ messages: [{ role: "system", content: "be brief" }] });
    expect(withTurnUpdates(body)).toBe(body);
  });
});
