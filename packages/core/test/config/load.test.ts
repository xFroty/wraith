import { describe, expect, test } from "bun:test";
import { isAgentError } from "../../src/errors";
import { type LoadConfigOptions, loadConfig, redactConfig } from "../../src/config/load";
import { maskSecret } from "../../src/config/schema";

/**
 * Precedence is the contract every host depends on, so each layer is proven
 * to beat the one below it — and only that one.
 */

function load(options: Partial<LoadConfigOptions> = {}) {
  return loadConfig({
    cwd: "/work/project",
    home: "/home/dev",
    platform: "linux",
    env: {},
    readFile: () => null,
    ...options,
  });
}

function fileAt(path: string, contents: unknown) {
  return (candidate: string) => (candidate === path ? JSON.stringify(contents) : null);
}

describe("loadConfig precedence", () => {
  test("falls back to schema defaults", () => {
    const { config, origins, configFile } = load();
    expect(config.limits.maxSteps).toBe(20);
    expect(config.permissions.mode).toBe("ask");
    expect(origins).toEqual(["defaults"]);
    expect(configFile).toBeNull();
  });

  test("ships one provider and no models — slugs are never hardcoded", () => {
    const { config } = load();
    expect(Object.keys(config.providers)).toEqual(["openrouter"]);
    expect(config.models).toEqual({});
    expect(config.defaultModel).toBeUndefined();
  });

  test("the project file beats the defaults", () => {
    const { config, configFile, origins } = load({
      readFile: fileAt("/work/project/agent.config.json", { limits: { maxSteps: 7 } }),
    });
    expect(config.limits.maxSteps).toBe(7);
    expect(configFile).toBe("/work/project/agent.config.json");
    expect(origins).toEqual(["defaults", "file"]);
  });

  test("the project file wins over the user file", () => {
    const { configFile } = load({
      readFile: (candidate) =>
        candidate === "/work/project/agent.config.json"
          ? JSON.stringify({ logLevel: "debug" })
          : JSON.stringify({ logLevel: "silent" }),
    });
    expect(configFile).toBe("/work/project/agent.config.json");
  });

  test("the user file is used when the project has none", () => {
    const { config, configFile } = load({
      readFile: fileAt("/home/dev/.config/agent/agent.config.json", { logLevel: "warn" }),
    });
    expect(config.logLevel).toBe("warn");
    expect(configFile).toBe("/home/dev/.config/agent/agent.config.json");
  });

  test("the environment beats the file", () => {
    const { config, origins } = load({
      readFile: fileAt("/work/project/agent.config.json", { limits: { maxSteps: 7 } }),
      env: { AGENT_MAX_STEPS: "3", AGENT_MODEL: "openrouter:vendor/model" },
    });
    expect(config.limits.maxSteps).toBe(3);
    expect(config.defaultModel).toBe("openrouter:vendor/model");
    expect(origins).toEqual(["defaults", "file", "env"]);
  });

  test("explicit overrides beat the environment", () => {
    const { config, origins } = load({
      env: { AGENT_MAX_STEPS: "3" },
      overrides: { limits: { maxSteps: 99 } },
    });
    expect(config.limits.maxSteps).toBe(99);
    expect(origins).toEqual(["defaults", "env", "overrides"]);
  });

  test("merging is deep — a sibling key survives an override", () => {
    const { config } = load({
      readFile: fileAt("/work/project/agent.config.json", {
        models: { fast: "openrouter:vendor/small", smart: "openrouter:vendor/big" },
      }),
      overrides: { models: { fast: "openrouter:vendor/tiny" } },
    });
    expect(config.models.fast?.model).toBe("openrouter:vendor/tiny");
    expect(config.models.smart?.model).toBe("openrouter:vendor/big");
  });

  test("arrays are replaced, not concatenated", () => {
    const { config } = load({
      readFile: fileAt("/work/project/agent.config.json", { tools: { deny: ["bash"] } }),
      overrides: { tools: { deny: ["write_file"] } },
    });
    expect(config.tools.deny).toEqual(["write_file"]);
  });
});

