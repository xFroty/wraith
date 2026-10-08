import { afterEach, describe, expect, test } from "bun:test";
import { readFile, writeFile } from "node:fs/promises";
import { loadConfig, type AppPaths } from "@wraith-ai/core";
import { makeTempDir, type TempDir } from "@wraith-ai/testing";
import {
  decideFrame,
  frameStateFile,
  readFailures,
  recordAttempt,
  recordSuccess,
} from "../src/frame";
import { loadHostConfig } from "../src/host-config";

/**
 * Which frame opens, and the counter that stops offering one that never opens.
 *
 * The rule worth guarding is the asymmetry: a mode somebody asked for outright
 * is always tried and never counted, because a fallback that punishes asking
 * again is a fallback nobody escapes. Claude Code shipped the version without
 * a counter first and the version without an escape second; this has both from
 * the start.
 */

function config(mode?: "fullscreen" | "classic") {
  return loadHostConfig({
    project: "untrusted",
    cwd: process.cwd(),
    env: {},
    readFile: () => null,
    hasProjectDir: () => false,
    entryKind: () => undefined,
    overrides: mode === undefined ? {} : { tui: { mode } },
  }).config;
}

const made: TempDir[] = [];

afterEach(() => {
  for (const dir of made.splice(0)) dir.cleanup();
});

/** A home of this test's own, so the counter never lands in the real one. */
function isolated(): AppPaths {
  const dir = makeTempDir("wraith-frame-");
  made.push(dir);
  return loadConfig({
    project: "untrusted",
    cwd: dir.path,
    env: { WRAITH_HOME: dir.file("home") },
    readFile: () => null,
    hasProjectDir: () => false,
    entryKind: () => undefined,
  }).paths;
}

describe("choosing the frame", () => {
  test("the default is fullscreen, and it is the start that gets counted", () => {
    const decision = decideFrame({
      config: config(),
      classic: false,
      fullscreen: false,
      interactive: true,
      failures: 0,
    });

    expect(decision.mode).toBe("fullscreen");
    expect(decision.counted).toBe(true);
    expect(decision.fallback).toBeUndefined();
  });

  test("the setting is honoured, and choosing classic is not a failed start", () => {
    const decision = decideFrame({
      config: config("classic"),
      classic: false,
      fullscreen: false,
      interactive: true,
      failures: 0,
    });

    expect(decision.mode).toBe("classic");
    expect(decision.counted).toBe(false);
  });

  test("two failed starts stop the offer, and say so when asked", () => {
    const decision = decideFrame({
      config: config(),
      classic: false,
      fullscreen: false,
      interactive: true,
      failures: 2,
    });

    expect(decision.mode).toBe("classic");
    expect(decision.fallback).toContain("failed to start");
    expect(decision.fallback).toContain("--fullscreen");
  });

  test("asking outright tries anyway, and that attempt is not counted", () => {
    const decision = decideFrame({
      config: config(),
      classic: false,
      fullscreen: true,
      interactive: true,
      failures: 9,
    });

    expect(decision.mode).toBe("fullscreen");
    expect(decision.counted).toBe(false);
  });

  test("a pipe gets the classic frame with a reason, not a silent no-op", () => {
    // Ink resolves `alternateScreen` against `isTTY` and, when it refuses, says
    // nothing. Answering here is the difference between a fallback and a bug.
    const decision = decideFrame({
      config: config(),
      classic: false,
      fullscreen: false,
      interactive: false,
      failures: 0,
    });

    expect(decision.mode).toBe("classic");
    expect(decision.fallback).toBe("no terminal to take over");
    expect(decision.counted).toBe(false);
  });
});

describe("the failed-start counter", () => {
  test("an attempt counts until a drawn frame clears it", async () => {
    const paths = isolated();

    expect(await readFailures(paths, "1.0.0")).toBe(0);

    await recordAttempt(paths, "1.0.0", 0);
    expect(await readFailures(paths, "1.0.0")).toBe(1);

    await recordAttempt(paths, "1.0.0", 1);
    expect(await readFailures(paths, "1.0.0")).toBe(2);

    await recordSuccess(paths, "1.0.0");
    expect(await readFailures(paths, "1.0.0")).toBe(0);
  });

  /**
   * Per version, because the thing counted is a bug and a bug is fixed by an
   * upgrade. A counter that outlived its version would pin a terminal to the
   * classic frame for good.
   */
  test("a different version starts from zero", async () => {
    const paths = isolated();

    await recordAttempt(paths, "1.0.0", 0);
    await recordAttempt(paths, "1.0.0", 1);

    expect(await readFailures(paths, "1.0.1")).toBe(0);
    expect(await readFailures(paths, "1.0.0")).toBe(2);
  });

  test("an unreadable file is not a reason to refuse to open a chat", async () => {
    const paths = isolated();

    await recordAttempt(paths, "1.0.0", 0);
    await writeFile(frameStateFile(paths), "{ this is not json", "utf8");

    expect(await readFailures(paths, "1.0.0")).toBe(0);
  });

  test("clearing the last version takes the file with it", async () => {
    const paths = isolated();

    await recordAttempt(paths, "1.0.0", 0);
    await recordSuccess(paths, "1.0.0");

    await expect(readFile(frameStateFile(paths), "utf8")).rejects.toThrow();
  });
});
