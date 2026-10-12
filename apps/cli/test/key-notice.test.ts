import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { configSchema, type LoadedConfig } from "@wraith-ai/core";
import { surprisingKeySources } from "../src/key-notice";

/**
 * Silence is the assertion that matters most here. A note printed on every run
 * is a note nobody reads, and the ordinary case — one key, exported in a
 * shell — has to stay quiet.
 */

const previousKey = process.env.OPENROUTER_API_KEY;
const previousSearchKey = process.env.EXA_API_KEY;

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
    serviceKeys: {},
    workspaceEnvKeys: [],
    ...overrides,
  };
}

beforeEach(() => {
  delete process.env.OPENROUTER_API_KEY;
  delete process.env.EXA_API_KEY;
});

afterEach(() => {
  if (previousKey === undefined) delete process.env.OPENROUTER_API_KEY;
  else process.env.OPENROUTER_API_KEY = previousKey;
  if (previousSearchKey === undefined) delete process.env.EXA_API_KEY;
  else process.env.EXA_API_KEY = previousSearchKey;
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

  // The run withholds that key, so a note about using it would be untrue.
  test("says nothing about a key in a distrusted project's .env, which is not used", () => {
    process.env.OPENROUTER_API_KEY = "sk-in-workspace";
    const notes = surprisingKeySources(
      loaded({ project: "untrusted", workspaceEnvKeys: ["OPENROUTER_API_KEY"] }),
    );
    expect(notes).toEqual([]);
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

  /** Web search's key is nobody's provider, and surprises in the same two ways. */
  describe("the web search key", () => {
    test("exported in the shell, with no competitor, says nothing", () => {
      process.env.EXA_API_KEY = "exa-from-shell";
      expect(surprisingKeySources(loaded())).toEqual([]);
    });

    test("from a .env in the workspace, the file is named", () => {
      process.env.EXA_API_KEY = "exa-in-workspace";
      const notes = surprisingKeySources(loaded({ workspaceEnvKeys: ["EXA_API_KEY"] }));
      expect(notes).toHaveLength(1);
      expect(notes[0]).toContain("using EXA_API_KEY from /work/project/.env");
      expect(notes[0]).not.toContain("exa-in-workspace");
    });

    test("overruling a stored one, it says the stored one is ignored", () => {
      process.env.EXA_API_KEY = "exa-from-shell";
      const notes = surprisingKeySources(loaded({ serviceKeys: { exa: "exa-stored" } }));
      expect(notes).toHaveLength(1);
      expect(notes[0]).toContain("the key stored for exa is being ignored");
      expect(notes[0]).not.toContain("exa-stored");
    });

    test("with search switched off there is nothing to say about a key nobody uses", () => {
      process.env.EXA_API_KEY = "exa-in-workspace";
      const off = configSchema.parse({ web: { search: { enabled: false } } });
      expect(
        surprisingKeySources(loaded({ config: off, workspaceEnvKeys: ["EXA_API_KEY"] })),
      ).toEqual([]);
    });
  });
});
