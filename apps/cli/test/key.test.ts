import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { keyRemove as removeKey, keySet as setKey } from "../src/commands/key";
import { type CliIO, captureIO } from "../src/io";

/**
 * `key set` needs a terminal, so the process-level suite can only prove it
 * refuses without one. What actually writes the file is covered here, with the
 * terminal supplied as a stub — including the two things a test asserting
 * "the file exists" would miss: the mode, and the notice that the environment
 * still wins over what was just stored (§5.14).
 */

let home: string;
const previousHome = process.env.WRAITH_HOME;
const previousKey = process.env.OPENROUTER_API_KEY;
const previousSearchKey = process.env.EXA_API_KEY;

function io(secret: string | undefined) {
  return captureIO({ interactive: true, readSecret: async () => secret });
}

// A workspace of its own, so the repo's own settings stay out of the test.
const keySet = (provider: string | undefined, terminal: CliIO) =>
  setKey(provider, terminal, { cwd: home, project: "untrusted" });
const keyRemove = (provider: string | undefined) =>
  removeKey(provider, { cwd: home, project: "untrusted" });

beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), "wraith-key-"));
  process.env.WRAITH_HOME = home;
  delete process.env.OPENROUTER_API_KEY;
  delete process.env.EXA_API_KEY;
});

afterEach(() => {
  rmSync(home, { recursive: true, force: true });
  if (previousHome === undefined) delete process.env.WRAITH_HOME;
  else process.env.WRAITH_HOME = previousHome;
  if (previousKey === undefined) delete process.env.OPENROUTER_API_KEY;
  else process.env.OPENROUTER_API_KEY = previousKey;
  if (previousSearchKey === undefined) delete process.env.EXA_API_KEY;
  else process.env.EXA_API_KEY = previousSearchKey;
});

describe("key set", () => {
  test("writes the key it was given, and says where", async () => {
    const output = await keySet("openrouter", io("sk-typed-in"));
    const file = join(home, "credentials.json");

    expect(output).toContain(file);
    expect(JSON.parse(readFileSync(file, "utf8"))).toEqual({
      openrouter: { apiKey: "sk-typed-in" },
    });
  });

  test("the key never appears in what the command prints", async () => {
    const output = await keySet("openrouter", io("sk-typed-in"));
    expect(output).not.toContain("sk-typed-in");
  });

  test("surrounding whitespace from a paste is trimmed", async () => {
    await keySet("openrouter", io("  sk-pasted \n"));
    const stored = JSON.parse(readFileSync(join(home, "credentials.json"), "utf8"));
    expect(stored.openrouter.apiKey).toBe("sk-pasted");
  });

  test("cancelling writes nothing at all", async () => {
    const output = await keySet("openrouter", io(undefined));
    expect(output).toContain("Cancelled");
    expect(() => readFileSync(join(home, "credentials.json"), "utf8")).toThrow();
  });

  test("an empty answer writes nothing, rather than storing an empty key", async () => {
    const output = await keySet("openrouter", io("   "));
    expect(output).toContain("No key entered");
    expect(() => readFileSync(join(home, "credentials.json"), "utf8")).toThrow();
  });

  test("a second provider is added, not substituted for the first", async () => {
    await keySet("openrouter", io("sk-one"));
    await keySet("other", io("sk-two"));
    const stored = JSON.parse(readFileSync(join(home, "credentials.json"), "utf8"));
    expect(Object.keys(stored).sort()).toEqual(["openrouter", "other"]);
  });

  test("a provider that is not configured is stored but flagged as unused", async () => {
    const output = await keySet("other", io("sk-two"));
    expect(output).toContain("not a configured provider");
  });

  /**
   * The one moment where storing a key changes nothing, and the moment a user
   * is most likely to conclude the command is broken.
   */
  test("says so when the environment will keep winning", async () => {
    process.env.OPENROUTER_API_KEY = "sk-from-shell";
    const output = await keySet("openrouter", io("sk-typed-in"));
    expect(output).toContain("OPENROUTER_API_KEY");
    expect(output).toContain("takes precedence");
    expect(output).not.toContain("sk-from-shell");
  });

  test("with no terminal it refuses instead of reading a pipe", async () => {
    const output = await keySet("openrouter", captureIO({ interactive: false }));
    expect(output).toContain("No terminal");
    expect(() => readFileSync(join(home, "credentials.json"), "utf8")).toThrow();
  });

  test("without a provider it names the configured ones", async () => {
    const output = await keySet(undefined, io("unused"));
    expect(output).toContain("openrouter");
    expect(output).toContain("exa (web search)");
  });

  /**
   * Web search is not a provider (§7.4). This command used to store its key
   * and then say the key would not be used, which was true at the time.
   */
  test("the web search key is stored like any other, and is not called unused", async () => {
    const output = await keySet("exa", io("exa-typed-in"));

    expect(JSON.parse(readFileSync(join(home, "credentials.json"), "utf8"))).toEqual({
      exa: { apiKey: "exa-typed-in" },
    });
    expect(output).not.toContain("not a configured provider");
    expect(output).not.toContain("will not be used");
    expect(output).not.toContain("exa-typed-in");
  });

  test("it names the search key's own variable when that one will keep winning", async () => {
    process.env.EXA_API_KEY = "exa-from-shell";
    const output = await keySet("exa", io("exa-typed-in"));
    expect(output).toContain("EXA_API_KEY is set in this environment and takes precedence");
    expect(output).not.toContain("exa-from-shell");
  });

  test("with search switched off it says the key will wait", async () => {
    writeFileSync(join(home, "config.json"), JSON.stringify({ web: { search: { enabled: false } } }), "utf8");
    const output = await keySet("exa", io("exa-typed-in"));
    expect(output).toContain("web search is off (web.search.enabled)");
  });

  test.skipIf(process.platform === "win32")("the file is not readable by anyone else", async () => {
    await keySet("openrouter", io("sk-typed-in"));
    const mode = statSync(join(home, "credentials.json")).mode & 0o777;
    expect(mode).toBe(0o600);
  });
});

describe("key rm", () => {
  test("removes one provider and leaves the rest", async () => {
    await keySet("openrouter", io("sk-one"));
    await keySet("other", io("sk-two"));

    const output = await keyRemove("openrouter");
    expect(output).toContain("Removed");

    const stored = JSON.parse(readFileSync(join(home, "credentials.json"), "utf8"));
    expect(Object.keys(stored)).toEqual(["other"]);
  });

  test("without a provider it prints usage rather than removing anything", async () => {
    await keySet("openrouter", io("sk-one"));
    const output = await keyRemove(undefined);
    expect(output).toContain("Usage");
    expect(readFileSync(join(home, "credentials.json"), "utf8")).toContain("openrouter");
  });
});
