import { afterEach, describe, expect, test } from "bun:test";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { isAgentError } from "@wraith-ai/core";
import { makeTempDir, type TempDir } from "@wraith-ai/testing";
import {
  loadHostConfig,
  setHostConfigValue,
  type LoadHostConfigOptions,
} from "../src/host-config";

/**
 * The settings this application adds to the core's (§5.10.4): `tui.*` and
 * `defaultEffort`. What is held here is that they are read back, defaulted and
 * refused when wrong — the three things a key the core does not declare loses.
 */

const made: TempDir[] = [];
afterEach(() => {
  for (const dir of made.splice(0)) dir.cleanup();
});

function load(options: Partial<LoadHostConfigOptions> = {}) {
  return loadHostConfig({
    project: "untrusted",
    cwd: process.cwd(),
    env: {},
    readFile: () => null,
    hasProjectDir: () => false,
    entryKind: () => undefined,
    ...options,
  });
}

describe("this application's settings", () => {
  test("the front end's block is spelled out, so config show can render it", () => {
    expect(load().config.tui).toEqual({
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

  /** Absent is an answer of its own here: nobody chose, so the provider decides (§5.9.1). */
  test("the default effort is absent until somebody sets one", () => {
    expect(load().config.defaultEffort).toBeUndefined();
    expect(load({ overrides: { defaultEffort: "high" } }).config.defaultEffort).toBe("high");
  });

  test("the core's own settings are still there beside them", () => {
    expect(load().config.limits.maxSteps).toBe(20);
  });
});

/**
 * One read and one write for the whole application (§5.10.4, rule 3). A direct
 * `loadConfig` would read without the extension and strip what a write through
 * it had stored — and it would compile.
 */
test("nothing else in this application loads or writes config directly", () => {
  const source = join(import.meta.dir, "..", "src");
  const offenders = readdirSync(source, { recursive: true, encoding: "utf8" })
    .filter((file) => /\.tsx?$/.test(file) && !file.endsWith("host-config.ts"))
    .filter((file) => /\b(loadConfig|setConfigValue)\(/.test(readFileSync(join(source, file), "utf8")));

  expect(offenders).toEqual([]);
});

describe("writing one of them", () => {
  /** A home of this test's own, so nothing lands in the real one. */
  function isolated() {
    const dir = makeTempDir("wraith-host-config-");
    made.push(dir);
    const { paths } = loadHostConfig({
      project: "untrusted",
      cwd: dir.path,
      env: { WRAITH_HOME: dir.file("home") },
      hasProjectDir: () => false,
      entryKind: () => undefined,
    });
    return paths;
  }

  test("a value the setting cannot hold is refused before it reaches the file", async () => {
    const paths = isolated();

    const refused = await setHostConfigValue(paths, {
      layer: "user",
      path: "tui.mode",
      value: "sideways",
    }).then(
      () => null,
      (error: unknown) => error,
    );

    expect(isAgentError(refused) && refused.code).toBe("config/invalid");
    expect(isAgentError(refused) && refused.message).toContain("tui.mode");
    expect(() => readFileSync(paths.userConfig, "utf8")).toThrow();
  });

  test("a good one is written, and the next read has it", async () => {
    const paths = isolated();

    await setHostConfigValue(paths, { layer: "user", path: "defaultEffort", value: "low" });
    await setHostConfigValue(paths, { layer: "user", path: "tui.mode", value: "classic" });

    expect(JSON.parse(readFileSync(paths.userConfig, "utf8"))).toEqual({
      defaultEffort: "low",
      tui: { mode: "classic" },
    });
  });
});
