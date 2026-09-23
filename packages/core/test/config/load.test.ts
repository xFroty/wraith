import { describe, expect, test } from "bun:test";
import { isAgentError } from "../../src/errors";
import { type LoadConfigOptions, loadConfig, redactConfig } from "../../src/config/load";
import { INHERIT_MODEL, maskSecret } from "../../src/config/schema";

/**
 * Precedence is the contract every host depends on, so each layer is proven
 * to beat the one below it — and only that one.
 */

const USER = "/home/dev/.wraith/config.json";
const PROJECT = "/work/project/.wraith/config.json";
const LOCAL = "/work/project/.wraith/config.local.json";

function load(options: Partial<LoadConfigOptions> = {}) {
  return loadConfig({
    cwd: "/work/project",
    home: "/home/dev",
    platform: "linux",
    env: {},
    readFile: () => null,
    // Without a probe the loader would stat the real disk from a unit test.
    hasProjectDir: () => false,
    ...options,
  });
}

function files(contents: Record<string, unknown>) {
  return (candidate: string) =>
    candidate in contents ? JSON.stringify(contents[candidate]) : null;
}

describe("loadConfig precedence", () => {
  test("falls back to schema defaults", () => {
    const { config, origins, configFiles } = load();
    expect(config.limits.maxSteps).toBe(20);
    expect(config.permissions.mode).toBe("ask");
    expect(origins).toEqual(["defaults"]);
    expect(configFiles).toEqual([]);
  });

  test("compaction and the capability catalog are on by default", () => {
    const { config } = load();
    expect(config.session.store).toBe("file");
    // `model` is spelled out rather than left absent so it renders in
    // `config show`: a knob nobody can see is a knob nobody changes.
    expect(config.compaction).toEqual({
      enabled: true,
      model: INHERIT_MODEL,
      keepLastTurns: 2,
      bufferTokens: 20_000,
      summaryMaxTokens: 4_096,
    });
    expect(config.capabilities).toEqual({ source: "models.dev", ttlHours: 24 });
  });

  test("the front end's block is spelled out, so config show can render it", () => {
    const { config } = load();
    expect(config.tui).toEqual({
      mode: "fullscreen",
      mouse: true,
      scrollSpeed: 3,
      suspendOnEdit: "auto",
      copyOnSelect: true,
    });
  });

  test("copying on select can be switched off without touching the mouse", () => {
    const { config } = load({ overrides: { tui: { copyOnSelect: false } } });
    expect(config.tui.copyOnSelect).toBe(false);
    expect(config.tui.mouse).toBe(true);
  });

  test("a closed network can switch the catalog off and keep everything else", () => {
    const { config } = load({
      overrides: { capabilities: { source: "off" }, compaction: { model: "cheap" } },
    });
    expect(config.capabilities.source).toBe("off");
    expect(config.capabilities.ttlHours).toBe(24);
    expect(config.compaction.model).toBe("cheap");
    expect(config.compaction.enabled).toBe(true);
  });

  test("ships one provider and no models — slugs are never hardcoded", () => {
    const { config } = load();
    expect(Object.keys(config.providers)).toEqual(["openrouter"]);
    expect(config.models).toEqual({});
    expect(config.defaultModel).toBeUndefined();
  });

  test("applies all three files, lowest to highest", () => {
    const { config, origins, configFiles } = load({
      readFile: files({
        [USER]: { logLevel: "warn", limits: { maxSteps: 5 } },
        [PROJECT]: { limits: { maxSteps: 10 } },
        [LOCAL]: { limits: { maxSteps: 99 } },
      }),
    });

    expect(config.limits.maxSteps).toBe(99);
    expect(config.logLevel).toBe("warn");
    expect(origins).toEqual(["defaults", "user", "project", "local"]);
    expect(configFiles).toEqual([USER, PROJECT, LOCAL]);
  });

  test("the project file beats the user file", () => {
    const { config } = load({
      readFile: files({ [USER]: { logLevel: "silent" }, [PROJECT]: { logLevel: "debug" } }),
    });
    expect(config.logLevel).toBe("debug");
  });

  test("personal overrides beat the shared project file", () => {
    const { config } = load({
      readFile: files({
        [PROJECT]: { defaultModel: "openrouter:team/model" },
        [LOCAL]: { defaultModel: "ollama:my-local" },
      }),
    });
    expect(config.defaultModel).toBe("ollama:my-local");
  });

  test("the environment beats every file", () => {
    const { config, origins } = load({
      readFile: files({ [LOCAL]: { limits: { maxSteps: 7 } } }),
      env: { WRAITH_MAX_STEPS: "3", WRAITH_MODEL: "openrouter:vendor/model" },
    });
    expect(config.limits.maxSteps).toBe(3);
    expect(config.defaultModel).toBe("openrouter:vendor/model");
    expect(origins).toEqual(["defaults", "local", "env"]);
  });

  test("explicit overrides beat the environment", () => {
    const { config, origins } = load({
      env: { WRAITH_MAX_STEPS: "3" },
      overrides: { limits: { maxSteps: 99 } },
    });
    expect(config.limits.maxSteps).toBe(99);
    expect(origins).toEqual(["defaults", "env", "overrides"]);
  });

  test("merging is deep — a sibling key survives an override", () => {
    const { config } = load({
      readFile: files({
        [PROJECT]: {
          models: { fast: "openrouter:vendor/small", smart: "openrouter:vendor/big" },
        },
      }),
      overrides: { models: { fast: "openrouter:vendor/tiny" } },
    });
    expect(config.models.fast?.model).toBe("openrouter:vendor/tiny");
    expect(config.models.smart?.model).toBe("openrouter:vendor/big");
  });

  test("arrays are replaced, not concatenated", () => {
    const { config } = load({
      readFile: files({ [PROJECT]: { tools: { deny: ["bash"] } } }),
      overrides: { tools: { deny: ["write_file"] } },
    });
    expect(config.tools.deny).toEqual(["write_file"]);
  });
});

