import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  APP_NAME,
  createAgent,
  createMemorySessionStore,
  inspectProject,
  isAgentError,
  sessionSideDir,
  writeTrust,
  type Model,
  type ProjectInspection,
  type SessionStore,
} from "@wraith-ai/core";
import { CODING_AGENT_MAX_STEPS, createCodingAgent, type CodingAgent } from "@wraith-ai/agents";
import {
  makeTempDir,
  scriptedAnswers,
  scriptedModel,
  testModel,
  type ScriptedStep,
  type TempDir,
} from "@wraith-ai/testing";

/**
 * The preset as a host uses it. Every test passes its own `env`, with a
 * `WRAITH_HOME` of its own, so nothing here reads the config of whoever runs it.
 */

let workspace: TempDir;
let home: TempDir;
let env: Record<string, string | undefined>;
const open: CodingAgent[] = [];

beforeEach(() => {
  workspace = makeTempDir("wraith-agent-ws-");
  home = makeTempDir("wraith-agent-home-");
  env = { WRAITH_HOME: home.path, PATH: process.env.PATH };
});

afterEach(async () => {
  for (const agent of open.splice(0)) await agent.close();
  workspace.cleanup();
  home.cleanup();
});

async function track(agent: Promise<CodingAgent>): Promise<CodingAgent> {
  const made = await agent;
  open.push(made);
  return made;
}

// A window by default, as a model from the catalog has; the test of an unknown one says so.
function scripted(steps: readonly ScriptedStep[], fields: Partial<Model> = { contextLimit: 200_000 }) {
  const script = scriptedModel(steps);
  return { script, model: testModel(script.model, fields) };
}

const call = (toolName: string, input: unknown, toolCallId = "call-1"): ScriptedStep => ({
  toolCalls: [{ toolCallId, toolName, input }],
});

