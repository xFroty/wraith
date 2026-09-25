import { afterEach, describe, expect, test } from "bun:test";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { makeTempDir } from "@wraith-ai/testing";
import { isAgentError } from "../../src/errors";
import { resolveAppPaths, type AppPaths } from "../../src/config/paths";
import { setConfigValue, targetFor, withValueAt } from "../../src/config/write";

/**
 * L1/L3 — writing one setting (§5.10.2).
 *
 * The assertions that matter are about *where* and *whether*: a write that
 * lands in the team's file, or one that stores a string where the schema wants
 * a boolean, are both silent until somebody else is affected.
 */

let temp: ReturnType<typeof makeTempDir> | undefined;

afterEach(() => {
  temp?.cleanup();
  temp = undefined;
});

interface Fixture {
  paths: AppPaths;
  project: string;
  read(path: string): unknown;
}

function fixture(options: { withProjectDir: boolean }): Fixture {
  temp = makeTempDir("wraith-config-write-");
  const home = temp.file("home");
  const project = temp.file("project");
  mkdirSync(home, { recursive: true });
  mkdirSync(project, { recursive: true });
  if (options.withProjectDir) mkdirSync(join(project, ".wraith"), { recursive: true });

  const paths = resolveAppPaths({
    cwd: project,
    home,
    platform: process.platform,
    env: {},
  });

  return {
    paths,
    project,
    read: (path: string) => JSON.parse(readFileSync(path, "utf8")) as unknown,
  };
}

describe("targetFor", () => {
  test("writes the personal project layer, never the team's file", () => {
    const { paths } = fixture({ withProjectDir: true });
    // `.wraith/config.json` is committed; a model switched from a status bar has
    // no business travelling into somebody else's checkout (§5.10.2, rule 2).
    expect(targetFor(paths)).toBe(paths.projectLocalConfig);
    expect(targetFor(paths)).not.toBe(paths.projectConfig);
  });

  test("falls back to the user's own file outside a project", () => {
    const { paths } = fixture({ withProjectDir: false });
    expect(targetFor(paths)).toBe(paths.userConfig);
  });

  test("writes the team's layer only when asked in as many words", () => {
    const { paths } = fixture({ withProjectDir: true });
    expect(targetFor(paths, "user")).toBe(paths.userConfig);
  });
});

describe("withValueAt", () => {
  test("creates the groups a nested path needs", () => {
    expect(withValueAt({}, "permissions.classifier.enabled", true)).toEqual({
      permissions: { classifier: { enabled: true } },
    });
  });

  test("leaves the object it was given alone", () => {
    const before = { limits: { maxSteps: 20 } };
    const after = withValueAt(before, "limits.maxSteps", 40);
    expect(before.limits.maxSteps).toBe(20);
    expect(after).toEqual({ limits: { maxSteps: 40 } });
  });

  test("removes a key rather than writing undefined into the file", () => {
    const after = withValueAt({ defaultModel: "x", logLevel: "info" }, "defaultModel", undefined);
    expect(after).toEqual({ logLevel: "info" });
    expect("defaultModel" in after).toBe(false);
  });

  test("refuses to bury a scalar that is in the way", () => {
    const failure = (() => {
      try {
        withValueAt({ limits: "nonsense" }, "limits.maxSteps", 40);
        return null;
      } catch (error) {
        return error;
      }
    })();
    expect(isAgentError(failure) && failure.code).toBe("config/invalid");
  });
});

