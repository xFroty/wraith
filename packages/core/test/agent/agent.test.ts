import { describe, expect, test } from "bun:test";
import { agentForModel, createAgent } from "../../src/agent/agent";
import { emptyToolRunner } from "../../src/agent/tools";
import type { ResolvedModel } from "../../src/providers/types";

/**
 * The agent is configuration, not behaviour — but its defaults decide whether
 * a run can loop forever, so they are worth pinning.
 */

const model = { modelId: "vendor/model" } as never;

describe("createAgent defaults", () => {
  test("caps the loop even when nothing is configured", () => {
    const agent = createAgent({ model, modelId: "vendor/model", providerName: "stub" });
    expect(agent.maxSteps).toBe(20);
    expect(agent.stopWhen({ step: 20, toolCalls: [], usage: {} })).toBe(true);
    expect(agent.stopWhen({ step: 19, toolCalls: [], usage: {} })).toBe(false);
  });

  test("has no tools and a silent logger until it is given them", () => {
    const agent = createAgent({ model, modelId: "vendor/model", providerName: "stub" });
    expect(agent.tools).toBe(emptyToolRunner);
    expect(() => agent.logger.info("nothing happens")).not.toThrow();
  });

  test("generates distinct run ids by default", () => {
    const agent = createAgent({ model, modelId: "vendor/model", providerName: "stub" });
    expect(agent.newId("run")).not.toBe(agent.newId("run"));
  });

  test("a custom stop condition replaces the step cap", () => {
    const agent = createAgent({
      model,
      modelId: "vendor/model",
      providerName: "stub",
      maxSteps: 50,
      stopWhen: () => true,
    });
    expect(agent.maxSteps).toBe(50);
    expect(agent.stopWhen({ step: 0, toolCalls: [], usage: {} })).toBe(true);
  });
});

describe("agentForModel", () => {
  test("carries the resolved model's identity and call settings", () => {
    const resolved: ResolvedModel = {
      ref: "careful",
      providerName: "openrouter",
      modelId: "vendor/big",
      model,
      settings: { reasoning: "high", temperature: 0.1 },
      info: null,
      requestFields: () => ({}),
    };

    const agent = agentForModel(resolved, { maxSteps: 5 });

    expect(agent.providerName).toBe("openrouter");
    expect(agent.modelId).toBe("vendor/big");
    expect(agent.settings).toEqual({ reasoning: "high", temperature: 0.1 });
    expect(agent.maxSteps).toBe(5);
  });
});
