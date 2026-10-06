import { afterAll, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";

/**
 * L5 — the CLI is exercised as a real process, the way a user runs it.
 * Once M6 produces a binary, the same assertions run against bin/agent.
 *
 * Every invocation runs in a throwaway project with a throwaway home, because
 * the CLI reads configuration from the working directory upwards and from the
 * user's home. Without that isolation the suite quietly asserts on whatever
 * the developer happens to have in `.wraith/config.local.json` — which is how
 * this harness first went red.
 */

const entrypoint = resolve(import.meta.dir, "..", "src", "main.ts");

const workspace = mkdtempSync(join(tmpdir(), "wraith-cli-e2e-"));
const home = mkdtempSync(join(tmpdir(), "wraith-cli-home-"));

writeFileSync(join(workspace, "package.json"), JSON.stringify({ name: "fixture" }), "utf8");

afterAll(() => {
  rmSync(workspace, { recursive: true, force: true });
  rmSync(home, { recursive: true, force: true });
});

async function runAgent(
  args: string[],
  options: { cwd?: string; env?: Record<string, string | undefined> } = {},
): Promise<{
  stdout: string;
  stderr: string;
  code: number;
}> {
  const proc = Bun.spawn(["bun", "run", entrypoint, ...args], {
    cwd: options.cwd ?? workspace,
    env: { ...process.env, WRAITH_HOME: home, ...options.env },
    stdout: "pipe",
    stderr: "pipe",
  });
  const [stdout, stderr, code] = await Promise.all([
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
    proc.exited,
  ]);
  return { stdout, stderr, code };
}

describe("agent CLI", () => {
  /**
   * From source the version is deliberately the dev marker: `--define` only
   * fires during a build, and this is how a checkout is told apart from a
   * release. The other half of the pair — a binary that must *not* say this —
   * lives in `build.test.ts`, which is where the flag can actually be applied.
   */
  test("--version prints the dev version from source and exits 0", async () => {
    const { stdout, code } = await runAgent(["--version"]);
    expect(stdout.trim()).toBe("0.0.0-dev");
    expect(code).toBe(0);
  });

  test("--help prints usage and exits 0", async () => {
    const { stdout, code } = await runAgent(["--help"]);
    expect(stdout).toContain("Usage:");
    expect(code).toBe(0);
  });

  test("an unknown command exits with the usage error code", async () => {
    const { stderr, code } = await runAgent(["nope"]);
    expect(stderr).toContain("Unknown command");
    expect(code).toBe(2);
  });

  test("an unknown flag exits with the usage error code", async () => {
    const { code } = await runAgent(["--definitely-not-a-flag"]);
    expect(code).toBe(2);
  });

  /**
   * The command exists because "the binary starts" is true on a machine where
   * two of the seven tools are dead — and both of those failures are silent
   * (§8.2.5). So the test that matters is the negative one: an environment with
   * nothing on PATH has to *say* so, not pass.
   */
  describe("doctor", () => {
    /** Everything except the directory bun itself lives in. */
    const strippedPath = (): Record<string, string | undefined> => {
      const cleared = Object.fromEntries(
        Object.keys(process.env)
          .filter((name) => /^path$/i.test(name))
          .map((name) => [name, undefined]),
      );
      return { ...cleared, PATH: dirname(process.execPath) };
    };

    test("names every part of the environment it checked, and no key", async () => {
      const { stdout } = await runAgent(["doctor"], {
        env: { OPENROUTER_API_KEY: "sk-doctor-value" },
      });

      expect(stdout).toContain("bash");
      expect(stdout).toContain("ripgrep");
      expect(stdout).toContain("key openrouter");
      expect(stdout).toContain("model catalog");
      expect(stdout).not.toContain("sk-doctor-value");
    });

    test("with the tools cut off PATH it reports them missing and exits 2", async () => {
      const { stdout, code } = await runAgent(["doctor"], {
        env: { ...strippedPath(), OPENROUTER_API_KEY: "sk-doctor-value" },
      });

      expect(code).toBe(2);
      expect(stdout).toContain("missing:");
      expect(stdout).toContain("ripgrep");
    });

    test("a provider with no key anywhere is one of the missing things", async () => {
      rmSync(join(home, "credentials.json"), { force: true });
      const { stdout, code } = await runAgent(["doctor"], {
        env: { OPENROUTER_API_KEY: undefined },
      });

      expect(code).toBe(2);
      expect(stdout).toContain("key openrouter");
      expect(stdout).toContain("OPENROUTER_API_KEY");
    });
  });

  test("config show prints the merged config and never the key", async () => {
    const { stdout, code } = await runAgent(["config", "show"]);
    expect(code).toBe(0);
    expect(stdout).toContain("\"providers\"");
    expect(stdout).toContain("sources: defaults");
    expect(stdout).toContain("provider keys");
    expect(stdout).not.toContain("sk-or-v1");
  });

  /**
   * The order lives in one place, but only a run with two sources set proves
   * which one that place picked. A test with a single source passes whichever
   * way round the code has it (§5.14).
   */
  describe("provider keys", () => {
    const credentialsFile = join(home, "credentials.json");
    const noKeys = { OPENROUTER_API_KEY: undefined };

    test("with nothing set, key list names the variable to set", async () => {
      rmSync(credentialsFile, { force: true });
      const { stdout, code } = await runAgent(["key", "list"], { env: noKeys });
      expect(code).toBe(0);
      expect(stdout).toContain("OPENROUTER_API_KEY");
      expect(stdout).toContain("none");
    });

    test("a stored key is reported as coming from credentials.json", async () => {
      writeFileSync(
        credentialsFile,
        JSON.stringify({ openrouter: { apiKey: "sk-stored-value" } }),
        "utf8",
      );
      const { stdout, code } = await runAgent(["key", "list"], { env: noKeys });
      expect(code).toBe(0);
      expect(stdout).toContain("credentials.json");
      expect(stdout).not.toContain("sk-stored-value");
    });

    test("the environment beats the stored key, and says so", async () => {
      writeFileSync(
        credentialsFile,
        JSON.stringify({ openrouter: { apiKey: "sk-stored-value" } }),
        "utf8",
      );
      const { stdout, code } = await runAgent(["key", "list"], {
        env: { OPENROUTER_API_KEY: "sk-env-value" },
      });
      expect(code).toBe(0);
      expect(stdout).toContain("OPENROUTER_API_KEY");
      expect(stdout).not.toContain("credentials.json ");
      expect(stdout).not.toContain("sk-env-value");
      expect(stdout).not.toContain("sk-stored-value");
    });

    test("config show agrees with key list about which source won", async () => {
      writeFileSync(
        credentialsFile,
        JSON.stringify({ openrouter: { apiKey: "sk-stored-value" } }),
        "utf8",
      );
      const { stdout } = await runAgent(["config", "show"], {
        env: { OPENROUTER_API_KEY: "sk-env-value" },
      });
      expect(stdout).toContain("OPENROUTER_API_KEY");
      expect(stdout).not.toContain("sk-env-value");
      expect(stdout).not.toContain("sk-stored-value");
    });

    test("a key stored for an unconfigured provider is reported, not ignored", async () => {
      writeFileSync(
        credentialsFile,
        JSON.stringify({ nosuchvendor: { apiKey: "sk-orphan" } }),
        "utf8",
      );
      const { stdout, code } = await runAgent(["key", "list"], { env: noKeys });
      expect(code).toBe(0);
      expect(stdout).toContain("nosuchvendor");
      expect(stdout).not.toContain("sk-orphan");
    });

    test("key rm forgets one and leaves the file readable", async () => {
      writeFileSync(
        credentialsFile,
        JSON.stringify({ openrouter: { apiKey: "sk-stored-value" } }),
        "utf8",
      );
      const removed = await runAgent(["key", "rm", "openrouter"], { env: noKeys });
      expect(removed.code).toBe(0);
      expect(removed.stdout).toContain("Removed");

      const after = await runAgent(["key", "list"], { env: noKeys });
      expect(after.stdout).not.toContain("credentials.json ");
      expect(readFileSync(credentialsFile, "utf8")).not.toContain("sk-stored-value");
    });

    test("key rm on a provider with no stored key says so instead of failing", async () => {
      rmSync(credentialsFile, { force: true });
      const { stdout, code } = await runAgent(["key", "rm", "openrouter"], { env: noKeys });
      expect(code).toBe(0);
      expect(stdout).toContain("No stored key");
    });

    test("key set refuses without a terminal rather than reading a pipe", async () => {
      const { stdout, code } = await runAgent(["key", "set", "openrouter"], { env: noKeys });
      expect(code).toBe(0);
      expect(stdout).toContain("No terminal");
    });

    /**
     * The finding that made this warning exist: `key list` said
     * OPENROUTER_API_KEY and gave no hint the value came from a file inside the
     * workspace, which is the exact arrangement M6 exists to move away from.
     */
    test("a key coming from .env inside the workspace is called out", async () => {
      rmSync(credentialsFile, { force: true });
      const dotenv = join(workspace, ".env");
      writeFileSync(dotenv, "OPENROUTER_API_KEY=sk-in-workspace\n", "utf8");
      const { stdout, code } = await runAgent(["key", "list"], {
        env: { OPENROUTER_API_KEY: "sk-in-workspace" },
      });
      expect(code).toBe(0);
      expect(stdout).toContain("from .env in this project");
      expect(stdout).toContain("Warning");
      expect(stdout).not.toContain("sk-in-workspace");
      rmSync(dotenv, { force: true });
    });

    test("no warning when the variable comes from the shell alone", async () => {
      rmSync(join(workspace, ".env"), { force: true });
      const { stdout } = await runAgent(["key", "list"], {
        env: { OPENROUTER_API_KEY: "sk-from-shell" },
      });
      expect(stdout).not.toContain("from .env in this project");
      expect(stdout).not.toContain("sk-from-shell");
    });

    test("a damaged credentials file is named, and its contents are not echoed", async () => {
      writeFileSync(credentialsFile, JSON.stringify({ openrouter: { token: "sk-wrong-field" } }));
      const { stderr, code } = await runAgent(["key", "list"], { env: noKeys });
      expect(code).toBe(2);
      expect(stderr).toContain("credentials.json");
      expect(stderr).not.toContain("sk-wrong-field");
      rmSync(credentialsFile, { force: true });
    });
  });

  /**
   * Search is not a provider, so its key has a row of its own — and "no key" is
   * not a fault there, because the tool runs without one (§7.4).
   */
  describe("the web search key", () => {
    const credentialsFile = join(home, "credentials.json");
    const noKeys = { OPENROUTER_API_KEY: undefined, EXA_API_KEY: undefined };
    const searchRow = (stdout: string): string =>
      stdout.split("\n").find((line) => /^\s+\S?\s*exa\s/.test(line)) ?? "";

    test("with no key, key list says search still works and what lifts the quota", async () => {
      rmSync(credentialsFile, { force: true });
      const { stdout, code } = await runAgent(["key", "list"], { env: noKeys });
      expect(code).toBe(0);
      expect(stdout).toContain("web search — works without a key");
      expect(searchRow(stdout)).toContain('"wraith key set exa" lifts the free quota');
    });

    /** It used to be listed as "stored for providers that are not configured, so unused". */
    test("a stored one is in use, not stranded", async () => {
      writeFileSync(credentialsFile, JSON.stringify({ exa: { apiKey: "exa-stored-value" } }), "utf8");
      const { stdout } = await runAgent(["key", "list"], { env: noKeys });
      expect(searchRow(stdout)).toContain("credentials.json");
      expect(stdout).not.toContain("not configured, so unused");
      expect(stdout).not.toContain("exa-stored-value");
    });

    test("the environment beats the stored one, as it does for a provider", async () => {
      writeFileSync(credentialsFile, JSON.stringify({ exa: { apiKey: "exa-stored-value" } }), "utf8");
      const { stdout } = await runAgent(["key", "list"], {
        env: { ...noKeys, EXA_API_KEY: "exa-env-value" },
      });
      expect(searchRow(stdout)).toContain("EXA_API_KEY");
      expect(stdout).not.toContain("exa-env-value");
      rmSync(credentialsFile, { force: true });
    });

    test("one in a .env inside the workspace is called out like any other", async () => {
      const dotenv = join(workspace, ".env");
      writeFileSync(dotenv, "EXA_API_KEY=exa-in-workspace\n", "utf8");
      const { stdout } = await runAgent(["key", "list"], {
        env: { ...noKeys, EXA_API_KEY: "exa-in-workspace" },
      });
      expect(searchRow(stdout)).toContain("from .env in this project");
      expect(stdout).toContain("Warning");
      expect(stdout).toContain("EXA_API_KEY");
      expect(stdout).not.toContain("exa-in-workspace");
      rmSync(dotenv, { force: true });
    });

    test("doctor has a row for search, and it is never a failure", async () => {
      const { stdout } = await runAgent(["doctor"], {
        env: { OPENROUTER_API_KEY: "sk-doctor-value", EXA_API_KEY: undefined },
      });
      const row = stdout.split("\n").find((line) => line.includes("web search")) ?? "";
      expect(row).toContain("✓");
      expect(row).toContain("Exa, no key");
      expect(stdout).not.toMatch(/missing:.*web search/);
    });
  });

  describe("the network tools", () => {
    const userConfig = join(home, "config.json");

    test("tools lists them from a source of their own, and says where search asks", async () => {
      const { stdout, code } = await runAgent(["tools"], { env: { EXA_API_KEY: undefined } });
      expect(code).toBe(0);
      expect(stdout).toMatch(/web_fetch\s+network\s+ask\s+web/);
      expect(stdout).toMatch(/web_search\s+network\s+ask\s+web/);
      expect(stdout).toContain("web search: Exa, no key");
    });

    test("web.search.enabled takes search away and leaves fetch", async () => {
      writeFileSync(userConfig, JSON.stringify({ web: { search: { enabled: false } } }), "utf8");
      const { stdout } = await runAgent(["tools"]);
      rmSync(userConfig, { force: true });

      expect(stdout).toContain("web_fetch");
      expect(stdout).not.toMatch(/web_search\s+network/);
      expect(stdout).toContain("web search: off (web.search.enabled)");
    });

    test("a rule for a host is listed with its domain, and lets that host through", async () => {
      writeFileSync(
        userConfig,
        JSON.stringify({
          permissions: { rules: [{ tool: "web_fetch", domain: "localhost", decision: "allow" }] },
        }),
        "utf8",
      );
      const listed = await runAgent(["tools"]);
      // No --yolo: the rule is what lets it reach the tool, which refuses localhost itself.
      const called = await runAgent(["tools", "call", "web_fetch", '{"url":"http://localhost:9/"}']);
      rmSync(userConfig, { force: true });

      expect(listed.stdout).toMatch(/allow\s+tool=web_fetch domain=localhost/);
      expect(called.stderr).toContain("tool/failed");
      expect(called.stderr).not.toContain("tool/denied");
    });

    /** `mode: ask` stops for `network` as it does for a write (§5.6). */
    test("a fetch is asked about, and refused when nobody can answer", async () => {
      const { stderr, code } = await runAgent(["tools", "call", "web_fetch", '{"url":"https://docs.test/"}']);
      expect(code).toBe(1);
      expect(stderr).toContain("tool/denied");
    });

    /** No permission mode opens this: the refusal is the tool's own (§7.4). */
    test("localhost is refused by the tool itself, even with --yolo", async () => {
      const { stderr, code } = await runAgent([
        "tools",
        "call",
        "web_fetch",
        '{"url":"http://localhost:9/"}',
        "--yolo",
      ]);
      expect(code).toBe(1);
      expect(stderr).toContain("tool/failed");
      expect(stderr).toContain("use bash with curl");
    });
  });

  test("config path prints every candidate location", async () => {
    const { stdout, code } = await runAgent(["config", "path"]);
    expect(code).toBe(0);
    expect(stdout).toContain("project:");
    expect(stdout).toContain("user:");
    expect(stdout).toContain("data:");
  });

  test("models lists providers and reports that no profile is configured", async () => {
    const { stdout, code } = await runAgent(["models"]);
    expect(code).toBe(0);
    expect(stdout).toContain("providers:");
    expect(stdout).toContain("openrouter");
    expect(stdout).toContain("model profiles:");
    expect(stdout).toContain("default: (not set)");
  });

  test("tools lists the builtin set with what the policy says about each", async () => {
    const { stdout, code } = await runAgent(["tools"]);
    expect(code).toBe(0);
    for (const name of ["read_file", "write_file", "edit_file", "list_dir", "glob", "grep", "bash"]) {
      expect(stdout).toContain(name);
    }
    expect(stdout).toContain("permission mode: ask");
  });

  test("tools call runs a tool and prints its data", async () => {
    const { stdout, code } = await runAgent([
      "tools",
      "call",
      "read_file",
      '{"path":"package.json","limit":1}',
    ]);
    expect(code).toBe(0);
    expect(JSON.parse(stdout)).toMatchObject({ path: "package.json", lineCount: 1 });
  });

  test("a call the policy will not allow fails with the agent error code", async () => {
    const { stderr, code } = await runAgent([
      "tools",
      "call",
      "write_file",
      '{"path":"never-written.txt","content":"no"}',
    ]);
    expect(code).toBe(1);
    expect(stderr).toContain("tool/denied");
  });

  test("an unknown subcommand exits with the usage error code", async () => {
    const { stderr, code } = await runAgent(["config", "nope"]);
    expect(stderr).toContain("Unknown subcommand");
    expect(code).toBe(2);
  });

  /**
   * `config set` is the first consumer of `setConfigValue` (§5.10.2) and the
   * one `/model` will lean on, so it is exercised as a process: the value
   * arrives as an argv string, and everything about whether it lands correctly
   * happens between there and the file.
   */
  describe("config set", () => {
    const project = mkdtempSync(join(tmpdir(), "wraith-cli-set-"));
    afterAll(() => rmSync(project, { recursive: true, force: true }));

    const localConfig = join(project, ".wraith", "config.local.json");
    const teamConfig = join(project, ".wraith", "config.json");

    test("writes the personal layer and says which file it changed", async () => {
      writeFileSync(join(project, "package.json"), "{}", "utf8");
      // A project directory with the team's file in it: the one this must not
      // touch, however tempting the shorter path is.
      mkdirSync(join(project, ".wraith"), { recursive: true });
      writeFileSync(teamConfig, JSON.stringify({ logLevel: "warn" }), "utf8");

      const { stdout, code } = await runAgent([
        "config",
        "set",
        "defaultModel",
        "vendor:model",
        "--cwd",
        project,
      ]);

      expect(code).toBe(0);
      expect(stdout).toContain("config.local.json");
      expect(JSON.parse(readFileSync(localConfig, "utf8"))).toEqual({
        defaultModel: "vendor:model",
      });
      expect(JSON.parse(readFileSync(teamConfig, "utf8"))).toEqual({ logLevel: "warn" });
    });

    test("parses the value as JSON, so a boolean is a boolean", async () => {
      const { code } = await runAgent([
        "config",
        "set",
        "permissions.classifier.enabled",
        "true",
        "--cwd",
        project,
      ]);

      expect(code).toBe(0);
      const written = JSON.parse(readFileSync(localConfig, "utf8")) as {
        permissions: { classifier: { enabled: unknown } };
      };
      // The string "true" would be accepted here and rejected at the *next*
      // start, with the command that wrote it long out of sight (decision 6).
      expect(written.permissions.classifier.enabled).toBe(true);

      // And the file it just wrote is one the CLI can still read.
      const show = await runAgent(["config", "show", "--cwd", project]);
      expect(show.code).toBe(0);
    });

    test("a value the schema refuses is reported and not written", async () => {
      const before = readFileSync(localConfig, "utf8");
      const { stderr, code } = await runAgent([
        "config",
        "set",
        "limits.maxSteps",
        "0",
        "--cwd",
        project,
      ]);

      expect(code).toBe(2);
      expect(stderr).toContain("config/invalid");
      expect(readFileSync(localConfig, "utf8")).toBe(before);
    });

    test("--unset removes a setting", async () => {
      const { stdout, code } = await runAgent([
        "config",
        "set",
        "defaultModel",
        "--unset",
        "--cwd",
        project,
      ]);

      expect(code).toBe(0);
      expect(stdout).toContain("Removed defaultModel");
      expect(readFileSync(localConfig, "utf8")).not.toContain("defaultModel");
    });

    test("refuses to store a provider key", async () => {
      const { stderr, code } = await runAgent([
        "config",
        "set",
        "providers.openrouter.apiKey",
        "sk-not-a-setting",
        "--cwd",
        project,
      ]);

      expect(code).toBe(2);
      expect(stderr).toContain("key set");
      expect(readFileSync(localConfig, "utf8")).not.toContain("sk-not-a-setting");
    });
  });

  /**
   * Windows Terminal starts in the home directory, which is where people run
   * `login` and then `config set defaultModel` as it suggests. That landed in
   * `.wraith/config.local.json` beside the user's own file, which no other
   * directory reads, and every repository said "No model selected"
   * (§M7.6, point 10).
   *
   * Driven through a relocated home whose parent is the working directory: the
   * same fallback, and the real home stays the one the walk upwards is shielded
   * from. Overriding the home instead would let the walk from a temp directory
   * reach the developer's own `~/.wraith` and write into it.
   */
  describe("started where the user's own directory is", () => {
    const own = mkdtempSync(join(tmpdir(), "wraith-cli-own-"));
    const elsewhere = mkdtempSync(join(tmpdir(), "wraith-cli-elsewhere-"));
    afterAll(() => {
      rmSync(own, { recursive: true, force: true });
      rmSync(elsewhere, { recursive: true, force: true });
    });

    const env = { WRAITH_HOME: join(own, ".wraith") };
    const userConfig = join(own, ".wraith", "config.json");

    test("config set writes the user's own file, which every directory reads", async () => {
      mkdirSync(join(own, ".wraith"), { recursive: true });

      const set = await runAgent(["config", "set", "defaultModel", "vendor:from-home"], {
        cwd: own,
        env,
      });
      expect(set.code).toBe(0);
      expect(JSON.parse(readFileSync(userConfig, "utf8"))).toEqual({
        defaultModel: "vendor:from-home",
      });

      const show = await runAgent(["config", "show"], { cwd: elsewhere, env });
      expect(show.stdout).toContain("vendor:from-home");
    });

    test("config init refuses, and leaves the user's file alone", async () => {
      const { stderr, code } = await runAgent(["config", "init"], { cwd: own, env });

      expect(code).toBe(2);
      expect(stderr).toContain("config/invalid");
      expect(JSON.parse(readFileSync(userConfig, "utf8"))).toEqual({
        defaultModel: "vendor:from-home",
      });
    });
  });

  /**
   * The whole way through a real process and the real disk (§5.10). The
   * repository is laid out by hand — a `.git` with a HEAD, and the three files
   * `git worktree add` writes — because that is all the CLI ever reads of it.
   */
  describe("one repository, wherever it is started from", () => {
    const base = mkdtempSync(join(tmpdir(), "wraith-cli-e2e-repo-"));
    const main = join(base, "project");
    const sub = join(main, "packages", "core");
    const linked = join(base, "project-feature");
    const admin = join(main, ".git", "worktrees", "wt");

    mkdirSync(sub, { recursive: true });
    mkdirSync(admin, { recursive: true });
    mkdirSync(linked, { recursive: true });
    writeFileSync(join(main, ".git", "HEAD"), "ref: refs/heads/main\n", "utf8");
    writeFileSync(join(linked, ".git"), `gitdir: ${admin}\n`, "utf8");
    writeFileSync(join(admin, "commondir"), "../..\n", "utf8");
    writeFileSync(join(admin, "gitdir"), `${join(linked, ".git")}\n`, "utf8");
    writeFileSync(join(admin, "HEAD"), "ref: refs/heads/feature\n", "utf8");

    afterAll(() => rmSync(base, { recursive: true, force: true }));

    const lineOf = async (cwd: string, label: string): Promise<string> => {
      const { stdout } = await runAgent(["config", "path", "--cwd", cwd]);
      return stdout.split("\n").find((line) => line.trim().startsWith(label))?.trim() ?? "";
    };

    test("a subdirectory and a worktree share the repository's session directory", async () => {
      const fromRoot = await lineOf(main, "sessions");
      expect(fromRoot).toContain("project");
      expect(await lineOf(sub, "sessions")).toBe(fromRoot);
      expect(await lineOf(linked, "sessions")).toBe(fromRoot);
    });

    test("a subdirectory of a repository nobody configured is not a project of its own", async () => {
      expect(await lineOf(sub, "root")).toBe(`root         ${main}`);
    });

    test("a worktree keeps its own root and says which repository it belongs to", async () => {
      expect(await lineOf(linked, "root")).toBe(`root         ${linked}`);
      expect(await lineOf(linked, "repository")).toBe(`repository   ${main}`);
      // Nothing to say when they are the same place.
      expect(await lineOf(main, "repository")).toBe("");
    });
  });

  describe("sessions", () => {
    // A throwaway workspace gets its own session directory, so these never
    // depend on what the developer running the suite happens to have stored.
    const emptyProject = mkdtempSync(join(tmpdir(), "wraith-cli-e2e-"));

    afterAll(() => rmSync(emptyProject, { recursive: true, force: true }));

    test("lists nothing and says where it looked", async () => {
      const { stdout, code } = await runAgent(["sessions", "--cwd", emptyProject]);
      expect(code).toBe(0);
      expect(stdout).toContain("No sessions yet");
      expect(stdout).toContain("Looked in:");
    });

    test("show without an id explains how to call it", async () => {
      const { stdout, code } = await runAgent(["sessions", "show", "--cwd", emptyProject]);
      expect(code).toBe(0);
      expect(stdout).toContain("sessions show <id>");
    });

    test("show of an unknown id says so instead of failing", async () => {
      const { stdout, code } = await runAgent([
        "sessions",
        "show",
        "does-not-exist",
        "--cwd",
        emptyProject,
      ]);
      expect(code).toBe(0);
      expect(stdout).toContain('No session with id "does-not-exist"');
    });

    test("an unknown subcommand exits with the usage error code", async () => {
      const { stderr, code } = await runAgent(["sessions", "nope"]);
      expect(stderr).toContain("Unknown subcommand: sessions");
      expect(code).toBe(2);
    });

    test("help mentions the session commands", async () => {
      const { stdout } = await runAgent(["--help"]);
      expect(stdout).toContain("sessions show <id>");
      expect(stdout).toContain("models refresh");
    });
  });
});
