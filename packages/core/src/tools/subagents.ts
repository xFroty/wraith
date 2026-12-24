import { Buffer } from "node:buffer";
import { z } from "zod";
import { createAgent } from "../agent/agent";
import { createCompactor, type Compactor } from "../agent/compact";
import { createConversation, type Conversation, type ConversationEvent } from "../agent/conversation";
import { createInbox, type InboxQueue } from "../agent/inbox";
import { hostMessage } from "../agent/messages";
import { TOOL_POLICY_GUIDANCE, composeSystemPrompt } from "../agent/prompts";
import { INHERIT_MODEL, reasoningEffortSchema, type ReasoningEffort } from "../config/schema";
import { AgentError, type SerializedError } from "../errors";
import type { FinishReason } from "../events/types";
import { noopLogger, type Logger } from "../logger";
import { toModel, type Model } from "../providers/model";
import type { ProviderRegistry } from "../providers/registry";
import type { AgentLanguageModel } from "../providers/types";
import { createSession, type Session } from "../session/session";
import type { SessionStore } from "../session/store";
import { defineTool, type Delegation, type ToolContext, type ToolTask } from "./define";
import { callLine } from "./describe";
import type { ToolSource } from "./source";
import { formatBytes, headOf, openSpill } from "./spill";
import { TASK_STOP_NAME, TASK_WAIT_NAME } from "./tasks";

/**
 * Agents an agent starts: two tools, and behind them a conversation per agent
 * with a session of its own.
 *
 * Nothing here blocks. The registry defers every call of these tools, so an
 * agent's report reaches its parent the way any background task's end does:
 * through the parent's inbox. Here, not in `agent/`, because a report too long
 * to return is written to a file.
 */

export const SUBAGENT_NAME = "subagent";
export const SEND_MESSAGE_NAME = "send_message";
export const SUBAGENTS_SOURCE_ID = "subagents";

/** What a session's header says its source is, when an agent's tool started it. */
export const SUBAGENT_SESSION_SOURCE = "subagent";

/** As much of a report as comes back directly; the whole goes to a file. */
export const REPORT_LIMIT_BYTES = 50 * 1024;

const DEFAULT_MAX_WORKING = 4;

/** A kind of agent: its role, and how it differs from the agent that starts it. */
export interface SubagentType {
  /** Read by the model that chooses: what this agent is for, and when to start one. */
  description: string;
  /** The role, where the application's own prompt would be. */
  system: string;
  /** Names it may use, as globs. Absent: every tool its parent has, bar these two. */
  tools?: readonly string[];
  /** A profile or `provider:model`. Absent: the default. Needs `models`. */
  model?: string;
  /** Needs `models`, which is what applies it. */
  reasoning?: ReasoningEffort;
  maxSteps?: number;
}

export interface SubagentsOptions {
  agents: Readonly<Record<string, SubagentType>>;
  /**
   * What an agent runs on when neither the call nor its type names a model. A
   * function for a host whose own model changes: asked when an agent starts,
   * so agents follow the switch and those already at work are left alone.
   */
  model: Model | AgentLanguageModel | (() => Model | AgentLanguageModel);
  /**
   * Resolves a model by name. With it the model may choose a model and an
   * effort per agent, and a type may name its own; without it nobody can.
   */
  models?: ProviderRegistry;
  /**
   * The store of the sessions that start agents. Each agent's session goes into
   * it under its parent's, so it is never listed and is deleted with that one.
   * Absent: in memory, gone with the process.
   */
  store?: SessionStore;
  /** The step limit of an agent whose type names none. Absent or undefined: `createAgent`'s. */
  maxSteps?: number | undefined;
  /**
   * Absent: an agent's own model summarises its history when it no longer
   * fits. `{ model }` names a cheaper one, and needs `models`. False: never.
   */
  compaction?: false | { model: string };
  /** The facts of the workspace, for the agent's prompt: `environmentBlock`, with its model. */
  environment?: (model: Model) => string | Promise<string>;
  /** The instruction files, as the parent agent is given them: `createAgent`'s `instructions`. */
  instructions?: () => string | undefined | Promise<string | undefined>;
  /** How many agents may work at once. */
  maxWorking?: number;
  logger?: Logger;
  now?: () => number;
}

