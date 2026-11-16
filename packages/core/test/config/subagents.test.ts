import { afterEach, describe, expect, test } from "bun:test";
import { makeTempDir, type TempDir } from "@wraith-ai/testing";
import { loadSubagents, parseSubagent } from "../../src/config/subagents";

/**
 * L3 — kinds of agent written as files, on a real directory. Most of these are
 * about what is refused: a header read wrong gives an agent nobody wrote, with
 * tools nobody chose.
 */

let tmp: TempDir | undefined;
afterEach(() => {
  tmp?.cleanup();
  tmp = undefined;
});

const file = (header: string, body = "You review code.") => `---\n${header}\n---\n${body}\n`;

describe("one file", () => {
  test("a description and a prompt are an agent; everything else is left to the defaults", () => {
    expect(parseSubagent(file("description: Reviews a change."))).toEqual({
      description: "Reviews a change.",
      system: "You review code.",
    });
  });

  test("the rest of the header says what the agent may use and what it runs on", () => {
    const agent = parseSubagent(
      file(
        [
          "description: Reviews a change.",
          "tools: read_file, grep,glob",
          "model: cheap",
          "reasoning: low",
          "maxSteps: 30",
        ].join("\n"),
      ),
    );

    expect(agent).toEqual({
      description: "Reviews a change.",
      system: "You review code.",
      tools: ["read_file", "grep", "glob"],
      model: "cheap",
      reasoning: "low",
      maxSteps: 30,
    });
  });

  test("a colon in a value belongs to the value, and quotes somebody added are dropped", () => {
    const agent = parseSubagent(
      file(['description: "Use it: after every edit."', "model: 'openrouter:vendor/model'"].join("\n")),
    );

    expect(agent.description).toBe("Use it: after every edit.");
    expect(agent.model).toBe("openrouter:vendor/model");
  });

  test("the prompt is everything under the header, as written", () => {
    const agent = parseSubagent(file("description: x", "First line.\n\n---\n\nAfter a rule."));
    expect(agent.system).toBe("First line.\n\n---\n\nAfter a rule.");
  });

  test("blank lines, comments and a list in brackets are read; Windows line ends too", () => {
    const text = ["---", "# what it is for", "", "description: x", "tools: [read_file, grep]", "---", "Prompt."].join(
      "\r\n",
    );

    expect(parseSubagent(text)).toEqual({ description: "x", system: "Prompt.", tools: ["read_file", "grep"] });
  });

  // A mistyped `tool:` read as nothing would give the agent every tool.
  test.each([
    ["no header", "You review code.", "line 1: expected `---`"],
    ["a header left open", "---\ndescription: x\nYou review code.", "never closed"],
    ["no description", file("model: cheap"), "no `description`"],
    ["no prompt", file("description: x", ""), "no prompt under the header"],
    ["an unknown key", file("description: x\ntool: grep"), "line 3: unknown key `tool`"],
    ["a key given twice", file("description: x\ndescription: y"), "line 3: `description` is given twice"],
    ["a list over several lines", file("description: x\ntools:\n  - grep"), "line 3: `tools` needs its value on the same line"],
    ["a value over several lines", file("description: >\n  long text"), "line 2: `description` needs its value"],
    ["a line that is no key", file("description: x\njust words"), "line 3: expected `key: value`"],
    ["an effort nobody knows", file("description: x\nreasoning: maximum"), '`reasoning` is "maximum"'],
    ["a step limit that is no number", file("description: x\nmaxSteps: many"), '`maxSteps` is "many"'],
    ["an empty tool name", file("description: x\ntools: grep,,glob"), "`tools` has an empty name"],
  ])("%s is refused, and the reason says where", (_what, text, reason) => {
    expect(() => parseSubagent(text)).toThrow(reason);
  });
});

describe("directories of them", () => {
  test("each file is an agent named after it; what is not such a file is left alone", async () => {
    tmp = makeTempDir("wraith-agents-");
    tmp.write({
      "agents/reviewer.md": file("description: Reviews."),
      "agents/doc-writer.md": file("description: Writes docs."),
      "agents/notes.txt": "not an agent",
      "agents/deeper/hidden.md": file("description: Not read."),
    });

    const { agents, skipped } = await loadSubagents([tmp.file("agents")]);

    expect(Object.keys(agents).sort()).toEqual(["doc-writer", "reviewer"]);
    expect(skipped).toEqual([]);
  });

  test("a later directory's agent stands in for an earlier one's of the same name", async () => {
    tmp = makeTempDir("wraith-agents-");
    tmp.write({
      "user/reviewer.md": file("description: The user's."),
      "user/helper.md": file("description: Only the user's."),
      "project/reviewer.md": file("description: The project's."),
    });

    const { agents } = await loadSubagents([tmp.file("user"), tmp.file("project")]);

    expect(agents.reviewer?.description).toBe("The project's.");
    expect(agents.helper?.description).toBe("Only the user's.");
  });

  test("a file that gives no agent is said, with its path and why, and costs nobody else theirs", async () => {
    tmp = makeTempDir("wraith-agents-");
    tmp.write({
      "agents/broken.md": file("description: x\ntool: grep"),
      "agents/Bad Name.md": file("description: x"),
      "agents/fine.md": file("description: Fine."),
    });

    const { agents, skipped } = await loadSubagents([tmp.file("agents")]);

    expect(Object.keys(agents)).toEqual(["fine"]);
    expect(skipped).toEqual([
      { path: tmp.file("agents/Bad Name.md"), reason: expect.stringContaining("the file's name is the agent's") },
      { path: tmp.file("agents/broken.md"), reason: "line 3: unknown key `tool`; known: description, tools, model, reasoning, maxSteps" },
    ]);
  });

  test("a directory that is not there is nobody's mistake", async () => {
    tmp = makeTempDir("wraith-agents-");
    expect(await loadSubagents([tmp.file("nowhere")])).toEqual({ agents: {}, skipped: [] });
  });
});