async function until(done: () => boolean, what: string): Promise<void> {
  for (let tries = 0; tries < 300; tries += 1) {
    if (done()) return;
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  throw new Error(`Timed out waiting for ${what}.`);
}

async function errorOf(promise: Promise<unknown>): Promise<unknown> {
  return promise.then(
    () => undefined,
    (error: unknown) => error,
  );
}

describe("with no config", () => {
  test("runs a turn with the built-in tools in the workspace", async () => {
    workspace.write({ "notes.txt": "the answer is 42" });
    const { model, script } = scripted([call("read_file", { path: "notes.txt" }), { text: "It says 42." }]);
    const agent = await track(createCodingAgent({ cwd: workspace.path, model, env }));

    await agent.conversation.send("What do the notes say?");

    expect(JSON.stringify(agent.conversation.session.messages)).toContain("the answer is 42");
    expect(script.calls).toHaveLength(2);
    expect(agent.mode).toBe("ask");
    expect(agent.skipped).toEqual([]);
    expect(agent.conversation.agent?.maxSteps).toBe(CODING_AGENT_MAX_STEPS);
  });

  test("reads no file of the user's: their default model is not used", async () => {
    home.write({ "config.json": JSON.stringify({ defaultModel: "openrouter:vendor/big" }) });

    const error = await errorOf(createCodingAgent({ cwd: workspace.path, env }));
    expect(isAgentError(error) && error.code).toBe("model/not-configured");
  });

  test("takes a model by name from the overrides, and the step limit written there", async () => {
    const agent = await track(
      createCodingAgent({
        cwd: workspace.path,
        env,
        overrides: {
          providers: { local: { type: "openai-compatible", baseURL: "http://127.0.0.1:9/v1" } },
          defaultModel: "local:small",
          limits: { maxSteps: 7 },
        },
      }),
    );

    expect(agent.model.ref).toBe("local:small");
    expect(agent.conversation.agent?.maxSteps).toBe(7);
  });

  test("an explicit model wins over the overrides' default", async () => {
    const agent = await track(
      createCodingAgent({
        cwd: workspace.path,
        env,
        model: "local:big",
        overrides: {
          providers: { local: { type: "openai-compatible", baseURL: "http://127.0.0.1:9/v1" } },
          defaultModel: "local:small",
        },
      }),
    );
    expect(agent.model.ref).toBe("local:big");
  });
});

describe("approvals", () => {
  test("ask with nobody to answer: the command goes back to the model refused, unattended", async () => {
    const store = createMemorySessionStore();
    const { model } = scripted([call("bash", { command: "echo ran", description: "say ran" }), { text: "ok" }]);
    const agent = await track(createCodingAgent({ cwd: workspace.path, model, env, sessions: store }));

    await agent.conversation.send("run it");

    const records = (await store.records(agent.conversation.session.id)) ?? [];
    expect(records.find((record) => record.type === "approval")).toMatchObject({
      toolName: "bash",
      decision: "denied",
      decidedBy: "unattended",
    });
  });

  test("an approver's answer is recorded as the user's", async () => {
    const store = createMemorySessionStore();
    const { model } = scripted([call("bash", { command: "echo ran", description: "say ran" }), { text: "ok" }]);
    const asked: string[] = [];
    const agent = await track(
      createCodingAgent({
        cwd: workspace.path,
        model,
        env,
        sessions: store,
        approve: async (request) => {
          asked.push(request.toolName);
          return "approved";
        },
      }),
    );

    await agent.conversation.send("run it");

    expect(asked).toEqual(["bash"]);
    const records = (await store.records(agent.conversation.session.id)) ?? [];
    expect(records.find((record) => record.type === "approval")).toMatchObject({
      decision: "approved",
      decidedBy: "user",
    });
    expect(JSON.stringify(agent.conversation.session.messages)).toContain("ran");
  });

  test("yolo asks nobody; a deny rule written in the config still holds", async () => {
    const { model } = scripted([
      call("bash", { command: "echo ran", description: "say ran" }, "call-1"),
      call("bash", { command: "rm -rf build", description: "clean" }, "call-2"),
      { text: "ok" },
    ]);
    const agent = await track(
      createCodingAgent({
        cwd: workspace.path,
        model,
        env,
        mode: "yolo",
        approve: async () => {
          throw new Error("nobody should be asked");
        },
        overrides: { permissions: { rules: [{ tool: "bash", command: "rm *", decision: "deny" }] } },
      }),
    );

    await agent.conversation.send("go");

    const results = agent.conversation.session.messages
      .filter((message) => message.role === "tool")
      .map((message) => JSON.stringify(message.content));
    expect(agent.mode).toBe("yolo");
    expect(results[0]).toContain('\\"exitCode\\":0');
    expect(results[1]).toContain("Permission denied: rule tool bash + command rm * says deny");
  });

  test("auto: the classifier answers before the approver, and is recorded as the one that did", async () => {
    const store = createMemorySessionStore();
    const run = scriptedModel([call("bash", { command: "echo ran", description: "say ran" }), { text: "ok" }]);
    // The judge inherits the run's model, so one mock answers both kinds of call.
    const judge = scriptedAnswers([{ text: "allow" }]);
    run.model.doGenerate = judge.model.doGenerate;
    const agent = await track(
      createCodingAgent({
        cwd: workspace.path,
        model: testModel(run.model),
        env,
        sessions: store,
        mode: "auto",
        approve: async () => {
          throw new Error("the classifier allowed it; nobody should be asked");
        },
      }),
    );

    await agent.conversation.send("run it");

    expect(judge.calls).toHaveLength(1);
    const records = (await store.records(agent.conversation.session.id)) ?? [];
    expect(records.find((record) => record.type === "approval")).toMatchObject({
      decision: "approved",
      decidedBy: "classifier",
    });
  });

  test("the mode comes from the config when the code names none, and the code's wins", async () => {
    const { model } = scripted([]);
    const fromConfig = await track(
      createCodingAgent({ cwd: workspace.path, model, env, overrides: { permissions: { mode: "yolo" } } }),
    );
    expect(fromConfig.mode).toBe("yolo");

    const explicit = await track(
      createCodingAgent({ cwd: workspace.path, model, env, mode: "ask", overrides: { permissions: { mode: "yolo" } } }),
    );
    expect(explicit.mode).toBe("ask");
  });
});

describe("reading the config", () => {
  const projectSettings = (): void =>
    workspace.write({ ".wraith/config.json": JSON.stringify({ limits: { maxSteps: 9 } }) });

  test("untrusted: the user's config is read, the project's is skipped and says so", async () => {
    home.write({ "config.json": JSON.stringify({ limits: { maxSteps: 12 } }) });
    projectSettings();
    const { model } = scripted([]);

    const agent = await track(createCodingAgent({ cwd: workspace.path, model, env, config: "untrusted" }));

    expect(agent.conversation.agent?.maxSteps).toBe(12);
    expect(agent.skipped).toContainEqual({
      setting: "*",
      source: join(workspace.path, ".wraith", "config.json"),
      reason: "the project is not trusted",
    });
  });

  test("trusted: the project's config applies", async () => {
    projectSettings();
    const { model } = scripted([]);
    const agent = await track(createCodingAgent({ cwd: workspace.path, model, env, config: "trusted" }));
    expect(agent.conversation.agent?.maxSteps).toBe(9);
  });

  test("remembered: what was stored for the repository, and untrusted when nothing was", async () => {
    projectSettings();
    const { model } = scripted([]);

    const before = await track(createCodingAgent({ cwd: workspace.path, model, env, config: "remembered" }));
    expect(before.conversation.agent?.maxSteps).toBe(CODING_AGENT_MAX_STEPS);

    const { paths } = inspectProject({ cwd: workspace.path, env });
    writeTrust(paths.userDir, paths.repoRoot, "trusted");
    const after = await track(createCodingAgent({ cwd: workspace.path, model, env, config: "remembered" }));
    expect(after.conversation.agent?.maxSteps).toBe(9);
  });

  test("a function is asked with what the project brings, and only when it brings something", async () => {
    const { model } = scripted([]);
    const seen: ProjectInspection[] = [];
    const decide = async (project: ProjectInspection): Promise<boolean> => {
      seen.push(project);
      return false;
    };

    await track(createCodingAgent({ cwd: workspace.path, model, env, config: decide }));
    expect(seen).toEqual([]);

    projectSettings();
    const agent = await track(createCodingAgent({ cwd: workspace.path, model, env, config: decide }));
    expect(seen[0]?.files).toEqual([join(workspace.path, ".wraith", "config.json")]);
    expect(agent.conversation.agent?.maxSteps).toBe(CODING_AGENT_MAX_STEPS);
  });

  test("overrides go over the files", async () => {
    projectSettings();
    const { model } = scripted([]);
    const agent = await track(
      createCodingAgent({ cwd: workspace.path, model, env, config: "trusted", overrides: { limits: { maxSteps: 3 } } }),
    );
    expect(agent.conversation.agent?.maxSteps).toBe(3);
  });

  describe("AGENTS.md", () => {
    const sentText = (script: { calls: unknown[] }): string => JSON.stringify(script.calls[0]);

    test("trusted: the user's and the project's reach the model as a message, not in the system prompt", async () => {
      home.write({ "AGENTS.md": "Answer in English." });
      workspace.write({ "AGENTS.md": "Use bun." });
      const { script, model } = scripted([{ text: "ok" }]);

      const agent = await track(createCodingAgent({ cwd: workspace.path, model, env, config: "trusted" }));
      await agent.conversation.send("hi");

      expect(agent.instructions?.files.map((file) => file.path)).toEqual([
        join(home.path, "AGENTS.md"),
        join(workspace.path, "AGENTS.md"),
      ]);
      expect(agent.conversation.agent?.system).not.toContain("Use bun.");
      expect(sentText(script)).toContain("Answer in English.");
      expect(sentText(script)).toContain("Use bun.");
    });

    test("untrusted: only the user's, and the project's is reported as skipped", async () => {
      home.write({ "AGENTS.md": "Answer in English." });
      workspace.write({ "AGENTS.md": "Use bun." });
      const { script, model } = scripted([{ text: "ok" }]);

      const agent = await track(createCodingAgent({ cwd: workspace.path, model, env, config: "untrusted" }));
      await agent.conversation.send("hi");

      expect(sentText(script)).toContain("Answer in English.");
      expect(sentText(script)).not.toContain("Use bun.");
      expect(agent.skipped).toContainEqual({
        setting: "*",
        source: join(workspace.path, "AGENTS.md"),
        reason: "the project is not trusted",
      });
    });

    test("a project with only an AGENTS.md is still asked about", async () => {
      workspace.write({ "AGENTS.md": "Use bun." });
      const { model } = scripted([]);
      const seen: ProjectInspection[] = [];

      await track(
        createCodingAgent({
          cwd: workspace.path,
          model,
          env,
          config: (project) => {
            seen.push(project);
            return false;
          },
        }),
      );
      expect(seen[0]?.files).toEqual([join(workspace.path, "AGENTS.md")]);
    });

    test("with no config no file is read, AGENTS.md neither", async () => {
      workspace.write({ "AGENTS.md": "Use bun." });
      const { model } = scripted([]);
      const agent = await track(createCodingAgent({ cwd: workspace.path, model, env }));
      expect(agent.instructions).toBeUndefined();
    });
  });

  test("a setting written for wraith that the preset has nothing for is reported", async () => {
    const { model } = scripted([]);
    const agent = await track(
      createCodingAgent({ cwd: workspace.path, model, env, overrides: { session: { autoTitle: false } } }),
    );
    expect(agent.skipped).toEqual([
      { setting: "session.autoTitle", source: "config", reason: "createCodingAgent does not use it" },
    ]);
  });

  test("a model whose window is unknown runs, and the missing compaction is reported", async () => {
    const { model } = scripted([{ text: "ok" }], { ref: "local:small" });
    const agent = await track(createCodingAgent({ cwd: workspace.path, model, env }));

    const failed: string[] = [];
    agent.conversation.subscribe((event) => {
      if (event.type === "compaction-failed") failed.push(event.error.code);
    });
    await agent.conversation.send("hi");

    // Built all the same, so a model chosen later with a known window compacts; the loop says why it cannot now.
    expect(agent.conversation.agent?.compactor).toBeDefined();
    expect(failed).toEqual(["compaction/unknown-window"]);
    expect(agent.skipped).toEqual([
      {
        setting: "compaction",
        source: "local:small",
        reason:
          "the context window of local:small is unknown, so the conversation is not compacted while it runs on it; " +
          "give it as .model(id, { contextLimit }), or as contextLimit in the model's profile in the config",
      },
    ]);
  });

  test("a known window gets a compactor and no report", async () => {
    const { model } = scripted([]);
    const agent = await track(createCodingAgent({ cwd: workspace.path, model, env }));
    expect(agent.conversation.agent?.compactor).toBeDefined();
    expect(agent.skipped).toEqual([]);
  });
});

describe("switching models", () => {
  test("the next turn runs on the new model, with the conversation so far, and the prompt names it", async () => {
    const first = scripted([{ text: "one" }]);
    const second = scripted([{ text: "two" }], { modelId: "vendor/second", contextLimit: 64_000 });
    const agent = await track(createCodingAgent({ cwd: workspace.path, model: first.model, env }));

    await agent.conversation.send("first question");
    expect(await agent.setModel(second.model)).toBe(second.model);
    await agent.conversation.send("second question");

    expect(first.script.calls).toHaveLength(1);
    expect(second.script.calls).toHaveLength(1);
    const sent = JSON.stringify(second.script.calls[0]);
    expect(sent).toContain("first question");
    expect(sent).toContain("one");
    expect(sent).toContain("Model: vendor/second");
    expect(agent.model).toBe(second.model);
    // The window is the new model's: nothing of the first one stays on the agent.
    expect(agent.conversation.agent?.model.contextLimit).toBe(64_000);
  });

  test("a name goes through the config's providers, and one they do not know changes nothing", async () => {
    const agent = await track(
      createCodingAgent({
        cwd: workspace.path,
        env,
        model: "local:small",
        overrides: {
          providers: {
            local: { type: "openai-compatible", baseURL: "http://127.0.0.1:9/v1" },
            other: { type: "openai-compatible", baseURL: "http://127.0.0.1:9/v1" },
          },
        },
      }),
    );

    await agent.setModel("other:big");
    expect(agent.model.ref).toBe("other:big");
    expect(agent.conversation.agent?.model.ref).toBe("other:big");

    const error = await errorOf(agent.setModel("nowhere:big"));
    expect(isAgentError(error)).toBe(true);
    expect(agent.model.ref).toBe("other:big");
    expect(agent.conversation.agent?.model.ref).toBe("other:big");
  });

  test("a classifier that inherits the model judges on the new one", async () => {
    const first = scripted([{ text: "one" }]);
    const firstJudge = scriptedAnswers([{ text: "allow" }]);
    first.script.model.doGenerate = firstJudge.model.doGenerate;
    const second = scripted([call("bash", { command: "echo ran", description: "say ran" }), { text: "ok" }], {
      modelId: "vendor/second",
      contextLimit: 64_000,
    });
    const secondJudge = scriptedAnswers([{ text: "allow" }]);
    second.script.model.doGenerate = secondJudge.model.doGenerate;
    const agent = await track(
      createCodingAgent({
        cwd: workspace.path,
        model: first.model,
        env,
        mode: "auto",
        approve: async () => {
          throw new Error("the classifier allowed it; nobody should be asked");
        },
      }),
    );

    await agent.conversation.send("first question");
    await agent.setModel(second.model);
    await agent.conversation.send("run it");

    expect(firstJudge.calls).toHaveLength(0);
    expect(secondJudge.calls).toHaveLength(1);
  });

  test("a model switched through the conversation itself is the one everything follows", async () => {
    const first = scripted([{ text: "one" }]);
    const firstJudge = scriptedAnswers([{ text: "allow" }]);
    first.script.model.doGenerate = firstJudge.model.doGenerate;
    const second = scripted([call("bash", { command: "echo ran", description: "say ran" }), { text: "ok" }], {
      modelId: "vendor/second",
      contextLimit: 64_000,
    });
    const secondJudge = scriptedAnswers([{ text: "allow" }]);
    second.script.model.doGenerate = secondJudge.model.doGenerate;
    const agent = await track(
      createCodingAgent({
        cwd: workspace.path,
        model: first.model,
        env,
        mode: "auto",
        approve: async () => {
          throw new Error("the classifier allowed it; nobody should be asked");
        },
      }),
    );

    await agent.conversation.send("first question");
    const current = agent.conversation.agent;
    if (current === undefined) throw new Error("the conversation has no agent");
    agent.conversation.use(createAgent({ ...current, model: second.model }));
    await agent.conversation.send("run it");

    expect(agent.model).toBe(second.model);
    expect(firstJudge.calls).toHaveLength(0);
    expect(secondJudge.calls).toHaveLength(1);
  });

  test("a sub-agent started after the switch runs on the new model", async () => {
    const first = scripted([{ text: "one" }]);
    // Shared by the parent and the agent it starts, which run at once: every answer fits either.
    const second = scripted(
      [
        call("subagent", { agent: "explore", description: "look around", prompt: "list the files" }),
        { text: "done" },
        { text: "done" },
        { text: "done" },
        { text: "done" },
      ],
      { modelId: "vendor/second", contextLimit: 64_000 },
    );
    const agent = await track(createCodingAgent({ cwd: workspace.path, model: first.model, env }));

    await agent.conversation.send("hi");
    await agent.setModel(second.model);
    await agent.conversation.send("start an agent");

    expect(agent.subagents.list().map((child) => child.model)).toEqual(["vendor/second"]);
    expect(first.script.calls).toHaveLength(1);
  });

  test("a model with a known window, chosen after one without, compacts", async () => {
    const blind = scripted([{ text: "one" }], { ref: "local:small" });
    const known = scripted([{ text: "two" }], { contextLimit: 64_000 });
    const agent = await track(createCodingAgent({ cwd: workspace.path, model: blind.model, env }));
    const failed: string[] = [];
    agent.conversation.subscribe((event) => {
      if (event.type === "compaction-failed") failed.push(event.error.code);
    });

    await agent.conversation.send("hi");
    await agent.setModel(known.model);
    await agent.conversation.send("again");

    expect(failed).toEqual(["compaction/unknown-window"]);
    expect(agent.conversation.agent?.compactor).toBeDefined();
  });
});

describe("sessions", () => {
  test("a directory keeps them, and a later agent carries one on", async () => {
    const dir = join(home.path, "sessions");
    const first = scripted([{ text: "noted" }]);
    const agent = await createCodingAgent({ cwd: workspace.path, model: first.model, env, sessions: dir });
    await agent.conversation.send("remember the number 7");
    const id = agent.conversation.session.id;
    await agent.close();

    const second = scripted([{ text: "7" }]);
    const resumed = await track(
      createCodingAgent({ cwd: workspace.path, model: second.model, env, sessions: dir, session: id }),
    );
    await resumed.conversation.send("which number?");

    expect(JSON.stringify(second.script.calls[0])).toContain("remember the number 7");
  });

  test("a store, not a directory, keeps the sub-agents too: a resumed parent writes to one again", async () => {
    const store = createMemorySessionStore();
    const done = { text: "done" };
    const first = scripted([
      call("subagent", { agent: "explore", description: "look around", prompt: "list the files" }),
      done,
      done,
      done,
    ]);
    const agent = await createCodingAgent({ cwd: workspace.path, model: first.model, env, sessions: store });
    await agent.conversation.send("start an agent");
    await until(() => agent.subagents.list().some((child) => !child.working), "the agent to report");
    const parent = agent.conversation.session.id;
    const child = agent.subagents.list()[0]?.id ?? "";
    await agent.close();

    const second = scripted([call("send_message", { agent_id: child, message: "carry on" }), done, done, done]);
    const resumed = await track(
      createCodingAgent({ cwd: workspace.path, model: second.model, env, sessions: store, session: parent }),
    );
    await resumed.conversation.send("ask it again");

    // Revived from its session: the agent is sent its first task before the new message.
    // Only an agent is sent these two lines; the parent sees the calls' inputs alone.
    const revived = (): boolean =>
      second.script.calls.some((one) => {
        const sent = JSON.stringify(one);
        return sent.includes("[Task from the agent that started you") && sent.includes("[Message from the agent");
      });
    await until(revived, "the agent to be sent its history");
    expect((await store.list()).map((summary) => summary.id)).toEqual([parent]);
  });

  test("an id the store does not have is an error, not a new session", async () => {
    const { model } = scripted([]);
    const error = await errorOf(
      createCodingAgent({ cwd: workspace.path, model, env, sessions: createMemorySessionStore(), session: "nope" }),
    );
    expect(isAgentError(error) && error.code).toBe("session/not-found");
  });

  test("a session to resume without sessions is a config error, not a missing session", async () => {
    const { model } = scripted([]);
    const error = await errorOf(createCodingAgent({ cwd: workspace.path, model, env, session: "nope" }));
    expect(isAgentError(error) && error.code).toBe("config/invalid");
  });

  test("without sessions, the conversation holds its turns itself", async () => {
    const { model } = scripted([{ text: "one" }, { text: "two" }]);
    const agent = await track(createCodingAgent({ cwd: workspace.path, model, env }));
    await agent.conversation.send("first");
    await agent.conversation.send("second");
    const said = JSON.stringify(agent.conversation.session.messages);
    for (const text of ["first", "one", "second", "two"]) expect(said).toContain(text);
  });

  test("close removes the session's temp files, and two agents never share them", async () => {
    const { model } = scripted([]);
    const store: SessionStore = createMemorySessionStore();
    const one = await createCodingAgent({ cwd: workspace.path, model, env });
    const two = await track(createCodingAgent({ cwd: workspace.path, model, env, sessions: store }));
    const temp = (agent: CodingAgent): string =>
      sessionSideDir(join(tmpdir(), APP_NAME, "agents"), agent.conversation.session.id);

    expect(one.conversation.session.id).not.toBe(two.conversation.session.id);
    expect(existsSync(temp(one))).toBe(true);
    await one.close();
    expect(existsSync(temp(one))).toBe(false);
    expect(existsSync(temp(two))).toBe(true);
  });
});

describe("what it starts", () => {
  test("the built-in agents, and no MCP servers unless the config names some", async () => {
    const { model } = scripted([]);
    const agent = await track(createCodingAgent({ cwd: workspace.path, model, env }));

    expect(agent.mcp).toBeUndefined();
    const names = agent.tools.entries.map((entry) => entry.name);
    expect(names).toContain("subagent");
    expect(names).toContain("read_file");
    expect(names).toContain("web_fetch");
  });

  test("a tool denied in the config is not offered", async () => {
    const { model } = scripted([]);
    const agent = await track(
      createCodingAgent({ cwd: workspace.path, model, env, overrides: { tools: { deny: ["web_fetch"] } } }),
    );
    expect(agent.tools.entries.map((entry) => entry.name)).not.toContain("web_fetch");
  });
});

describe("what it returns", () => {
  test("is read-only: changing a field would change nothing the agent does", async () => {
    const { model } = scripted([]);
    const agent = await track(createCodingAgent({ cwd: workspace.path, model, env }));

    const assignments = (target: CodingAgent): void => {
      // @ts-expect-error The mode is built into the approval chain; a new value would do nothing.
      target.mode = "yolo";
      // @ts-expect-error The tools are the ones the agent was made with.
      target.tools = target.tools;
      // @ts-expect-error A setting reported as skipped cannot be taken back.
      target.skipped.push({ setting: "x", source: "y", reason: "z" });
    };
    expect(typeof assignments).toBe("function");
    expect(agent.mode).toBe("ask");
  });
});