describe("model profiles", () => {
  test("a string profile is normalised to an object", () => {
    const { config } = load({
      overrides: { models: { quick: "openrouter:vendor/small" } },
    });
    expect(config.models.quick).toEqual({ model: "openrouter:vendor/small" });
  });

  test("per-model call settings survive parsing", () => {
    const { config } = load({
      overrides: {
        models: {
          careful: {
            model: "openrouter:vendor/big",
            reasoning: "xhigh",
            temperature: 0.2,
            maxOutputTokens: 8000,
            providerOptions: { openrouter: { transforms: ["middle-out"] } },
          },
        },
      },
    });
    expect(config.models.careful).toEqual({
      model: "openrouter:vendor/big",
      reasoning: "xhigh",
      temperature: 0.2,
      maxOutputTokens: 8000,
      providerOptions: { openrouter: { transforms: ["middle-out"] } },
    });
  });

  test("an unsupported reasoning effort is rejected", () => {
    try {
      load({ overrides: { models: { x: { model: "a:b", reasoning: "ludicrous" } } } as never });
      throw new Error("expected loadConfig to throw");
    } catch (error) {
      expect(isAgentError(error) && error.code).toBe("config/invalid");
    }
  });
});

describe("loadConfig failures", () => {
  test("malformed JSON reports config/unreadable with the path", () => {
    try {
      load({ readFile: () => "{ not json" });
      throw new Error("expected loadConfig to throw");
    } catch (error) {
      expect(isAgentError(error)).toBe(true);
      if (!isAgentError(error)) return;
      expect(error.code).toBe("config/unreadable");
      expect(error.details.path).toBe("/work/project/agent.config.json");
    }
  });

  test("a non-object config file is rejected", () => {
    try {
      load({ readFile: () => "[1, 2, 3]" });
      throw new Error("expected loadConfig to throw");
    } catch (error) {
      expect(isAgentError(error) && error.code).toBe("config/unreadable");
    }
  });

  test("a value that violates the schema reports config/invalid with the field", () => {
    try {
      load({ overrides: { permissions: { mode: "whatever" } } as never });
      throw new Error("expected loadConfig to throw");
    } catch (error) {
      expect(isAgentError(error)).toBe(true);
      if (!isAgentError(error)) return;
      expect(error.code).toBe("config/invalid");
      expect(JSON.stringify(error.details)).toContain("permissions.mode");
    }
  });

  test("a non-numeric numeric env var names the variable", () => {
    try {
      load({ env: { AGENT_MAX_STEPS: "many" } });
      throw new Error("expected loadConfig to throw");
    } catch (error) {
      expect(isAgentError(error)).toBe(true);
      if (!isAgentError(error)) return;
      expect(error.code).toBe("config/invalid");
      expect(error.details.variable).toBe("AGENT_MAX_STEPS");
    }
  });
});

describe("secret handling", () => {
  test("provider keys never enter the config from the environment", () => {
    const { config } = load({ env: { OPENROUTER_API_KEY: "sk-or-v1-secret-value" } });
    expect(JSON.stringify(config)).not.toContain("secret-value");
    expect(config.providers.openrouter?.apiKey).toBeUndefined();
  });

  test("redactConfig masks an inline key and leaves the rest intact", () => {
    const { config } = load({
      overrides: { providers: { openrouter: { type: "openrouter", apiKey: "sk-or-secret" } } },
    });
    const redacted = redactConfig(config);
    expect(redacted.providers.openrouter?.apiKey).toBe("***");
    expect(JSON.stringify(redacted)).not.toContain("sk-or-secret");
    expect(redacted.limits).toEqual(config.limits);
  });

  test("maskSecret never reveals the middle of a key", () => {
    expect(maskSecret(undefined)).toBe("(not set)");
    expect(maskSecret("")).toBe("(not set)");
    expect(maskSecret("short")).toBe("*****");
    expect(maskSecret("sk-or-v1-abcdefghij")).toBe("sk-o******ghij");
  });
});
