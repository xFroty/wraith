import { afterEach, describe, expect, test } from "bun:test";
import { mkdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { makeTempDir } from "@wraith-ai/testing";
import { z } from "zod";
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
  /** The project's two files; the fixture's project is never the user's directory. */
  team: string;
  local: string;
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

  const { projectConfig: team, projectLocalConfig: local } = paths;
  if (team === undefined || local === undefined) throw new Error("the fixture resolved no project");

  return {
    paths,
    project,
    team,
    local,
    read: (path: string) => JSON.parse(readFileSync(path, "utf8")) as unknown,
  };
}

describe("targetFor", () => {
  test("writes the personal project layer, never the team's file", () => {
    const { paths, team, local } = fixture({ withProjectDir: true });
    // `.wraith/config.json` is committed; a model switched from a status bar has
    // no business travelling into somebody else's checkout (§5.10.2, rule 2).
    expect(targetFor(paths)).toBe(local);
    expect(targetFor(paths)).not.toBe(team);
  });

  test("falls back to the user's own file outside a project", () => {
    const { paths } = fixture({ withProjectDir: false });
    expect(targetFor(paths)).toBe(paths.userConfig);
  });

  test("writes the team's layer only when asked in as many words", () => {
    const { paths } = fixture({ withProjectDir: true });
    expect(targetFor(paths, "user")).toBe(paths.userConfig);
  });

  /**
   * Read and write have to meet in one file. A worktree reads the main
   * checkout's personal layer, and usually has no `.wraith` of its own — asking
   * whether *its* directory exists sent `config set` to the user's file, where
   * it changed every project instead of this one (§5.10).
   */
  test("from a worktree, the main checkout's personal layer — the file it reads", () => {
    temp = makeTempDir("wraith-config-write-");
    const main = temp.file("project");
    const worktree = temp.file("project-feature");
    const admin = join(main, ".git", "worktrees", "wt");
    mkdirSync(join(main, ".wraith"), { recursive: true });
    mkdirSync(admin, { recursive: true });
    mkdirSync(worktree, { recursive: true });
    // What `git worktree add` leaves behind, written by hand.
    writeFileSync(join(main, ".git", "HEAD"), "ref: refs/heads/main\n");
    writeFileSync(join(worktree, ".git"), `gitdir: ${admin}\n`);
    writeFileSync(join(admin, "commondir"), "../..\n");
    writeFileSync(join(admin, "gitdir"), `${join(worktree, ".git")}\n`);

    const paths = resolveAppPaths({
      cwd: worktree,
      home: temp.file("home"),
      platform: process.platform,
      env: {},
      entryKind: (path) => {
        try {
          return statSync(path).isDirectory() ? "directory" : "file";
        } catch {
          return undefined;
        }
      },
      readFile: (path) => {
        try {
          return readFileSync(path, "utf8");
        } catch {
          return null;
        }
      },
    });

    // The worktree has no `.wraith` at all, and that must not matter.
    expect(targetFor(paths)).toBe(join(main, ".wraith", "config.local.json"));
  });

  /**
   * From the home directory `~/.wraith` exists, so this used to pick
   * `~/.wraith/config.local.json` — a file no other directory reads, which is
   * how `config set defaultModel` worked there and nowhere else (§M7.6, point 10).
   */
  test("from the home directory, the user's own file, and no project file on request", () => {
    temp = makeTempDir("wraith-config-write-");
    const home = temp.file("home");
    mkdirSync(join(home, ".wraith"), { recursive: true });
    const paths = resolveAppPaths({ cwd: home, home, platform: process.platform, env: {} });

    expect(targetFor(paths)).toBe(paths.userConfig);

    let caught: unknown;
    try {
      targetFor(paths, "projectLocal");
    } catch (error) {
      caught = error;
    }
    expect(isAgentError(caught) && caught.code).toBe("config/invalid");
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
    const { paths, local, read } = fixture({ withProjectDir: true });

    const written = await setConfigValue(paths, { path: "defaultModel", value: "vendor:model" });

    expect(written).toBe(local);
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
    const { paths, team, local, read } = fixture({ withProjectDir: true });
    writeFileSync(team, JSON.stringify({ providers: { local: { type: "openai-compatible" } } }), "utf8");

    await setConfigValue(paths, { path: "providers.codex.type", value: "openai-codex" });

    // The team chose its providers; the default must not reappear beside them.
    expect(read(local)).toEqual({ providers: { codex: { type: "openai-codex" } } });
  });

  test("keeps the keys that were already there", async () => {
    const { paths, local, read } = fixture({ withProjectDir: true });
    writeFileSync(local, JSON.stringify({ logLevel: "debug" }), "utf8");

    await setConfigValue(paths, { path: "limits.maxSteps", value: 40 });

    expect(read(local)).toEqual({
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
    const { paths, local } = fixture({ withProjectDir: true });

    const failure = await setConfigValue(paths, {
      path: "permissions.classifier.enabled",
      value: "true",
    }).then(
      () => null,
      (error: unknown) => error,
    );

    expect(isAgentError(failure) && failure.code).toBe("config/invalid");
    expect(() => readFileSync(local, "utf8")).toThrow();
  });

  /**
   * Rule 8. The schema strips a key it does not know and reports success, so
   * rule 4 alone let `config set defautModel …` write a setting nothing reads.
   */
  test("refuses a name the schema does not know, and changes nothing", async () => {
    const { paths, local } = fixture({ withProjectDir: true });

    for (const path of ["defautModel", "limits.maxStep"]) {
      const failure = await setConfigValue(paths, { path, value: "okej" }).then(
        () => null,
        (error: unknown) => error,
      );
      expect(isAgentError(failure) && failure.code).toBe("config/invalid");
      expect(isAgentError(failure) && failure.message).toContain(path);
    }
    expect(() => readFileSync(local, "utf8")).toThrow();
  });

  test("a name the user chose is not a typo", async () => {
    const { paths, local, read } = fixture({ withProjectDir: true });

    await setConfigValue(paths, { path: "models.cheap", value: "vendor:model" });

    expect(read(local)).toEqual({ models: { cheap: "vendor:model" } });
  });

  // Only the path being set is checked: a `$comment` must not block every
  // later write, and an old typo has to be removable.
  test("leaves alone what is already in the file, and can still remove it", async () => {
    const { paths, local, read } = fixture({ withProjectDir: true });
    writeFileSync(local, JSON.stringify({ $comment: "mine", defautModel: "okej" }), "utf8");

    await setConfigValue(paths, { path: "logLevel", value: "debug" });
    expect(read(local)).toEqual({ $comment: "mine", defautModel: "okej", logLevel: "debug" });

    await setConfigValue(paths, { path: "defautModel", value: undefined });
    expect(read(local)).toEqual({ $comment: "mine", logLevel: "debug" });
  });

  /**
   * §5.10.4: a host's setting exists for a write only when the write is given
   * the host's extension — which is why a host wraps this function once.
   */
  test("a host's setting is validated with the extension, and unknown without it", async () => {
    const { paths, local, read } = fixture({ withProjectDir: true });
    const extend = z.object({ ui: z.object({ rows: z.number().int().default(3) }).prefault({}) });

    const refused = await setConfigValue(paths, { path: "ui.rows", value: "many" }, { extend }).then(
      () => null,
      (error: unknown) => error,
    );
    expect(isAgentError(refused) && refused.code).toBe("config/invalid");
    expect(isAgentError(refused) && refused.message).toContain("ui.rows");
    expect(() => readFileSync(local, "utf8")).toThrow();

    await setConfigValue(paths, { path: "ui.rows", value: 9 }, { extend });
    expect(read(local)).toEqual({ ui: { rows: 9 } });

    // Nothing declares `ui` now, so it is a name nobody knows.
    const unknown = await setConfigValue(paths, { path: "ui.rows", value: 3 }).then(
      () => null,
      (error: unknown) => error,
    );
    expect(isAgentError(unknown) && unknown.code).toBe("config/invalid");
    expect(read(local)).toEqual({ ui: { rows: 9 } });
  });

  test("refuses to store a provider key, and says whose it was", async () => {
    const { paths, local } = fixture({ withProjectDir: true });

    const failure = await setConfigValue(paths, {
      path: "providers.openrouter.apiKey",
      value: "sk-secret",
    }).then(
      () => null,
      (error: unknown) => error,
    );

    expect(isAgentError(failure) && failure.code).toBe("config/invalid");
    // The command that stores a key is the host's; it finds the provider here.
    expect(isAgentError(failure) && failure.details).toEqual({
      path: "providers.openrouter.apiKey",
      keyFor: "openrouter",
    });
    // The refusal is the point: nothing may write a secret into a file whose
    // whole purpose is being readable and shareable (§5.14).
    expect(() => readFileSync(local, "utf8")).toThrow();
  });

  test("creates the directory it writes into", async () => {
    const { paths, read } = fixture({ withProjectDir: false });

    const written = await setConfigValue(paths, { path: "logLevel", value: "debug" });

    expect(written).toBe(paths.userConfig);
    expect(read(written)).toEqual({ logLevel: "debug" });
  });

  test("survives a file saved with a byte order mark", async () => {
    const { paths, local, read } = fixture({ withProjectDir: true });
    writeFileSync(
      local,
      `﻿${JSON.stringify({ logLevel: "warn" })}`,
      "utf8",
    );

    await setConfigValue(paths, { path: "defaultModel", value: "m" });

    expect(read(local)).toEqual({ logLevel: "warn", defaultModel: "m" });
  });

  test("reports a damaged file instead of overwriting it", async () => {
    const { paths, local } = fixture({ withProjectDir: true });
    writeFileSync(local, "{ not json", "utf8");

    const failure = await setConfigValue(paths, { path: "logLevel", value: "debug" }).then(
      () => null,
      (error: unknown) => error,
    );

    expect(isAgentError(failure) && failure.code).toBe("config/unreadable");
    expect(readFileSync(local, "utf8")).toBe("{ not json");
  });
});
