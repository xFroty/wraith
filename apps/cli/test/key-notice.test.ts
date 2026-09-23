import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { configSchema, type LoadedConfig } from "@wraith-ai/core";
import { surprisingKeySources } from "../src/key-notice";

/**
 * Silence is the assertion that matters most here. A note printed on every run
 * is a note nobody reads, and the ordinary case — one key, exported in a
 * shell — has to stay quiet (§5.14).
 */

const previousKey = process.env.OPENROUTER_API_KEY;

function loaded(overrides: Partial<LoadedConfig> = {}): LoadedConfig {
  return {
    config: configSchema.parse({}),
    paths: { projectEnvFile: "/work/project/.env" } as LoadedConfig["paths"],
    project: "trusted",
    ignored: [],
    origins: ["defaults"],
    configFiles: [],
    credentialProviders: [],
    strandedCredentials: [],
    workspaceEnvKeys: [],
    ...overrides,
  };
}

beforeEach(() => {
  delete process.env.OPENROUTER_API_KEY;
});

afterEach(() => {
  if (previousKey === undefined) delete process.env.OPENROUTER_API_KEY;
  else process.env.OPENROUTER_API_KEY = previousKey;
});

describe("surprisingKeySources", () => {
  test("says nothing when a key is simply exported in the shell", () => {
    process.env.OPENROUTER_API_KEY = "sk-from-shell";
    expect(surprisingKeySources(loaded())).toEqual([]);
  });

  test("says nothing when there is no key at all", () => {
    expect(surprisingKeySources(loaded())).toEqual([]);
  });

  test("says nothing when the stored key is the one being used", () => {
    const notes = surprisingKeySources(loaded({ credentialProviders: ["openrouter"] }));
    expect(notes).toEqual([]);
  });

  test("names the file when the variable comes from .env in the workspace", () => {
    process.env.OPENROUTER_API_KEY = "sk-in-workspace";
    const notes = surprisingKeySources(loaded({ workspaceEnvKeys: ["OPENROUTER_API_KEY"] }));
    expect(notes).toHaveLength(1);
    expect(notes[0]).toContain("/work/project/.env");
    expect(notes[0]).toContain("without asking");
  });

  test("says the stored key is being ignored, which is the one that reads as a bug", () => {
    process.env.OPENROUTER_API_KEY = "sk-from-shell";
    const notes = surprisingKeySources(loaded({ credentialProviders: ["openrouter"] }));
    expect(notes).toHaveLength(1);
    expect(notes[0]).toContain("being ignored");
  });

  test("both at once are both reported", () => {
    process.env.OPENROUTER_API_KEY = "sk-in-workspace";
    const notes = surprisingKeySources(
      loaded({
        credentialProviders: ["openrouter"],
        workspaceEnvKeys: ["OPENROUTER_API_KEY"],
      }),
    );
    expect(notes).toHaveLength(2);
  });

  test("no note ever carries the key itself", () => {
    process.env.OPENROUTER_API_KEY = "sk-must-not-appear";
    const notes = surprisingKeySources(
      loaded({
        credentialProviders: ["openrouter"],
        workspaceEnvKeys: ["OPENROUTER_API_KEY"],
      }),
    );
    expect(notes.join("\n")).not.toContain("sk-must-not-appear");
  });
});