describe("setConfigValue", () => {
  test("writes only what was set, never the merged configuration", async () => {
    const { paths, read } = fixture({ withProjectDir: true });

    const written = await setConfigValue(paths, { path: "defaultModel", value: "vendor:model" });

    expect(written).toBe(paths.projectLocalConfig);
    // Saving the merge would freeze today's defaults into the file, and no
    // future change to a default would ever reach this user again (rule 1).
    expect(read(written)).toEqual({ defaultModel: "vendor:model" });
  });

  test("the first provider written keeps the default one, which only the schema knew about", async () => {
    const { paths, read } = fixture({ withProjectDir: false });

    await setConfigValue(paths, { path: "providers.codex.type", value: "openai-codex" });

    expect(read(paths.userConfig)).toEqual({
      providers: { openrouter: { type: "openrouter" }, codex: { type: "openai-codex" } },
    });
  });

  test("once some file names providers, only the new one is added", async () => {
    const { paths, read } = fixture({ withProjectDir: true });
    writeFileSync(paths.projectConfig, JSON.stringify({ providers: { local: { type: "openai-compatible" } } }), "utf8");

    await setConfigValue(paths, { path: "providers.codex.type", value: "openai-codex" });

    // The team chose its providers; the default must not reappear beside them.
    expect(read(paths.projectLocalConfig)).toEqual({ providers: { codex: { type: "openai-codex" } } });
  });

  test("keeps the keys that were already there", async () => {
    const { paths, read } = fixture({ withProjectDir: true });
    writeFileSync(paths.projectLocalConfig, JSON.stringify({ logLevel: "debug" }), "utf8");

    await setConfigValue(paths, { path: "limits.maxSteps", value: 40 });

    expect(read(paths.projectLocalConfig)).toEqual({
      logLevel: "debug",
      limits: { maxSteps: 40 },
    });
  });

  /**
   * Rule 4, and the reason `config set` parses its argument as JSON: a string
   * where the schema wants a boolean is accepted by the file system, rejected
   * by the *next* start, and by then the command that did it is out of sight.
   */
  test("refuses a value the schema would reject, and changes nothing", async () => {
    const { paths } = fixture({ withProjectDir: true });

    const failure = await setConfigValue(paths, {
      path: "permissions.classifier.enabled",
      value: "true",
    }).then(
      () => null,
      (error: unknown) => error,
    );

    expect(isAgentError(failure) && failure.code).toBe("config/invalid");
    expect(() => readFileSync(paths.projectLocalConfig, "utf8")).toThrow();
  });

  test("refuses to store a provider key, and says where it belongs", async () => {
    const { paths } = fixture({ withProjectDir: true });

    const failure = await setConfigValue(paths, {
      path: "providers.openrouter.apiKey",
      value: "sk-secret",
    }).then(
      () => null,
      (error: unknown) => error,
    );

    expect(isAgentError(failure) && failure.code).toBe("config/invalid");
    expect(isAgentError(failure) && failure.message).toContain("key set");
    // The refusal is the point: nothing may write a secret into a file whose
    // whole purpose is being readable and shareable (§5.14).
    expect(() => readFileSync(paths.projectLocalConfig, "utf8")).toThrow();
  });

  test("creates the directory it writes into", async () => {
    const { paths, read } = fixture({ withProjectDir: false });

    const written = await setConfigValue(paths, { path: "logLevel", value: "debug" });

    expect(written).toBe(paths.userConfig);
    expect(read(written)).toEqual({ logLevel: "debug" });
  });

  test("survives a file saved with a byte order mark", async () => {
    const { paths, read } = fixture({ withProjectDir: true });
    writeFileSync(
      paths.projectLocalConfig,
      `﻿${JSON.stringify({ logLevel: "warn" })}`,
      "utf8",
    );

    await setConfigValue(paths, { path: "defaultModel", value: "m" });

    expect(read(paths.projectLocalConfig)).toEqual({ logLevel: "warn", defaultModel: "m" });
  });

  test("reports a damaged file instead of overwriting it", async () => {
    const { paths } = fixture({ withProjectDir: true });
    writeFileSync(paths.projectLocalConfig, "{ not json", "utf8");

    const failure = await setConfigValue(paths, { path: "logLevel", value: "debug" }).then(
      () => null,
      (error: unknown) => error,
    );

    expect(isAgentError(failure) && failure.code).toBe("config/unreadable");
    expect(readFileSync(paths.projectLocalConfig, "utf8")).toBe("{ not json");
  });
});
