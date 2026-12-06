import { describe, expect, test } from "bun:test";
import { createAgent } from "../../src/agent/agent";
import { emptyToolRunner } from "../../src/agent/tools";
import type { Model } from "../../src/providers/model";

/**
 * The agent is configuration, not behaviour — but its defaults decide whether
 * a run can loop forever, so they are worth pinning.
 */

const languageModel = { provider: "stub.chat", modelId: "vendor/model" } as never;

function model(overrides: Partial<Model> = {}): Model {
  return {
    ref: "careful",
    providerName: "openrouter",
    modelId: "vendor/big",
    languageModel,
    settings: { reasoning: "high", temperature: 0.1 },
    info: null,
    pricing: { input: 3, output: 15 },
    contextLimit: 200_000,
    requestFields: () => ({}),
    ...overrides,
  };
}

describe("createAgent defaults", () => {
  test("caps the loop even when nothing is configured", () => {
    const agent = createAgent({ model: languageModel });
    expect(agent.maxSteps).toBe(100);
    expect(agent.stopWhen({ step: 100, toolCalls: [], usage: {} })).toBe(true);
    expect(agent.stopWhen({ step: 99, toolCalls: [], usage: {} })).toBe(false);
  });

  // A config that names no limit hands its absence straight through.
  test("an undefined limit is the default, not a loop without one", () => {
    const agent = createAgent({ model: languageModel, maxSteps: undefined });
    expect(agent.maxSteps).toBe(100);
  });

  test("has no tools and a silent logger until it is given them", () => {
    const agent = createAgent({ model: languageModel });
    expect(agent.tools).toBe(emptyToolRunner);
    expect(() => agent.logger.info("nothing happens")).not.toThrow();
  });

  test("generates distinct run ids by default", () => {
    const agent = createAgent({ model: languageModel });
    expect(agent.newId("run")).not.toBe(agent.newId("run"));
  });

  test("a custom stop condition replaces the step cap", () => {
    const agent = createAgent({ model: languageModel, maxSteps: 50, stopWhen: () => true });
    expect(agent.maxSteps).toBe(50);
    expect(agent.stopWhen({ step: 0, toolCalls: [], usage: {} })).toBe(true);
  });
});

describe("the model an agent runs on", () => {
  test("a bare SDK model brings its own ids and nothing else", () => {
    const agent = createAgent({ model: languageModel });

    expect(agent.model.providerName).toBe("stub.chat");
    expect(agent.model.modelId).toBe("vendor/model");
    // No reference: a resumed session must not ask a registry for a name it never had.
    expect(agent.model.ref).toBeUndefined();
    expect(agent.model.requestFields("session-1")).toEqual({});
    expect(agent.model.pricing).toBeUndefined();
    expect(agent.model.contextLimit).toBeUndefined();
  });

  test("a model brings its identity, settings, prices and window", () => {
    const agent = createAgent({ model: model() });

    expect(agent.model.ref).toBe("careful");
    expect(agent.model.providerName).toBe("openrouter");
    expect(agent.model.settings).toEqual({ reasoning: "high", temperature: 0.1 });
    expect(agent.model.pricing).toEqual({ input: 3, output: 15 });
    expect(agent.model.contextLimit).toBe(200_000);
  });

  test("an agent remade with another model takes that model's prices and window", () => {
    const first = createAgent({ model: model() });
    const small = model({ modelId: "vendor/small", pricing: { input: 1, output: 2 }, contextLimit: 32_000 });

    // How a host switches models between turns: everything else is kept.
    const next = createAgent({ ...first, model: small });

    expect(next.model.pricing).toEqual({ input: 1, output: 2 });
    expect(next.model.contextLimit).toBe(32_000);
    expect(Object.keys(next)).not.toContain("pricing");
    expect(Object.keys(next)).not.toContain("contextLimit");
  });
});
