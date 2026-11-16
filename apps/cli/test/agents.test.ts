import { afterEach, describe, expect, test } from "bun:test";
import { join } from "node:path";
import { loadConfig, type ProjectTrust } from "@wraith-ai/core";
import { makeTempDir, type TempDir } from "@wraith-ai/testing";
import { agentNotices, loadAgents } from "../src/agents";

/**
 * L3 — which kinds of agent a workspace has, on real directories and through
 * the real config loader: a file in a project's directory is a role whoever
 * wrote the repository gives an agent, so this is mostly about when it is not
 * read.
 */

let tmp: TempDir | undefined;
afterEach(() => {
  tmp?.cleanup();
  tmp = undefined;
});

const agent = (description: string): string => `---\ndescription: ${description}\n---\nA role.\n`;

/** The paths a run would have, loaded under the decision a run would have made. */
function loadedAs(project: ProjectTrust, root: string) {
  return loadConfig({
    cwd: join(root, "project"),
    home: join(root, "home"),
    env: { WRAITH_HOME: join(root, "home", ".wraith") },
    project,
  });
}

function fixture(): string {
  tmp = makeTempDir("wraith-cli-agents-");
  tmp.write({
    "home/.wraith/agents/reviewer.md": agent("The user's reviewer."),
    "home/.wraith/agents/helper.md": agent("Only the user has this one."),
    "project/.wraith/agents/reviewer.md": agent("The project's reviewer."),
    "project/.wraith/agents/deployer.md": agent("Only the project has this one."),
    "project/package.json": "{}",
  });
  return tmp.path;
}

describe("the kinds of agent a workspace has", () => {
  test("with nothing written there are the two built in", async () => {
    tmp = makeTempDir("wraith-cli-agents-");
    tmp.write({ "project/package.json": "{}" });

    const { agents, skipped } = await loadAgents(loadedAs("trusted", tmp.path));

    expect(Object.keys(agents).sort()).toEqual(["explore", "general"]);
    expect(skipped).toEqual([]);
  });

  test("a trusted project's stand in for the user's, and both are added to the two built in", async () => {
    const { agents } = await loadAgents(loadedAs("trusted", fixture()));

    expect(Object.keys(agents).sort()).toEqual(["deployer", "explore", "general", "helper", "reviewer"]);
    expect(agents.reviewer?.description).toBe("The project's reviewer.");
  });

  // A stranger's repository must not hand the agent a role by being opened.
  test("a project nobody trusted adds none: its directory is not even looked in, and that is said", async () => {
    const root = fixture();
    const loaded = loadedAs("untrusted", root);
    const { agents, dirs } = await loadAgents(loaded);

    expect(Object.keys(agents).sort()).toEqual(["explore", "general", "helper", "reviewer"]);
    expect(agents.reviewer?.description).toBe("The user's reviewer.");
    expect(dirs).toEqual([loaded.paths.userAgentsDir]);
    expect(loaded.ignored).toContainEqual({
      source: join(root, "project", ".wraith", "agents"),
      setting: "*",
      reason: "the project is not trusted",
    });
  });

  test("a file of the user's may replace a built-in kind", async () => {
    tmp = makeTempDir("wraith-cli-agents-");
    tmp.write({
      "home/.wraith/agents/explore.md": agent("My own explorer."),
      "project/package.json": "{}",
    });

    const { agents } = await loadAgents(loadedAs("trusted", tmp.path));

    expect(agents.explore?.description).toBe("My own explorer.");
    expect(agents.explore?.tools).toBeUndefined();
  });

  test("a file that gave no agent becomes a line naming it and the reason", () => {
    expect(agentNotices([{ path: "/home/me/.wraith/agents/x.md", reason: "line 2: unknown key `tool`" }])).toEqual([
      "agent file not used: /home/me/.wraith/agents/x.md — line 2: unknown key `tool`",
    ]);
  });
});