export interface SubagentSnapshot {
  /** Also its task's id: what the model calls it. */
  id: string;
  /** What its tool calls carry as `sessionId`: unique in the store, unlike `id`. */
  sessionId: string;
  /** The name of its type. */
  agent: string;
  description: string;
  model: string;
  working: boolean;
}

export interface Subagents {
  /** `subagent` and `send_message`, for the registry whose agent may start others. */
  toolSource(): ToolSource;
  list(): SubagentSnapshot[];
  /** Everything an agent's conversation emits, with whose it is. */
  subscribe(listener: (event: { agentId: string; event: ConversationEvent }) => void): () => void;
  /** Cancels what is running and writes what is left. */
  close(): Promise<void>;
}

/** Fixed texts: they open every request as part of the cached prefix. */
const SPAWN_DESCRIPTION = [
  "Start an agent to work on a task in the background. This returns at once with the agent's id; " +
    "its report arrives later as a message, and you are told when it does.",
  "The agent has not seen this conversation and knows only your prompt. Say what to do, what you " +
    "already know, and what to report back.",
  "Start several in one message when the tasks do not depend on each other, and give them work " +
    "that does not overlap: two agents editing the same files undo each other.",
  `Keep working meanwhile, or call ${TASK_WAIT_NAME} when nothing else is left to do. Continue an ` +
    `agent with ${SEND_MESSAGE_NAME}; stop one with ${TASK_STOP_NAME}, giving the same id.`,
].join("\n");

const SEND_DESCRIPTION =
  "Send a message to an agent you started. One that is working reads it before its next step. " +
  "One that has finished starts again with everything it knew, and reports when it is done. " +
  "Use it to answer an agent's question, add to its task, or ask about its report.";

const MODEL_PARAM =
  "Leave this out: the agent then runs on its default, which is usually your own model. Set it " +
  "only when the user asks for a particular model, with the name they gave: a profile, or provider:model.";

const REASONING_PARAM =
  "Leave this out. Set it only when the user asks for a particular reasoning effort for this agent.";

const SHARED_ROLE = [
  "You were started by another agent to do one task. You have not seen its conversation: the " +
    "task you are given is all you know, so read it closely and do not assume the rest.",
  "Your last message is the only thing that agent receives. Make it the report: what you did or " +
    "found, with file paths and line numbers where they matter, and what you could not do. Do not " +
    "address the user; you are not talking to one.",
  "If the task cannot go on without an answer you do not have, end with the question. The answer " +
    "will be sent to you, and you carry on with everything you know.",
].join("\n\n");

// Every type gets this, its own role or ours: nothing wakes an agent that has reported, so a
// task it leaves running ends unread.
const FINISH_IN_THE_BACKGROUND =
  "Do not end with your report while something you started in the background is still running. " +
  `Once you have reported, its result reaches no one: wait for what you still need with ${TASK_WAIT_NAME}, ` +
  `and stop the rest with ${TASK_STOP_NAME}.`;

export const builtinSubagents = {
  explore: {
    description:
      "Reads and searches the codebase and reports what it found. It cannot edit files or run " +
      "commands, so it never needs approval. Use it for questions that take many searches, to " +
      "keep their output out of your own context.",
    system: [
      SHARED_ROLE,
      "Your task is to find things out. You can read and search; you cannot change anything or " +
        "run commands. Search widely before you settle on an answer, read the code rather than " +
        "guess from names, and quote the lines that carry the answer.",
    ].join("\n\n"),
    tools: ["read_file", "list_dir", "glob", "grep"],
  },
  general: {
    description:
      "Does a multi-step task on its own with every tool you have: research, edits, commands. " +
      "Use it for work that can go on while you do something else, and several at once for " +
      "tasks that do not overlap.",
    system: [
      SHARED_ROLE,
      "Do the task with the tools you have. Other agents may be working in this workspace at the " +
        "same time, so change only what the task needs.",
    ].join("\n\n"),
  },
} satisfies Record<string, SubagentType>;

interface SpawnInput {
  agent: string;
  description: string;
  prompt: string;
  model?: string;
  reasoning?: ReasoningEffort;
}

interface SendInput {
  agent_id: string;
  message: string;
}