describe("model profiles", () => {
  test("a string profile is normalised to an object", () => {
    const { config } = load({ overrides: { models: { quick: "openrouter:vendor/small" } } });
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

describe("credentials.json", () => {
  const CREDENTIALS = "/home/dev/.wraith/credentials.json";

  test("supplies a key for a provider the config already declares", () => {
    const { config, origins, credentialProviders } = load({
      readFile: files({
        [PROJECT]: { providers: { openrouter: { type: "openrouter" } } },
        [CREDENTIALS]: { openrouter: { apiKey: "sk-from-file" } },
      }),
    });
    expect(config.providers.openrouter?.apiKey).toBe("sk-from-file");
    expect(credentialProviders).toEqual(["openrouter"]);
    expect(origins).toContain("credentials");
  });

  test("reaches the provider the schema defaults in, not only declared ones", () => {
    // The first run after `key set` has no config file at all. If the layer
    // only touched providers written down by hand, that run would store the
    // key and then ignore it — with nothing on screen to say so.
    const { config } = load({
      readFile: files({ [CREDENTIALS]: { openrouter: { apiKey: "sk-fresh-install" } } }),
    });
    expect(config.providers.openrouter?.apiKey).toBe("sk-fresh-install");
  });

  test("beats a key written into a config file, being the personal one", () => {
    const { config } = load({
      readFile: files({
        [PROJECT]: { providers: { openrouter: { type: "openrouter", apiKey: "team-key" } } },
        [CREDENTIALS]: { openrouter: { apiKey: "my-key" } },
      }),
    });
    expect(config.providers.openrouter?.apiKey).toBe("my-key");
  });

  test("a key for an unconfigured provider is reported, not silently dropped", () => {
    const { config, credentialProviders, strandedCredentials } = load({
      readFile: files({ [CREDENTIALS]: { nowhere: { apiKey: "orphan" } } }),
    });
    expect(config.providers.nowhere).toBeUndefined();
    expect(credentialProviders).toEqual([]);
    expect(strandedCredentials).toEqual(["nowhere"]);
  });

  /**
   * Unknown fields are dropped rather than rejected, so a newer file stays
   * readable by an older binary — this file will grow fields (expiry, token
   * type) long before every installation updates. What must not happen is a
   * field here reaching the configuration: this is a secrets file, and a
   * permission mode arriving through it would bypass every layer above.
   */
  test("settings written into it do not reach the configuration", () => {
    const { config } = load({
      readFile: files({
        [CREDENTIALS]: { openrouter: { apiKey: "k", permissions: { mode: "yolo" } } },
      }),
    });
    expect(config.permissions.mode).toBe("ask");
    expect(config.providers.openrouter?.apiKey).toBe("k");
  });

  test("an entry without a key is rejected, rather than storing an empty one", () => {
    try {
      load({ readFile: files({ [CREDENTIALS]: { openrouter: { apiKey: "" } } }) });
      throw new Error("expected loadConfig to throw");
    } catch (error) {
      expect(isAgentError(error) && error.code).toBe("config/invalid");
    }
  });

  test("the rejection message never quotes the key it rejected", () => {
    try {
      load({ readFile: files({ [CREDENTIALS]: { openrouter: { token: "sk-secret-value" } } }) });
      throw new Error("expected loadConfig to throw");
    } catch (error) {
      expect(isAgentError(error)).toBe(true);
      if (!isAgentError(error)) return;
      expect(`${error.message}${JSON.stringify(error.details)}`).not.toContain("sk-secret-value");
    }
  });

  test("absent file changes nothing", () => {
    const { origins, credentialProviders, strandedCredentials } = load();
    expect(origins).not.toContain("credentials");
    expect(credentialProviders).toEqual([]);
    expect(strandedCredentials).toEqual([]);
  });

  test("redactConfig still masks a key that arrived this way", () => {
    const { config } = load({
      readFile: files({ [CREDENTIALS]: { openrouter: { apiKey: "sk-from-file" } } }),
    });
    expect(JSON.stringify(redactConfig(config))).not.toContain("sk-from-file");
  });
});

/**
 * The rule is narrow: recognise the name, never read the value. A false
 * positive is a warning nobody can act on; a false negative is a key sitting
 * inside the workspace with nothing saying so (§5.14).
 */
describe("keys declared by a .env inside the project", () => {
  const ENV_FILE = "/work/project/.env";

  const withEnvFile = (contents: string) =>
    load({ readFile: (candidate) => (candidate === ENV_FILE ? contents : null) });

  test("a plain declaration is reported", () => {
    expect(withEnvFile("OPENROUTER_API_KEY=sk-secret\n").workspaceEnvKeys).toEqual([
      "OPENROUTER_API_KEY",
    ]);
  });

  test("so is one written with export, or indented", () => {
    expect(withEnvFile("  export OPENROUTER_API_KEY=sk-secret\n").workspaceEnvKeys).toEqual([
      "OPENROUTER_API_KEY",
    ]);
  });

  test("the name inside a comment or somebody's value does not count", () => {
    const contents = "# set OPENROUTER_API_KEY=\nNOTE=see OPENROUTER_API_KEY=x\n";
    expect(withEnvFile(contents).workspaceEnvKeys).toEqual([]);
  });

  test("a longer variable that merely starts the same does not count", () => {
    expect(withEnvFile("OPENROUTER_API_KEY_OLD=sk-secret\n").workspaceEnvKeys).toEqual([]);
  });

  test("a custom apiKeyEnv is the name looked for", () => {
    const { workspaceEnvKeys } = load({
      readFile: (candidate) => {
        if (candidate === PROJECT) {
          return JSON.stringify({
            providers: { openrouter: { type: "openrouter", apiKeyEnv: "MY_TOKEN" } },
          });
        }
        return candidate === ENV_FILE ? "MY_TOKEN=sk-secret\n" : null;
      },
    });
    expect(workspaceEnvKeys).toEqual(["MY_TOKEN"]);
  });

  test("no .env at all reports nothing", () => {
    expect(load().workspaceEnvKeys).toEqual([]);
  });
});

describe("loadConfig failures", () => {
  test("malformed JSON reports config/unreadable with the path", () => {
    try {
      load({ readFile: (candidate) => (candidate === PROJECT ? "{ not json" : null) });
      throw new Error("expected loadConfig to throw");
    } catch (error) {
      expect(isAgentError(error)).toBe(true);
      if (!isAgentError(error)) return;
      expect(error.code).toBe("config/unreadable");
      expect(error.details.path).toBe(PROJECT);
    }
  });

  test("a file saved with a byte order mark still parses", () => {
    const { config } = load({
      readFile: (candidate) =>
        candidate === PROJECT ? `﻿${JSON.stringify({ logLevel: "debug" })}` : null,
    });
    expect(config.logLevel).toBe("debug");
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
      load({ env: { WRAITH_MAX_STEPS: "many" } });
      throw new Error("expected loadConfig to throw");
    } catch (error) {
      expect(isAgentError(error)).toBe(true);
      if (!isAgentError(error)) return;
      expect(error.code).toBe("config/invalid");
      expect(error.details.variable).toBe("WRAITH_MAX_STEPS");
    }
  });

  test("the cache can be switched off and re-timed from the environment", () => {
    expect(load({ env: { WRAITH_CACHE: "off", WRAITH_CACHE_TTL: "5m" } }).config.cache).toEqual({
      enabled: false,
      ttl: "5m",
    });
    expect(load({ env: { WRAITH_CACHE: "1" } }).config.cache.enabled).toBe(true);
    expect(load({}).config.cache).toEqual({ enabled: true, ttl: "1h" });
  });

  test("a cache flag that is neither true nor false names the variable", () => {
    try {
      load({ env: { WRAITH_CACHE: "sometimes" } });
      throw new Error("expected loadConfig to throw");
    } catch (error) {
      expect(isAgentError(error)).toBe(true);
      if (!isAgentError(error)) return;
      expect(error.code).toBe("config/invalid");
      expect(error.details.variable).toBe("WRAITH_CACHE");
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
