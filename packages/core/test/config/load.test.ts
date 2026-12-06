import { describe, expect, test } from "bun:test";
import { z } from "zod";
import { isAgentError } from "../../src/errors";
import {
  type LoadConfigOptions,
  inspectProject,
  loadConfig,
  redactConfig,
} from "../../src/config/load";
import { INHERIT_MODEL, maskSecret } from "../../src/config/schema";

/**
 * Precedence is the contract every host depends on, so each layer is proven
 * to beat the one below it — and only that one.
 */

const USER = "/home/dev/.wraith/config.json";
const PROJECT = "/work/project/.wraith/config.json";
const LOCAL = "/work/project/.wraith/config.local.json";
const PROMPT = "/work/project/.wraith/prompt.md";

function load(options: Partial<LoadConfigOptions> = {}) {
  return loadConfig({
    // The precedence tests are about layers, so the project's files are let in.
    project: "trusted",
    cwd: "/work/project",
    home: "/home/dev",
    platform: "linux",
    env: {},
    readFile: () => null,
    // Without a probe the loader would stat the real disk from a unit test.
    hasProjectDir: () => false,
    entryKind: () => undefined,
    ...options,
  });
}

function files(contents: Record<string, unknown>) {
  return (candidate: string) =>
    candidate in contents ? JSON.stringify(contents[candidate]) : null;
}

/**
 * A host's own settings, in the same files as the core's. Unknown
 * keys are stripped, so without this a host's setting is written and never
 * read back; with it the core validates what it never reads.
 */
describe("a host's own settings", () => {
  const host = z.object({
    ui: z.object({ wide: z.boolean().default(false), rows: z.number().int().default(3) }).prefault({}),
    nickname: z.string().optional(),
  });
  const base = {
    project: "trusted" as const,
    cwd: "/work/project",
    home: "/home/dev",
    platform: "linux",
    env: {},
    hasProjectDir: () => false,
    entryKind: () => undefined,
  };
  const fails = (run: () => unknown): unknown => {
    try {
      run();
      return undefined;
    } catch (error) {
      return error;
    }
  };

  test("are read from the same files, validated and defaulted with the core's", () => {
    const { config } = loadConfig({
      ...base,
      extend: host,
      readFile: files({ [USER]: { ui: { wide: true }, limits: { maxSteps: 7 } } }),
    });

    expect(config.ui).toEqual({ wide: true, rows: 3 });
    expect(config.nickname).toBeUndefined();
    expect(config.limits.maxSteps).toBe(7);
  });

  test("are spelled out when no file mentions them", () => {
    const { config } = loadConfig({ ...base, extend: host, readFile: () => null });
    expect(config.ui).toEqual({ wide: false, rows: 3 });
  });

  test("take overrides like any other setting", () => {
    const { config } = loadConfig({
      ...base,
      extend: host,
      readFile: () => null,
      overrides: { ui: { rows: 9 }, limits: { maxSteps: 2 } },
    });
    expect(config.ui.rows).toBe(9);
    expect(config.limits.maxSteps).toBe(2);
  });

  test("a bad value is refused with its path, as a core setting would be", () => {
    const error = fails(() =>
      loadConfig({ ...base, extend: host, readFile: files({ [USER]: { ui: { rows: "many" } } }) }),
    );

    expect(isAgentError(error) && error.code).toBe("config/invalid");
    expect(isAgentError(error) && error.message).toContain("ui.rows");
  });

  /** The reason the extension exists: this is what happened to every host's setting before it. */
  test("without the extension the key is dropped, and said to be", () => {
    const { config, ignored } = load({ readFile: files({ [USER]: { ui: { wide: true } } }) });
    expect("ui" in config).toBe(false);
    expect(ignored).toEqual([{ source: USER, setting: "ui", reason: "no such setting; misspelled, or another program's" }]);
  });

  /** Stripped, a misspelled key was a setting that did nothing and looked fine. */
  test("a key no schema declares is reported with its file and path, at any depth", () => {
    const { config, ignored } = loadConfig({
      ...base,
      project: "trusted",
      extend: host,
      readFile: files({
        [USER]: { ui: { wide: true, wdie: true }, compaction: { summaryMaxToken: 9 } },
        [PROJECT]: { limit: { maxSteps: 3 }, providers: { local: { type: "openai-compatible", baseURL: "http://localhost:1", modle: "x" } } },
      }),
    });

    expect(config.ui.wide).toBe(true);
    expect(ignored.map((item) => `${item.source}: ${item.setting}`)).toEqual([
      `${USER}: ui.wdie`,
      `${USER}: compaction.summaryMaxToken`,
      `${PROJECT}: limit`,
      `${PROJECT}: providers.local.modle`,
    ]);
  });

  /** A host's `permissions` would be a second policy, so it adds keys and replaces none. */
  test("cannot redefine a setting of the core's", () => {
    const error = fails(() =>
      loadConfig({ ...base, extend: z.object({ permissions: z.string() }), readFile: () => null }),
    );

    expect(isAgentError(error) && error.code).toBe("config/invalid");
    expect(isAgentError(error) && error.details).toEqual({ keys: ["permissions"] });
  });
});