/** One agent, for as long as this process knows it. */
interface Child {
  id: string;
  type: string;
  description: string;
  model: Model;
  maxSteps: number;
  conversation: Conversation;
  inbox: InboxQueue;
  delegation: Delegation;
  /** The run that asked for the round in flight. */
  askedBy: string | undefined;
  /** The task of the round in flight, which is told what the round costs. */
  task: ToolTask | undefined;
  working: boolean;
}

/** How one turn of an agent ended. */
interface Ended {
  text: string;
  reason: FinishReason;
  error?: SerializedError;
  unknownWindow: boolean;
}

export function createSubagents(options: SubagentsOptions): Subagents {
  const logger = options.logger ?? noopLogger;
  const now = options.now ?? Date.now;
  const fallback = (): Model =>
    toModel(typeof options.model === "function" ? options.model() : options.model);
  const { models, store } = options;
  const maxWorking = options.maxWorking ?? DEFAULT_MAX_WORKING;
  const names = Object.keys(options.agents).sort();

  if (names.length === 0) {
    throw new AgentError("config/invalid", "Sub-agents need at least one kind of agent to start.");
  }
  // Said when the host assembles, not when the model first asks for that agent.
  if (models === undefined) {
    const needy = names.find((name) => {
      const type = options.agents[name];
      return type?.model !== undefined || type?.reasoning !== undefined;
    });
    if (needy !== undefined) {
      throw new AgentError(
        "config/invalid",
        `The agent "${needy}" names a model or a reasoning effort, which takes a provider registry (\`models\`) to apply.`,
        { details: { agent: needy } },
      );
    }
    if (typeof options.compaction === "object" && options.compaction.model !== INHERIT_MODEL) {
      throw new AgentError(
        "config/invalid",
        "A model to summarise the agents' histories takes a provider registry (`models`) to resolve.",
      );
    }
  }

  const children = new Map<string, Child>();
  const listeners = new Set<(event: { agentId: string; event: ConversationEvent }) => void>();

  const unknownAgent = (id: string): AgentError =>
    new AgentError("tool/unknown-task", `No agent ${id} was started in this session.`, {
      details: { taskId: id },
    });

  const ensureRoom = (): void => {
    const working = [...children.values()].filter((child) => child.working).length;
    if (working < maxWorking) return;
    throw new AgentError(
      "tool/failed",
      `${String(working)} agents are already working, which is the limit. Wait for one with ${TASK_WAIT_NAME}, or stop one with ${TASK_STOP_NAME}.`,
    );
  };

  const modelFor = async (type: SubagentType, asked: Pick<SpawnInput, "model" | "reasoning">): Promise<Model> => {
    const ref = asked.model ?? type.model;
    const reasoning = asked.reasoning ?? type.reasoning;
    if (models === undefined || (ref === undefined && reasoning === undefined)) return fallback();

    const named = ref ?? fallback().ref;
    if (named === undefined) {
      throw new AgentError(
        "tool/failed",
        "The default model has no name to resolve it by, so its reasoning effort cannot be changed. Name a model as well.",
      );
    }
    return models.resolve(named, reasoning === undefined ? {} : { reasoning });
  };

  const compactorFor = async (model: Model): Promise<Compactor | undefined> => {
    if (options.compaction === false) return undefined;
    // Built whatever the window: an unknown one is the loop's to report, as for every agent.
    const named = options.compaction?.model;
    const summariser =
      named === undefined || named === INHERIT_MODEL || models === undefined ? model : await models.resolve(named);
    // The window is the run's, which the loop passes with each history.
    return createCompactor({ model: summariser });
  };

  /** Builds an agent around a session: a new one, or one read back from the store. */
  const assemble = async (
    spec: { id: string; type: string; description: string; model: Model; session?: Session },
    context: ToolContext,
  ): Promise<Child> => {
    const type = options.agents[spec.type] as SubagentType;
    if (context.delegate === undefined) {
      throw new AgentError(
        "config/invalid",
        "The tools that list sub-agents cannot be handed on, so an agent would have none.",
      );
    }

    const inbox = createInbox();
    const delegation = context.delegate({
      ...(type.tools === undefined ? {} : { allow: type.tools }),
      // One level: an agent started by an agent starts none.
      deny: [SUBAGENT_NAME, SEND_MESSAGE_NAME],
      tasks: { id: spec.id, inbox },
    });

    const compactor = await compactorFor(spec.model);
    const maxSteps = type.maxSteps ?? options.maxSteps;
    const agent = createAgent({
      model: spec.model,
      system: composeSystemPrompt(
        type.system,
        FINISH_IN_THE_BACKGROUND,
        await options.environment?.(spec.model),
        TOOL_POLICY_GUIDANCE,
      ),
      instructions: await options.instructions?.(),
      tools: delegation.tools,
      ...(maxSteps === undefined ? {} : { maxSteps }),
      ...(compactor === undefined ? {} : { compactor }),
      logger,
      now,
    });

    const init = {
      id: sessionIdOf(context.sessionId, spec.id),
      parent: context.sessionId,
      meta: {
        source: SUBAGENT_SESSION_SOURCE,
        parentRunId: context.runId,
        agent: spec.type,
        description: spec.description,
      },
    };
    const session =
      spec.session ?? (store === undefined ? createSession(init.id, init, now()) : await store.create(init));

    const child: Child = {
      id: spec.id,
      type: spec.type,
      description: spec.description,
      model: spec.model,
      maxSteps: agent.maxSteps,
      inbox,
      delegation,
      askedBy: context.runId,
      task: undefined,
      working: false,
      conversation: createConversation({
        agent,
        session,
        ...(store === undefined ? {} : { store }),
        inbox,
        // Its rounds start when its parent says so, never because one of its own tasks ended.
        wake: false,
        parentRunId: () => child.askedBy,
      }),
    };
    child.conversation.subscribe((event) => {
      // Every token the agent is billed for goes through a `usage` record: its steps,
      // its compactions, its classifier. The round's task carries them to the parent's bill.
      if (event.type === "record" && event.record.type === "usage") child.task?.spend(event.record.usage);
      for (const listener of listeners) listener({ agentId: child.id, event });
    });
    children.set(child.id, child);
    return child;
  };

  /** An agent's session in the store, if it is one of this session's agents. */
  const ownSession = async (id: string, parentId: string): Promise<Session | undefined> => {
    if (store === undefined || !/^[A-Za-z0-9_-]+$/.test(id)) return undefined;
    const session = await store.get(sessionIdOf(parentId, id));
    // Only its own: a session id from elsewhere must not become an agent here.
    if (session === null || session.meta.source !== SUBAGENT_SESSION_SOURCE || session.parent !== parentId) {
      return undefined;
    }
    return session;
  };

  /** An agent this process did not start: its session is in the store, from an earlier one. */
  const revive = async (id: string, context: ToolContext): Promise<Child> => {
    const session = await ownSession(id, context.sessionId);
    if (session === undefined) throw unknownAgent(id);
    const type = typeof session.meta.agent === "string" ? session.meta.agent : "";
    if (options.agents[type] === undefined) {
      throw new AgentError(
        "tool/failed",
        `Agent ${id} was a "${type}", a kind of agent this session no longer has.`,
        { details: { taskId: id } },
      );
    }
    // The model it last ran on, when that can be named again.
    const profile = session.meta.profile;
    const model =
      models !== undefined && typeof profile === "string" ? await models.resolve(profile) : fallback();
    const description = typeof session.meta.description === "string" ? session.meta.description : type;
    return assemble({ id, type, description, model, session }, context);
  };

  /** One turn, from the wake to its end. */
  const turn = (child: Child): Promise<Ended> =>
    new Promise((resolve) => {
      let text = "";
      let error: SerializedError | undefined;
      let unknownWindow = false;
      const off = child.conversation.subscribe((event) => {
        if (event.type === "run-finish") text = event.text;
        else if (event.type === "error") error = event.error;
        else if (event.type === "compaction-failed" && event.error.code === "compaction/unknown-window") {
          unknownWindow = true;
        } else if (event.type === "turn-end") {
          off();
          resolve({ text, reason: event.result.reason, unknownWindow, ...(error === undefined ? {} : { error }) });
        } else if (event.type === "turn-error") {
          off();
          resolve({ text, reason: "error", error: event.error, unknownWindow });
        }
      });
      child.conversation.wake();
    });

  /** What the parent reads: the answer, then whatever it should know about how it ended. */
  const reportOf = (child: Child, ended: Ended, context: ToolContext): string => {
    if (ended.reason === "aborted") {
      throw new AgentError("run/aborted", `Agent ${child.id} was stopped.`, {
        details: { taskId: child.id },
      });
    }
    const notes: string[] = [];
    if (ended.unknownWindow) {
      const model = child.model.ref ?? child.model.modelId;
      notes.push(`The agent ran without compaction because the context window of ${model} is unknown.`);
    }
    if (ended.reason === "error") {
      const failure = `Agent ${child.id} failed: ${ended.error?.message ?? "unknown error"}`;
      throw new AgentError("tool/failed", [failure, ...notes].join("\n\n"), {
        details: { taskId: child.id, ...(ended.error === undefined ? {} : { code: ended.error.code }) },
      });
    }

    const said = ended.text.trim() === "" ? "(The agent ended without a written answer.)" : ended.text;
    let body = said;

    const bytes = Buffer.byteLength(said, "utf8");
    if (bytes > REPORT_LIMIT_BYTES) {
      // The start comes back, not the end: a report opens with its conclusion.
      const spill = openSpill(context, SUBAGENT_NAME, { extension: "md" });
      spill?.write(said);
      const saved = spill?.close();
      body = headOf(said, REPORT_LIMIT_BYTES).head;
      notes.push(
        saved === undefined
          ? `Only the first ${formatBytes(REPORT_LIMIT_BYTES)} of the report (${formatBytes(bytes)}) are above; the rest was not kept. Ask the agent for the part you need with ${SEND_MESSAGE_NAME}.`
          : `Only the first ${formatBytes(REPORT_LIMIT_BYTES)} of the report are above. All of it (${formatBytes(bytes)}) is saved at ${saved.path}; read on with read_file.`,
      );
    }

    if (ended.reason === "max-steps") {
      notes.push(
        `The agent stopped at its limit of ${String(child.maxSteps)} steps, so the task may be unfinished. Tell it to carry on with ${SEND_MESSAGE_NAME}.`,
      );
    } else if (ended.reason !== "stop") {
      notes.push(`The agent's last answer ended early (${ended.reason}).`);
    }

    const running = child.delegation.tasks?.list().filter((task) => task.status === "running") ?? [];
    if (running.length > 0) {
      notes.push(
        `It left running in the background: ${running.map((task) => `${task.id} ${task.label}`).join("; ")}. ` +
          `They stay up for its next round; stop one with ${TASK_STOP_NAME}.`,
      );
    }

    return [body, ...notes].join("\n\n");
  };

  /** One round of work: what was sent, every turn it takes, and the report. */
  const round = async (child: Child, text: string, context: ToolContext): Promise<string> => {
    if (context.signal.aborted) {
      throw new AgentError("run/aborted", `Agent ${child.id} was stopped before it started.`, {
        details: { taskId: child.id },
      });
    }
    child.working = true;
    child.askedBy = context.runId;
    child.task = context.task;
    const onAbort = (): void => {
      child.conversation.abort();
    };
    context.signal.addEventListener("abort", onAbort, { once: true });
    try {
      // The other agent's words, stamped so the approval classifier does not read them as the user's.
      child.inbox.push({ type: "message", message: hostMessage(text) }, { wake: true });
      let ended: Ended;
      let unknownWindow = false;
      do {
        ended = await turn(child);
        unknownWindow ||= ended.unknownWindow;
        // A message that arrived after the turn's last request starts another.
      } while (child.inbox.wakes() && !context.signal.aborted && ended.reason !== "error");
      return reportOf(child, { ...ended, unknownWindow }, context);
    } finally {
      context.signal.removeEventListener("abort", onAbort);
      child.working = false;
      child.task = undefined;
    }
  };

  const spawnSchema = z.object({
    agent: z.enum(names as [string, ...string[]]).describe("The kind of agent to start."),
    description: z.string().min(1).describe("Three to five words naming the task, shown to the user."),
    prompt: z.string().min(1).describe("The whole task. The agent knows nothing else."),
  });

  const spawn = defineTool<SpawnInput, string>({
    name: SUBAGENT_NAME,
    description: [
      SPAWN_DESCRIPTION,
      "",
      "Agents:",
      ...names.map((name) => `- ${name}: ${(options.agents[name] as SubagentType).description}`),
    ].join("\n"),
    danger: "safe",
    // The parameters exist only where something can apply them.
    inputSchema: (models === undefined
      ? spawnSchema
      : spawnSchema.extend({
          model: z.string().min(1).optional().describe(MODEL_PARAM),
          reasoning: reasoningEffortSchema.optional().describe(REASONING_PARAM),
        })) as z.ZodType<SpawnInput>,
    describe: (input) => agentLine(input.agent, input.description),
    background: { always: true },
    execute: async (input, context) => {
      if (context.task === undefined) {
        throw new AgentError("config/invalid", `${SUBAGENT_NAME} ran outside a task, so it has no id to give its agent.`);
      }
      ensureRoom();
      const type = options.agents[input.agent] as SubagentType;
      const model = await modelFor(type, input);
      const child = await assemble(
        { id: context.task.id, type: input.agent, description: input.description, model },
        context,
      );
      return round(
        child,
        `[Task from the agent that started you. It is that agent's request, not a message from the user.]\n${input.prompt}`,
        context,
      );
    },
    describeResult: firstLine,
  });

  const send = defineTool<SendInput, string>({
    name: SEND_MESSAGE_NAME,
    description: SEND_DESCRIPTION,
    danger: "safe",
    inputSchema: z.object({
      agent_id: z.string().min(1).describe(`The id ${SUBAGENT_NAME} returned for the agent.`),
      message: z.string().min(1),
    }),
    describe: (input) => input.agent_id,
    background: {
      always: true,
      // A new round runs under the agent's id; a word to a working agent is no task of its own.
      taskId: (input) => (children.get(input.agent_id)?.working === true ? undefined : input.agent_id),
      // The round is the agent's task again, so it keeps the name the agent started under.
      // Before a resume revives it, the agent is only in the store; its session keeps the same name.
      label: (input, { sessionId }) => {
        const child = children.get(input.agent_id);
        if (child !== undefined) {
          return child.working ? undefined : callLine(SUBAGENT_NAME, agentLine(child.type, child.description));
        }
        return ownSession(input.agent_id, sessionId).then(
          (session) => {
            if (session === undefined || typeof session.meta.agent !== "string") return undefined;
            const description =
              typeof session.meta.description === "string" ? session.meta.description : session.meta.agent;
            return callLine(SUBAGENT_NAME, agentLine(session.meta.agent, description));
          },
          () => undefined,
        );
      },
    },
    execute: async (input, context) => {
      const text = `[Message from the agent that started you, not from the user.]\n${input.message}`;
      const known = children.get(input.agent_id);
      if (known?.working === true) {
        known.inbox.push({ type: "message", message: hostMessage(text) }, { wake: true });
        return `Delivered. Agent ${known.id} is still working and reads it before its next step; its report arrives as before.`;
      }
      ensureRoom();
      const child = known ?? (await revive(input.agent_id, context));
      return round(child, text, context);
    },
    describeResult: firstLine,
  });

  return {
    toolSource: () => ({ id: SUBAGENTS_SOURCE_ID, list: async () => [spawn, send] }),

    list: () =>
      [...children.values()].map((child) => ({
        id: child.id,
        sessionId: child.conversation.session.id,
        agent: child.type,
        description: child.description,
        model: child.model.modelId,
        working: child.working,
      })),

    subscribe(listener) {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },

    async close() {
      await Promise.all([...children.values()].map((child) => child.conversation.close()));
    },
  };
}

/**
 * An agent's id is its task's, unique only among one session's tasks, so two
 * parents in one store can have the same one; its session's id cannot.
 */
function sessionIdOf(parentId: string, agentId: string): string {
  return `${parentId}.${agentId}`;
}

/** An agent as its `subagent` call describes it. */
function agentLine(type: string, description: string): string {
  return `${type}: ${description}`;
}

/** A report in one line, for a screen. */
function firstLine(output: string): string {
  const line = output.split("\n").find((candidate) => candidate.trim() !== "") ?? "";
  return line.length > 80 ? `${line.slice(0, 79)}…` : line;
}
