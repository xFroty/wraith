import { readFile, readdir } from "node:fs/promises";
import { basename, join } from "node:path";
import type { SubagentType } from "../tools/subagents";
import { AGENT_FILE_EXTENSION as EXTENSION } from "./paths";
import { reasoningEffortSchema } from "./schema";

/**
 * Kinds of agent a person wrote as files: one `<name>.md` each, a few
 * `key: value` lines between two `---`, and under them the agent's role.
 *
 * A host calls this and decides which directories to pass; nothing reads them
 * on its own. A project's directory is the host's to leave out when it does
 * not trust the project: a file here is a prompt its author controls.
 */

export interface SkippedSubagentFile {
  path: string;
  /** Why it gave no agent, with the line when a line is to blame. */
  reason: string;
}

export interface LoadedSubagents {
  agents: Record<string, SubagentType>;
  /** Files that gave no agent. Said, never dropped: a typo is otherwise an agent that never appears. */
  skipped: SkippedSubagentFile[];
}

const FENCE = "---";

/** The name goes into the tool's schema and its description, so it is kept plain. */
const NAME = /^[a-z][a-z0-9_-]*$/;

const KEYS = ["description", "tools", "model", "reasoning", "maxSteps"] as const;
type Key = (typeof KEYS)[number];

/**
 * Reads the directories in order; a later one's agent replaces an earlier
 * one's of the same name, so a project's can stand in for the user's. A
 * directory that is not there gives nothing.
 */
export async function loadSubagents(dirs: readonly string[]): Promise<LoadedSubagents> {
  const agents: Record<string, SubagentType> = {};
  const skipped: SkippedSubagentFile[] = [];

  for (const dir of dirs) {
    let names: string[];
    try {
      names = (await readdir(dir, { withFileTypes: true }))
        .filter((entry) => entry.isFile() && entry.name.endsWith(EXTENSION))
        .map((entry) => entry.name)
        .sort();
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") {
        skipped.push({ path: dir, reason: `cannot be read: ${reasonOf(error)}` });
      }
      continue;
    }

    for (const file of names) {
      const path = join(dir, file);
      const name = basename(file, EXTENSION);
      if (!NAME.test(name)) {
        skipped.push({
          path,
          reason: "the file's name is the agent's: lowercase letters, digits, `-` and `_`, starting with a letter",
        });
        continue;
      }
      try {
        agents[name] = parseSubagent(await readFile(path, "utf8"));
      } catch (error) {
        skipped.push({ path, reason: reasonOf(error) });
      }
    }
  }

  return { agents, skipped };
}

function reasonOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/**
 * One file. The header is not YAML: one `key: value` to a line, so a list or
 * a value over several lines is refused by name, never read wrong.
 */
export function parseSubagent(text: string): SubagentType {
  const lines = text.replace(/^﻿/, "").split(/\r?\n/);
  if (lines[0]?.trim() !== FENCE) throw new Error("line 1: expected `---` to open the header");
  const close = lines.findIndex((line, index) => index > 0 && line.trim() === FENCE);
  if (close === -1) throw new Error("the header is never closed with `---`");

  const header = new Map<Key, string>();
  for (let index = 1; index < close; index += 1) {
    const line = lines[index] ?? "";
    const at = `line ${String(index + 1)}`;
    if (line.trim() === "" || line.trim().startsWith("#")) continue;

    const match = /^([A-Za-z][A-Za-z0-9_]*)\s*:(.*)$/.exec(line);
    if (match === null) {
      throw new Error(`${at}: expected \`key: value\` on one line; lists and values over several lines are not read`);
    }
    const key = match[1] as string;
    if (!(KEYS as readonly string[]).includes(key)) {
      throw new Error(`${at}: unknown key \`${key}\`; known: ${KEYS.join(", ")}`);
    }
    if (header.has(key as Key)) throw new Error(`${at}: \`${key}\` is given twice`);

    const value = unquoted((match[2] as string).trim());
    if (value === "" || value === ">" || value === "|") {
      throw new Error(`${at}: \`${key}\` needs its value on the same line`);
    }
    header.set(key as Key, value);
  }

  const description = header.get("description");
  if (description === undefined) throw new Error("the header has no `description`");
  const system = lines.slice(close + 1).join("\n").trim();
  if (system === "") throw new Error("there is no prompt under the header");

  const agent: SubagentType = { description, system };

  const tools = header.get("tools");
  if (tools !== undefined) {
    const listed = tools.replace(/^\[(.*)\]$/, "$1").split(",").map((tool) => unquoted(tool.trim()));
    if (listed.some((tool) => tool === "")) throw new Error("`tools` has an empty name in it");
    agent.tools = listed;
  }

  const model = header.get("model");
  if (model !== undefined) agent.model = model;

  const reasoning = header.get("reasoning");
  if (reasoning !== undefined) {
    const parsed = reasoningEffortSchema.safeParse(reasoning);
    if (!parsed.success) {
      throw new Error(`\`reasoning\` is "${reasoning}"; known: ${reasoningEffortSchema.options.join(", ")}`);
    }
    agent.reasoning = parsed.data;
  }

  const maxSteps = header.get("maxSteps");
  if (maxSteps !== undefined) {
    if (!/^[1-9][0-9]*$/.test(maxSteps)) throw new Error(`\`maxSteps\` is "${maxSteps}"; it has to be a whole number above zero`);
    agent.maxSteps = Number(maxSteps);
  }

  return agent;
}

/** A value somebody quoted out of habit means what is between the quotes. */
function unquoted(value: string): string {
  const quoted = /^"(.*)"$/.exec(value) ?? /^'(.*)'$/.exec(value);
  return quoted === null ? value : (quoted[1] as string);
}