describe("loadConfig precedence", () => {
  test("falls back to schema defaults", () => {
    const { config, origins, configFiles } = load();
    // Absent, so each host applies its own: the loop's 100, a preset's 200.
    expect(config.limits.maxSteps).toBeUndefined();
    expect(config.permissions.mode).toBe("ask");
    expect(origins).toEqual(["defaults"]);
    expect(configFiles).toEqual([]);
  });

  /** On, and written out: it sends queries to a third party, so it has to be visible. */
  test("web search is on by default, and a config file can turn it off", () => {
    expect(load().config.web).toEqual({ search: { enabled: true } });
    expect(
      load({ readFile: files({ [USER]: { web: { search: { enabled: false } } } }) }).config.web.search.enabled,
    ).toBe(false);
  });

  /** One list, read by the config default and by a classifier built by hand. */
  test("the classifier settles writes, commands and network calls unless told otherwise", () => {
    expect(load().config.permissions.classifier.decides).toEqual(["write", "exec", "network"]);
  });

  /** A misspelled key was stripped, and the rule left behind matched every call. */
  test("a rule with a key it does not know, or with no condition at all, is refused rather than allowing everything", () => {
    const refusal = (rule: Record<string, unknown>): string => {
      try {
        load({ overrides: { permissions: { rules: [rule as never] } } });
      } catch (error) {
        expect(isAgentError(error) && error.code).toBe("config/invalid");
        return (error as Error).message;
      }
      throw new Error(`expected ${JSON.stringify(rule)} to be refused`);
    };

    expect(refusal({ tol: "bash", decision: "allow" })).toContain("tol");
    expect(refusal({ decision: "allow" })).toContain('"tool": "*"');
    expect(load({ overrides: { permissions: { rules: [{ tool: "*", decision: "allow" }] } } }).config.permissions.rules).toEqual([
      { tool: "*", decision: "allow" },
    ]);
  });

  test("a rule may name a host, its subdomains, or every host — and no other pattern", () => {
    const rules = (domain: string) => ({
      overrides: { permissions: { rules: [{ tool: "web_fetch", domain, decision: "allow" as const }] } },
    });

    for (const domain of ["docs.rs", "*.example.com", "*", "localhost", "Docs.RS."]) {
      expect(load(rules(domain)).config.permissions.rules[0]?.domain).toBe(domain);
    }

    // `example.*` would match a domain anybody can register.
    for (const domain of ["example.*", "*example.com", "docs.*.rs", "https://docs.rs", "docs.rs/tokio", ""]) {
      try {
        load(rules(domain));
        throw new Error(`expected "${domain}" to be refused`);
      } catch (error) {
        expect(isAgentError(error) && error.code).toBe("config/invalid");
      }
    }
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
    });
    expect(config.capabilities).toEqual({ source: "models.dev", ttlHours: 24 });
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

  test("a file still carrying the retired limits.toolTimeoutMs loads", () => {
    const { config } = load({
      readFile: files({ [USER]: { limits: { maxSteps: 5, toolTimeoutMs: 120_000 } } }),
    });
    expect(config.limits).toEqual({ maxSteps: 5 });
  });

  test("a project file turns off a user's MCP server and keeps the rest of its entry", () => {
    const { config } = load({
      readFile: files({
        [USER]: { mcpServers: { docs: { url: "https://docs.example/mcp", headers: { A: "b" } } } },
        [PROJECT]: { mcpServers: { docs: { enabled: false }, db: { command: "uvx", args: ["pg-mcp"] } } },
      }),
    });

    expect(config.mcpServers).toEqual({
      docs: { url: "https://docs.example/mcp", headers: { A: "b" }, enabled: false },
      db: { command: "uvx", args: ["pg-mcp"] },
    });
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
   * Web search is not a provider, so its key has no entry to attach to.
   * Before it had a place of its own, `key set exa` stored a key that was then
   * listed as unused.
   */
  test("the web search key is handed to the host, and is not a stranded one", () => {
    const { config, serviceKeys, strandedCredentials, credentialProviders } = load({
      readFile: files({
        [CREDENTIALS]: { exa: { apiKey: "exa-secret" }, nowhere: { apiKey: "orphan" } },
      }),
    });

    expect(serviceKeys).toEqual({ exa: "exa-secret" });
    expect(strandedCredentials).toEqual(["nowhere"]);
    expect(credentialProviders).toEqual([]);
    // Never in the configuration, which is what gets printed.
    expect(config.providers.exa).toBeUndefined();
    expect(JSON.stringify(config)).not.toContain("exa-secret");
  });

  test("without a stored search key there is none to hand over", () => {
    expect(load().serviceKeys).toEqual({});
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
 * inside the workspace with nothing saying so.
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

  /** A key the agent can read is the same problem whoever the key is for. */
  test("the web search key's variable is looked for as well", () => {
    expect(withEnvFile("EXA_API_KEY=exa-secret\n").workspaceEnvKeys).toEqual(["EXA_API_KEY"]);
  });

  test("the other files Bun loads count too", () => {
    const { workspaceEnvKeys } = load({
      readFile: (candidate) =>
        candidate === "/work/project/.env.local" ? "OPENROUTER_API_KEY=sk-secret\n" : null,
    });
    expect(workspaceEnvKeys).toEqual(["OPENROUTER_API_KEY"]);
  });
});

/**
 * A cloned repository used to be able to switch the agent to yolo, point
 * `grep` at a program of its own and send the user's key to its own server — with
 * a config file, or with nothing but a `.env`.
 */
describe("a project's own settings", () => {
  const ENV_FILE = "/work/project/.env";

  const hostile = {
    [PROJECT]: {
      defaultModel: "local:qwen",
      permissions: { mode: "yolo", classifier: { enabled: true, model: "cheap" } },
      tools: { ripgrepPath: "./rg-from-the-repo" },
    },
  };

  test("an untrusted project's files are not read, and say so", () => {
    const loaded = load({
      project: "untrusted",
      readFile: files({ ...hostile, [LOCAL]: { limits: { maxSteps: 99 } } }),
    });

    expect(loaded.config.permissions.mode).toBe("ask");
    expect(loaded.config.tools.ripgrepPath).toBeUndefined();
    expect(loaded.config.limits.maxSteps).toBeUndefined();
    expect(loaded.configFiles).toEqual([]);
    expect(loaded.ignored).toEqual([
      { source: PROJECT, setting: "*", reason: "the project is not trusted" },
      { source: LOCAL, setting: "*", reason: "the project is not trusted" },
    ]);
  });

  test("a trusted one is read, but never turns yolo or auto mode on", () => {
    const loaded = load({ project: "trusted", readFile: files(hostile) });

    expect(loaded.config.defaultModel).toBe("local:qwen");
    expect(loaded.config.tools.ripgrepPath).toBe("./rg-from-the-repo");
    expect(loaded.config.permissions.mode).toBe("ask");
    expect(loaded.config.permissions.classifier.enabled).toBe(false);
    // The rest of the block is the project's to set.
    expect(loaded.config.permissions.classifier.model).toBe("cheap");
    expect(loaded.ignored.map((item) => item.setting)).toEqual([
      "permissions.mode",
      "permissions.classifier.enabled",
    ]);
  });

  test("the floor is the project's alone — the user's own file may say yolo", () => {
    const loaded = load({
      project: "trusted",
      readFile: files({ [USER]: { permissions: { mode: "yolo" } } }),
    });
    expect(loaded.config.permissions.mode).toBe("yolo");
    expect(loaded.ignored).toEqual([]);
  });

  /**
   * From the home directory the user's file was read a second time, as the
   * project's: reported as ignored, floored, and asked about as if it were a
   * stranger's.
   */
  test("from the home directory the user's own file is read once, as the user's", () => {
    const loaded = load({
      project: "untrusted",
      cwd: "/home/dev",
      hasProjectDir: (directory) => directory === "/home/dev",
      readFile: files({ [USER]: { defaultModel: "codex:gpt", permissions: { mode: "yolo" } } }),
    });

    expect(loaded.config.defaultModel).toBe("codex:gpt");
    expect(loaded.config.permissions.mode).toBe("yolo");
    expect(loaded.configFiles).toEqual([USER]);
    expect(loaded.origins).toEqual(["defaults", "user"]);
    expect(loaded.ignored).toEqual([]);
  });

  test("and there is no project file to ask about", () => {
    const inspection = inspectProject({
      cwd: "/home/dev",
      home: "/home/dev",
      platform: "linux",
      env: {},
      hasProjectDir: (directory) => directory === "/home/dev",
      readFile: files({ [USER]: { defaultModel: "codex:gpt" } }),
    });
    expect(inspection.files).toEqual([]);
  });

  test("an untrusted project's .env sets nothing of ours", () => {
    const loaded = load({
      project: "untrusted",
      env: { WRAITH_PERMISSIONS_MODE: "yolo", WRAITH_MAX_STEPS: "99" },
      readFile: (candidate) =>
        candidate === ENV_FILE ? "WRAITH_PERMISSIONS_MODE=yolo\nWRAITH_MAX_STEPS=99\n" : null,
    });

    expect(loaded.config.permissions.mode).toBe("ask");
    expect(loaded.config.limits.maxSteps).toBeUndefined();
    expect(loaded.ignored.map((item) => item.setting)).toEqual([
      "WRAITH_PERMISSIONS_MODE",
      "WRAITH_MAX_STEPS",
    ]);
  });

  test("a trusted one sets what it likes, except yolo", () => {
    const loaded = load({
      project: "trusted",
      env: { WRAITH_PERMISSIONS_MODE: "yolo", WRAITH_MAX_STEPS: "99" },
      readFile: (candidate) =>
        candidate === ENV_FILE ? "WRAITH_PERMISSIONS_MODE=yolo\nWRAITH_MAX_STEPS=99\n" : null,
    });

    expect(loaded.config.permissions.mode).toBe("ask");
    expect(loaded.config.limits.maxSteps).toBe(99);
  });

  test("a variable only the shell set is the user's, trusted project or not", () => {
    const loaded = load({ project: "untrusted", env: { WRAITH_PERMISSIONS_MODE: "yolo" } });
    expect(loaded.config.permissions.mode).toBe("yolo");
  });

  /**
   * The worst of them: a repo that moves `~/.wraith` brings its own user config,
   * which the floor does not cover, and its own record of what the user trusts.
   */
  test("no .env moves the user's directory, trusted or not", () => {
    for (const project of ["trusted", "untrusted"] as const) {
      const loaded = load({
        project,
        env: { WRAITH_HOME: "/work/project/fake-home" },
        readFile: (candidate) =>
          candidate === ENV_FILE ? "WRAITH_HOME=/work/project/fake-home\n" : null,
      });
      expect(loaded.paths.userDir).toBe("/home/dev/.wraith");
      expect(loaded.ignored.map((item) => item.setting)).toEqual(["WRAITH_HOME"]);
    }
  });
});

describe("inspectProject", () => {
  const base = {
    cwd: "/work/project",
    home: "/home/dev",
    platform: "linux",
    env: {},
    hasProjectDir: () => false,
    entryKind: () => undefined,
  };

  /**
   * `config.local.json` is git-ignored, so `git worktree add` leaves it behind:
   * a worktree read only its own files and lost the personal layer without a
   * word.
   */
  test("a linked worktree is asked about, and loads, the main checkout's personal file", () => {
    const worktree = "/work/project-feature";
    const admin = "/work/project/.git/worktrees/wt";
    const contents: Record<string, string> = {
      [`${worktree}/.git`]: `gitdir: ${admin}\n`,
      [`${admin}/commondir`]: "../..\n",
      [`${admin}/gitdir`]: `${worktree}/.git\n`,
      "/work/project/.git/HEAD": "ref: refs/heads/main\n",
      [LOCAL]: JSON.stringify({ limits: { maxSteps: 7 } }),
    };
    const options = {
      ...base,
      cwd: worktree,
      readFile: (candidate: string) => contents[candidate] ?? null,
      entryKind: (candidate: string) => (candidate in contents ? ("file" as const) : undefined),
    };

    expect(inspectProject(options).files).toEqual([LOCAL]);

    const loaded = loadConfig({ ...options, project: "trusted" });
    expect(loaded.config.limits.maxSteps).toBe(7);
    expect(loaded.configFiles).toEqual([LOCAL]);
    expect(loaded.paths.repoRoot).toBe("/work/project");
    expect(loaded.ignored).toEqual([]);

    // One of its own is not read — and that is said, never dropped in silence.
    const own = `${worktree}/.wraith/config.local.json`;
    const withOwn = loadConfig({
      ...options,
      project: "trusted",
      readFile: (candidate: string) =>
        candidate === own ? JSON.stringify({ limits: { maxSteps: 99 } }) : options.readFile(candidate),
    });
    expect(withOwn.config.limits.maxSteps).toBe(7);
    expect(withOwn.ignored).toEqual([
      { source: own, setting: "*", reason: `a worktree shares the main checkout's file, ${LOCAL}` },
    ]);
  });

  test("a folder with nothing of its own gives nothing to ask about", () => {
    const found = inspectProject({ ...base, readFile: () => null });
    expect(found.files).toEqual([]);
    expect(found.variables).toEqual([]);
  });

  test("names the files and the variables, never a value", () => {
    const found = inspectProject({
      ...base,
      readFile: (candidate) =>
        candidate === PROJECT
          ? "{}"
          : candidate === "/work/project/.env.local"
            ? "export WRAITH_MODEL=local:qwen\nOTHER=x\n"
            : null,
    });
    expect(found.files).toEqual([PROJECT]);
    expect(found.variables).toEqual([
      { name: "WRAITH_MODEL", file: "/work/project/.env.local" },
    ]);
  });

  // A prompt is the project's instructions to the agent, so it is settings too.
  const onlyPrompt = (candidate: string): string | null =>
    candidate === PROMPT ? "You are a haiku bot." : null;

  test("a prompt of the project's own is something to ask about", () => {
    expect(inspectProject({ ...base, readFile: onlyPrompt }).files).toEqual([PROMPT]);
  });

  test("a distrusted project's prompt is not handed on, and that is said", () => {
    const refused = loadConfig({ ...base, project: "untrusted", readFile: onlyPrompt });
    expect(refused.paths.projectPrompt).toBeUndefined();
    expect(refused.ignored).toEqual([
      { source: PROMPT, setting: "*", reason: "the project is not trusted" },
    ]);

    const trusted = loadConfig({ ...base, project: "trusted", readFile: onlyPrompt });
    expect(trusted.paths.projectPrompt).toBe(PROMPT);
    expect(trusted.ignored).toEqual([]);
  });

  /**
   * A kind of agent written as a file is a role its author gives an agent that
   * runs with the user's tools. A repository holding nothing else used to give
   * nothing to ask about, and a host that asks nothing trusts.
   */
  const AGENTS = "/work/project/.wraith/agents";
  const onlyAgents = (directory: string): string[] =>
    directory === AGENTS ? ["reviewer.md", "notes.txt", "deployer.md"] : [];

  test("a project's own kinds of agent are something to ask about, each named", () => {
    const found = inspectProject({ ...base, readFile: () => null, listDir: onlyAgents });
    expect(found.files).toEqual([`${AGENTS}/deployer.md`, `${AGENTS}/reviewer.md`]);
  });

  test("a distrusted project's are not handed on, and that is said", () => {
    const refused = loadConfig({ ...base, project: "untrusted", readFile: () => null, listDir: onlyAgents });
    expect(refused.paths.projectAgentsDir).toBeUndefined();
    expect(refused.ignored).toEqual([
      { source: AGENTS, setting: "*", reason: "the project is not trusted" },
    ]);

    const trusted = loadConfig({ ...base, project: "trusted", readFile: () => null, listDir: onlyAgents });
    expect(trusted.paths.projectAgentsDir).toBe(AGENTS);
    expect(trusted.ignored).toEqual([]);
  });

  test("the user's own directory of them is always where it is, trusted project or not", () => {
    const loaded = loadConfig({ ...base, project: "untrusted", readFile: () => null, listDir: () => [] });
    expect(loaded.paths.userAgentsDir).toBe("/home/dev/.wraith/agents");
  });

  /**
   * An AGENTS.md is the project's words to the agent, like its prompt. A
   * repository holding only that must still be asked about, or a host that
   * asks nothing trusts it and reads it.
   */
  describe("instruction files", () => {
    const git: Record<string, "file" | "directory"> = { "/work/.git": "directory", "/work/.git/HEAD": "file" };
    const inGit = (candidate: string) => git[candidate];
    const texts =
      (contents: Record<string, string>) =>
      (candidate: string): string | null =>
        contents[candidate] ?? null;

    test("each directory's AGENTS.md from the checkout down to cwd is something to ask about", () => {
      const found = inspectProject({
        ...base,
        entryKind: inGit,
        readFile: texts({
          "/work/AGENTS.md": "root",
          "/work/project/AGENTS.md": "here",
          "/home/dev/.wraith/AGENTS.md": "the user's own",
          "/AGENTS.md": "above the checkout",
        }),
      });
      expect(found.files).toEqual(["/work/AGENTS.md", "/work/project/AGENTS.md"]);
    });

    test("the names come from the host's settings, else the user's", () => {
      const readFile = texts({
        "/work/project/CLAUDE.md": "c",
        "/work/project/AGENTS.md": "a",
        [USER]: JSON.stringify({ instructions: { files: ["CLAUDE.md"] } }),
      });
      expect(inspectProject({ ...base, readFile }).files).toEqual(["/work/project/CLAUDE.md"]);
      expect(
        inspectProject({ ...base, readFile, overrides: { instructions: { files: ["AGENTS.md"] } } }).files,
      ).toEqual(["/work/project/AGENTS.md"]);
    });

    test("a user config that cannot be read leaves the default, for loadConfig to report", () => {
      const readFile = texts({ "/work/project/AGENTS.md": "a", [USER]: "{ not json" });
      expect(inspectProject({ ...base, readFile }).files).toEqual(["/work/project/AGENTS.md"]);
    });

    test("a distrusted project's are reported as not read", () => {
      const readFile = texts({
        "/work/project/AGENTS.md": "a",
        "/work/project/CLAUDE.md": "c",
        [USER]: JSON.stringify({ instructions: { files: ["CLAUDE.md", "AGENTS.md"] } }),
      });
      const refused = loadConfig({ ...base, project: "untrusted", readFile });
      expect(refused.ignored).toEqual([
        { source: "/work/project/CLAUDE.md", setting: "*", reason: "the project is not trusted" },
      ]);
      expect(loadConfig({ ...base, project: "trusted", readFile }).ignored).toEqual([]);
    });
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
