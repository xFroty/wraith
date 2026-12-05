import type { Attachment } from "../agent/attachments";
import type {
  Preflight,
  ToolCall,
  ToolOutcome,
  ToolRunContext,
  ToolRunner,
} from "../agent/tools";
import { AgentError, serializeError } from "../errors";
import type { AgentEventPayload, Usage } from "../events/types";
import { noopLogger, type Logger } from "../logger";
import { extraRootOf, isInsideWorkspace, type ExtraRoot } from "../paths";
import { matchPattern } from "../permissions/match";
import {
  resolveApproval,
  type ApprovalHandler,
  type ApprovalOutcome,
  type PermissionPolicy,
  type PermissionVerdict,
} from "../permissions/types";
import { z } from "zod";
import { compactChange, type FileChange, type FileEdit } from "./change";
import type {
  AgentTool,
  DelegateOptions,
  Delegation,
  ResourceClaim,
  ToolContext,
  ToolTask,
} from "./define";
import { BACKGROUND_FLAG, callLine, describeCall } from "./describe";
import {
  CALL_TOOL_NAME,
  SEARCH_TOOLS_NAME,
  callToolTool,
  searchToolsTool,
  type CallToolInput,
  type OnDemandCatalog,
} from "./on-demand";
import { exposedName, type ToolSource } from "./source";
import {
  TASKS_SOURCE_ID,
  TASK_STOP_NAME,
  TASK_WAIT_NAME,
  taskStopTool,
  taskWaitTool,
  type OpenTask,
  type TaskRegistry,
} from "./tasks";
import { toModelTools } from "./to-model";

/**
 * The registry fills in the loop's `ToolRunner` port: it merges sources,
 * applies allow/deny, asks the policy, asks the human when the policy says to,
 * and runs the tool under a timeout.
 *
 * A refusal is a tool result, not an exception: the model is told what happened
 * and the run survives. An exception escapes only for something the model
 * cannot answer.
 */

export interface ToolRegistryEntry {
  /** Name as the model sees it — prefixed for non-builtin sources. */
  name: string;
  sourceId: string;
  tool: AgentTool;
}

export interface ToolRegistryOptions {
  /**
   * What the model is offered: tools, sources of tools, or both. Tools given
   * one by one form one source, `"tools"`, with their names unchanged.
   */
  tools: readonly (AgentTool | ToolSource)[];
  /** Workspace root. Tools cannot touch anything outside it, except `roots`. */
  cwd: string;
  /**
   * Directories outside the workspace the file tools may use. The policy must
   * get the same list: a policy that lacks it refuses those paths.
   */
  roots?: readonly ExtraRoot[];
  /**
   * Where a tool keeps a result too big to return. Must sit inside the
   * workspace or a root, or a saved result could not be read back.
   */
  resultsDir?: string;
  policy: PermissionPolicy;
  /** Missing handler means an "ask" verdict resolves to a refusal. */
  approval?: ApprovalHandler;
  /**
   * Lets calls outlive their turn. With it, a tool that allows deferring gets a
   * `run_in_background` parameter and `task_stop` joins the tools. Without it
   * nothing changes.
   */
  tasks?: TaskRegistry;
  logger?: Logger;
  /** Name globs; deny wins, and an allow list makes everything else invisible. */
  allow?: readonly string[];
  deny?: readonly string[];
  newId?: (prefix: string) => string;
}

export interface ToolRegistry extends ToolRunner {
  /** The tools on the model's list. */
  readonly entries: readonly ToolRegistryEntry[];
  /** The tools reached through `call_tool`, as last listed. Empty without an on-demand source. */
  onDemandEntries(): readonly ToolRegistryEntry[];
  /** Always present here, unlike on the port it fills in. */
  preflight(call: ToolCall): Preflight;
  close(): Promise<void>;
}

/** The source id the registry gives `search_tools` and `call_tool`. */
export const ON_DEMAND_SOURCE_ID = "on-demand";

/** What a call is, before anybody is asked or anything runs. */
type Assessment =
  | { kind: "not-found"; name: string; viaCallTool: boolean }
  | { kind: "invalid"; entry: ToolRegistryEntry; error: unknown }
  | {
      kind: "ready";
      /** The tool that runs: for `call_tool`, the one it names. */
      entry: ToolRegistryEntry;
      /** The tool's own input: what the model sent, without the background flag. */
      input: unknown;
      /** What whoever answers sees: the model's arguments, or `call_tool`'s inner ones. */
      shown: unknown;
      /** The model asked for this call to be deferred. */
      wantsBackground: boolean;
      claim: ResourceClaim;
      verdict: PermissionVerdict;
    };

/** Which tool a call reaches, and with what. */
type Target =
  | { kind: "not-found"; name: string; viaCallTool: boolean }
  | { kind: "invalid"; entry: ToolRegistryEntry; error: unknown }
  | { kind: "found"; entry: ToolRegistryEntry; input: unknown; viaCallTool: boolean };

/** Both texts open every request as part of the cached prefix, so they are fixed. */
const RUN_IN_BACKGROUND =
  "Return at once and be told when it ends. Use it for servers, watchers and anything " +
  "that runs for minutes. Do not use it for quick commands, and never end a command with '&' instead.";

const BACKGROUND_NOTE =
  " It can run in the background: set run_in_background and you are told when it ends.";

/** What the model is shown for a tool that may be deferred. The tool itself is left as it is. */
function withBackgroundFlag(tool: AgentTool): AgentTool {
  if (!(tool.inputSchema instanceof z.ZodObject)) {
    throw new AgentError(
      "config/invalid",
      `${tool.name} is marked background, so its input schema has to be an object.`,
      { details: { toolName: tool.name } },
    );
  }
  return {
    ...tool,
    description: tool.description + BACKGROUND_NOTE,
    inputSchema: tool.inputSchema.extend({
      [BACKGROUND_FLAG]: z.boolean().optional().describe(RUN_IN_BACKGROUND),
    }),
  };
}

/** Splits what the model sent into the tool's own input and the flag. */
function splitBackground(input: unknown): { input: unknown; background: boolean } {
  if (typeof input !== "object" || input === null || !(BACKGROUND_FLAG in input)) {
    return { input, background: false };
  }
  const { [BACKGROUND_FLAG]: flag, ...rest } = input as Record<string, unknown>;
  return { input: rest, background: flag === true };
}

/** Unless the tool says otherwise, only what reads: a write never joins a group, even when allowed. */
function concurrencySafe(tool: AgentTool): boolean {
  return tool.parallel ?? (tool.danger === "safe" || tool.danger === "read");
}

export async function createToolRegistry(options: ToolRegistryOptions): Promise<ToolRegistry> {
  const logger = options.logger ?? noopLogger;
  const newId = options.newId ?? defaultIdGenerator();

  // Outside both, a saved result could be written and never read back.
  if (
    options.resultsDir !== undefined &&
    !isInsideWorkspace(options.cwd, options.resultsDir) &&
    extraRootOf(options, options.resultsDir) === undefined
  ) {
    throw new AgentError(
      "config/invalid",
      `The results directory "${options.resultsDir}" is inside neither the workspace nor a root, so a saved result could not be read back.`,
      { details: { resultsDir: options.resultsDir } },
    );
  }

  // What the sources list. The tools the registry adds itself are made for each scope.
  const sources = toSources(options.tools);
  const fromSources = new Map<string, ToolRegistryEntry>();
  const onDemandSources = sources.filter((source) => source.onDemand === true);
  for (const source of sources) {
    if (source.onDemand === true) continue;
    for (const tool of await source.list()) {
      const name = exposedName(source.namespace, tool.name);
      addTool(fromSources, { name, sourceId: source.id, tool }, options, logger);
    }
  }

  /**
   * The on-demand catalog, listed again before every model call. A source that
   * fails keeps what it last listed: a hiccup must not take tools away mid-turn.
   */
  let catalog = new Map<string, ToolRegistryEntry>();
  const lastListed = new Map<string, AgentTool[]>();
  const refreshCatalog = async (): Promise<void> => {
    const next = new Map<string, ToolRegistryEntry>();
    for (const source of onDemandSources) {
      let listed: AgentTool[];
      try {
        listed = await source.list();
        lastListed.set(source.id, listed);
      } catch (error) {
        logger.warn("tool source failed to list", { source: source.id, error: String(error) });
        listed = lastListed.get(source.id) ?? [];
      }
      for (const tool of listed) {
        const name = exposedName(source.namespace, tool.name);
        if (!isVisible(name, options)) continue;
        // These come and go, so a clash is skipped rather than thrown.
        if (fromSources.has(name) || OWN_TOOL_NAMES.has(name) || next.has(name)) {
          logger.warn("on-demand tool shadowed by another of the same name", { tool: name });
          continue;
        }
        next.set(name, { name, sourceId: source.id, tool });
      }
    }
    catalog = next;
  };

  if (onDemandSources.length > 0) await refreshCatalog();

  // One question at a time: the policy can change between preflight and
  // execute, and the TUI's single card would lose the first of two questions.
  // One queue for every scope, so an agent a tool started waits its turn too.
  let approvals: Promise<void> = Promise.resolve();
  const oneAtATime = <T>(question: () => Promise<T>): Promise<T> => {
    const turn = approvals.then(question);
    approvals = turn.then(
      () => undefined,
      () => undefined,
    );
    return turn;
  };

  const root = scopedRunner(
    {
      options,
      logger,
      newId,
      listed: fromSources,
      onDemand: onDemandSources.length > 0,
      catalog: () => catalog,
      refreshCatalog,
      oneAtATime,
    },
    { tasks: options.tasks, sees: () => true, seesTaskTool: () => true },
  );

  return {
    ...root,
    async close(): Promise<void> {
      for (const source of sources) await source.close?.();
    },
  };
}

/** The source tools given one by one are listed under. */
const TOOLS_SOURCE_ID = "tools";

/** Tools given one by one, gathered into the one source they need. */
function toSources(items: readonly (AgentTool | ToolSource)[]): ToolSource[] {
  const sources: ToolSource[] = [];
  const single: AgentTool[] = [];
  for (const item of items) {
    if ("list" in item) sources.push(item);
    else single.push(item);
  }
  if (single.length > 0) sources.push({ id: TOOLS_SOURCE_ID, list: async () => single });
  return sources;
}

/** What every scope of one registry shares: its sources, its policy, its one queue of questions. */
interface Shared {
  options: ToolRegistryOptions;
  logger: Logger;
  newId: (prefix: string) => string;
  listed: ReadonlyMap<string, ToolRegistryEntry>;
  /** Whether any source is on demand, so `search_tools` and `call_tool` exist at all. */
  onDemand: boolean;
  catalog(): ReadonlyMap<string, ToolRegistryEntry>;
  refreshCatalog(): Promise<void>;
  oneAtATime<T>(question: () => Promise<T>): Promise<T>;
}

/** Which of the registry's tools one agent has, and where its deferred calls are kept. */
interface Scope {
  tasks: TaskRegistry | undefined;
  /** Tools from sources, on demand ones included. */
  sees(name: string): boolean;
  /** `task_stop` and `task_wait`, which follow the tasks rather than an allow list. */
  seesTaskTool(name: string): boolean;
}

/**
 * The registry for one scope: the host's agent, or an agent one of its tools
 * started. Only the names and the tasks differ; the policy and the questions
 * are the registry's.
 */
function scopedRunner(shared: Shared, scope: Scope): Omit<ToolRegistry, "close"> {
  const { options, logger, newId, oneAtATime } = shared;
  const { tasks } = scope;
  const catalogEntry = (name: string): ToolRegistryEntry | undefined =>
    scope.sees(name) ? shared.catalog().get(name) : undefined;
  const catalogEntries = (): ToolRegistryEntry[] =>
    [...shared.catalog().values()].filter((entry) => scope.sees(entry.name));

  const tools = new Map<string, ToolRegistryEntry>();
  for (const [name, entry] of shared.listed) {
    if (scope.sees(name)) tools.set(name, entry);
  }

  // A task nobody can stop is worse than no tasks, so the tools come with the registry.
  if (tasks !== undefined) {
    for (const tool of [taskStopTool(tasks), taskWaitTool(tasks)]) {
      addTool(tools, { name: tool.name, sourceId: TASKS_SOURCE_ID, tool }, options, logger, scope.seesTaskTool);
    }
  }

  if (shared.onDemand) {
    const view: OnDemandCatalog = {
      entries: catalogEntries,
      get: (name) => catalogEntry(name)?.tool,
      refresh: shared.refreshCatalog,
    };
    for (const tool of [searchToolsTool(view), callToolTool(view)]) {
      addTool(tools, { name: tool.name, sourceId: ON_DEMAND_SOURCE_ID, tool }, options, logger, scope.sees);
    }
  }

  /** Whether calls to this tool may be deferred here: the tool allows it and the host can hold tasks. */
  const deferrable = (tool: AgentTool): boolean => tasks !== undefined && tool.background !== undefined;
  const always = (tool: AgentTool): boolean => tool.background?.always === true;
  /** Deferring is the model's choice only where the tool left it one. */
  const offersFlag = (tool: AgentTool): boolean => deferrable(tool) && !always(tool);

  // Said when the registry is built: run in the foreground, such a call would block for minutes.
  for (const entry of tools.values()) {
    if (always(entry.tool) && tasks === undefined) {
      throw new AgentError(
        "config/invalid",
        `${entry.name} always runs in the background, so its registry needs a task registry (\`tasks\`).`,
        { details: { toolName: entry.name } },
      );
    }
  }

  // The model sees the flag; the map keeps the tool as written, so its own
  // schema, claims and description never meet it.
  const modelTools = toModelTools(
    new Map(
      [...tools].map(
        ([name, entry]) =>
          [name, offersFlag(entry.tool) ? withBackgroundFlag(entry.tool) : entry.tool] as const,
      ),
    ),
  );

  /**
   * `call_tool` is unwrapped here, so everything after this sees the tool it
   * names. A listed name may also be called through it; it never names itself.
   * A host may call an on-demand tool by its own name.
   */
  const targetOf = (call: ToolCall): Target => {
    const wrapper = call.toolName === CALL_TOOL_NAME ? tools.get(CALL_TOOL_NAME) : undefined;
    if (wrapper === undefined || wrapper.sourceId !== ON_DEMAND_SOURCE_ID) {
      const entry = tools.get(call.toolName) ?? catalogEntry(call.toolName);
      return entry === undefined
        ? { kind: "not-found", name: call.toolName, viaCallTool: false }
        : { kind: "found", entry, input: call.input, viaCallTool: false };
    }
    let parsed: CallToolInput;
    try {
      parsed = wrapper.tool.parseInput(call.input) as CallToolInput;
    } catch (error) {
      return { kind: "invalid", entry: wrapper, error };
    }
    const { name } = parsed;
    const entry = name === CALL_TOOL_NAME ? undefined : (catalogEntry(name) ?? tools.get(name));
    return entry === undefined
      ? { kind: "not-found", name, viaCallTool: true }
      : { kind: "found", entry, input: parsed.arguments ?? {}, viaCallTool: true };
  };

  // Shared by `preflight` and `execute`: two copies of this sequence would
  // drift apart.
  const assess = (call: ToolCall): Assessment => {
    const target = targetOf(call);
    if (target.kind !== "found") return target;
    const { entry } = target;
    try {
      // Only where we added the flag: another tool may have a field of that name.
      const { input, background } =
        !target.viaCallTool && offersFlag(entry.tool)
          ? splitBackground(target.input)
          : { input: target.input, background: deferrable(entry.tool) && always(entry.tool) };
      entry.tool.parseInput(input);
      const claim = entry.tool.resources(input);
      const verdict = options.policy.decide({
        toolName: entry.name,
        danger: entry.tool.danger,
        claim,
      });
      const shown = target.viaCallTool ? input : call.input;
      return { kind: "ready", entry, input, shown, wantsBackground: background, claim, verdict };
    } catch (error) {
      return { kind: "invalid", entry, error };
    }
  };

  const askFor = async (
    entry: ToolRegistryEntry,
    call: ToolCall,
    input: unknown,
    shown: unknown,
    claim: ResourceClaim,
    verdict: PermissionVerdict,
    context: ToolRunContext,
    publish: (payload: AgentEventPayload) => void,
  ): Promise<ApprovalOutcome> => {
    // A turn that comes after Esc asks nobody.
    if (context.signal.aborted) {
      throw new AgentError("run/aborted", `${entry.name} was cancelled.`, {
        details: { toolName: entry.name },
      });
    }

    const approvalId = newId("approval");
    // Built the same way as the transcript's line, so the two match. From the
    // model's arguments, flag included: whoever answers should see that the
    // call is meant to keep running.
    const summary = callLine(entry.name, describeCall(entry.tool, shown) ?? "");
    const change = await previewOf(entry.tool, input, context);

    publish({
      type: "tool-approval-request",
      approvalId,
      toolCallId: call.toolCallId,
      toolName: entry.name,
      input: shown,
      danger: entry.tool.danger,
      summary,
      ...(change === undefined ? {} : { change }),
    });

    // No handler, or one that answers with nothing, means nobody was asked, and
    // both refuse. Neither message may say a user refused: the registry sees
    // one handler and cannot see a chain a host built from it.
    const answer =
      options.approval === undefined
        ? undefined
        : await options.approval(
            {
              approvalId,
              toolCallId: call.toolCallId,
              toolName: entry.name,
              input: shown,
              danger: entry.tool.danger,
              claim,
              summary,
              ...(change === undefined ? {} : { change }),
              ...(verdict.rule === undefined ? {} : { rule: verdict.rule }),
            },
            {
              sessionId: context.sessionId,
              runId: context.runId,
              messages: context.messages ?? [],
            },
          );

    const outcome: ApprovalOutcome =
      answer === undefined
        ? {
            decision: "denied",
            decidedBy: "unattended",
            reason:
              options.approval === undefined
                ? "no approval handler was installed"
                : "the approval handler did not answer",
          }
        : resolveApproval(answer);

    publish({
      type: "tool-approval-resolved",
      approvalId,
      decision: outcome.decision,
      decidedBy: outcome.decidedBy,
      ...(outcome.reason === undefined ? {} : { reason: outcome.reason }),
      ...(outcome.usage === undefined ? {} : { usage: outcome.usage }),
    });

    return outcome;
  };

  /** A diff for the card, or nothing — a preview that fails costs the card a diff, never the call. */
  const previewOf = async (
    tool: AgentTool,
    input: unknown,
    context: ToolRunContext,
  ): Promise<FileChange | undefined> => {
    try {
      const edit = await tool.preview(input, toolContextFor(context, context.signal, () => {}, () => {}));
      return edit === undefined ? undefined : compactChange(edit);
    } catch (error) {
      logger.debug("tool preview failed", { tool: tool.name, error: String(error) });
      return undefined;
    }
  };

  const toolContextFor = (
    context: ToolRunContext,
    signal: AbortSignal,
    showChange: (edit: FileEdit) => void,
    attach: (image: Attachment) => void,
    task?: ToolTask,
  ): ToolContext => ({
    cwd: options.cwd,
    signal,
    logger,
    sessionId: context.sessionId,
    runId: context.runId,
    showChange,
    attach,
    ...(options.roots === undefined ? {} : { roots: options.roots }),
    ...(options.resultsDir === undefined ? {} : { resultsDir: options.resultsDir }),
    ...(task === undefined ? {} : { task }),
    delegate,
  });

  /** A narrower scope of this one, for an agent a tool starts. */
  const delegate = (asked: DelegateOptions): Delegation => {
    const denied = (name: string): boolean =>
      asked.deny?.some((pattern) => matchPattern(pattern, name)) === true;
    const sees = (name: string): boolean =>
      scope.sees(name) &&
      !denied(name) &&
      (asked.allow === undefined || asked.allow.some((pattern) => matchPattern(pattern, name)));

    // Only where a call can be deferred: tasks nobody can start are a folder nobody empties.
    const canDefer = [...shared.listed].some(
      ([name, entry]) => sees(name) && entry.tool.background !== undefined,
    );
    const own =
      asked.tasks === undefined || tasks === undefined || !canDefer
        ? undefined
        : tasks.child(asked.tasks.id, asked.tasks.inbox);

    const runner = scopedRunner(shared, {
      tasks: own,
      sees,
      seesTaskTool: (name) => scope.seesTaskTool(name) && !denied(name),
    });
    return { tools: runner, ...(own === undefined ? {} : { tasks: own }) };
  };

  // Only what `call_tool` reaches from here is worth announcing to the model.
  const reachesOnDemand = tools.get(CALL_TOOL_NAME)?.sourceId === ON_DEMAND_SOURCE_ID;

  return {
    entries: [...tools.values()],
    modelTools,
    onDemandEntries: catalogEntries,

    ...(reachesOnDemand
      ? {
          onDemandTools: async () => {
            await shared.refreshCatalog();
            return catalogEntries()
              .map((entry) => entry.name)
              .sort();
          },
        }
      : {}),

    preflight(call: ToolCall): Preflight {
      const assessment = assess(call);
      if (assessment.kind !== "ready") return "serial";
      return concurrencySafe(assessment.entry.tool) && assessment.verdict.decision === "allow"
        ? "parallel"
        : "serial";
    },

    async execute(call: ToolCall, context: ToolRunContext): Promise<ToolOutcome> {
      // Published at once if `context.emit` is set, else put in the outcome:
      // never both, or one approval is recorded twice.
      const events: AgentEventPayload[] = [];
      const publish = (payload: AgentEventPayload): void => {
        if (context.emit === undefined) events.push(payload);
        else context.emit(payload);
      };

      // Asked again, not taken from `preflight`: that answer only scheduled the call.
      const assessment = assess(call);

      if (assessment.kind === "not-found") {
        const message = assessment.viaCallTool
          ? `No tool named "${assessment.name}" can be called with ${CALL_TOOL_NAME}. Find tools with ${SEARCH_TOOLS_NAME}, and use the exact name it gives.`
          : `No tool named "${assessment.name}" is available. Available tools: ${[...tools.keys()].join(", ")}.`;
        return failure(
          call,
          new AgentError("tool/not-found", message, { details: { toolName: assessment.name } }),
          events,
        );
      }

      if (assessment.kind === "invalid") {
        logger.debug("tool call failed", {
          tool: assessment.entry.name,
          error: String(assessment.error),
        });
        return failure(call, assessment.error, events);
      }

      const { entry, input, shown, wantsBackground, claim, verdict } = assessment;
      const bill: Bill = {};

      try {
        if (verdict.decision === "deny") {
          logger.info("tool call denied by policy", { tool: entry.name, reason: verdict.reason });
          return failure(
            call,
            new AgentError(
              "tool/denied",
              `Permission denied: ${verdict.reason}. Do not retry this call — take a different approach or ask the user.`,
              { details: { toolName: entry.name, reason: verdict.reason } },
            ),
            events,
          );
        }

        if (verdict.decision === "ask") {
          const outcome = await oneAtATime(() =>
            askFor(entry, call, input, shown, claim, verdict, context, publish),
          );

          if (outcome.decision === "denied") {
            return failure(
              call,
              new AgentError("tool/denied", refusalMessage(entry.name, outcome), {
                details: {
                  toolName: entry.name,
                  decidedBy: outcome.decidedBy,
                  ...(outcome.reason === undefined ? {} : { reason: outcome.reason }),
                },
              }),
              events,
            );
          }
        }

        // The last report wins: a tool that writes twice means the file as it was left.
        let change: FileChange | undefined;
        const showChange = (edit: FileEdit): void => {
          change = compactChange(edit);
        };
        const attachments: Attachment[] = [];
        const attach = (image: Attachment): void => {
          attachments.push(image);
        };
        const output =
          tasks !== undefined && entry.tool.background !== undefined
            ? await runDeferrable(entry, input, wantsBackground, call, context, tasks, bill, (signal, task) =>
                toolContextFor(context, signal, showChange, attach, task),
              )
            : await runTool(entry, input, context, toolContextFor(context, context.signal, showChange, attach));

        const outcome: ToolOutcome = {
          toolCallId: call.toolCallId,
          toolName: call.toolName,
          output,
        };
        if (change !== undefined) outcome.change = change;
        if (attachments.length > 0) outcome.attachments = attachments;
        if (events.length > 0) outcome.events = events;
        if (bill.usage !== undefined) outcome.usage = bill.usage;
        return outcome;
      } catch (error) {
        logger.debug("tool call failed", { tool: entry.name, error: String(error) });
        return failure(call, error, events, bill.usage);
      }
    },
  };
}

/**
 * Cancelling rejects the call at once, so a tool that ignores its signal still
 * cannot hold the run open. Killing the process behind that signal is
 * `bin.ts`'s job.
 *
 * No timeout here: a single one would cut `bash` short of the limit it offers
 * the model, so tools that can run long carry their own.
 */
async function runTool(
  entry: ToolRegistryEntry,
  input: unknown,
  context: ToolRunContext,
  toolContext: ToolContext,
): Promise<unknown> {
  const cancelled = (): AgentError =>
    new AgentError("run/aborted", `${entry.name} was cancelled.`, {
      details: { toolName: entry.name },
    });

  // A cancelled run starts nothing new. Racing would not do: a tool that
  // resolves immediately would win the race and run anyway.
  if (context.signal.aborted) throw cancelled();

  let onAbort = (): void => {};
  const aborted = new Promise<never>((_, reject) => {
    onAbort = () => reject(cancelled());
    context.signal.addEventListener("abort", onAbort, { once: true });
  });

  try {
    return await Promise.race([entry.tool.execute(input, toolContext), aborted]);
  } finally {
    // The run's signal outlives this call; a listener left on it per call adds up.
    context.signal.removeEventListener("abort", onAbort);
  }
}

type Waited<T> = { kind: "done"; output: T } | { kind: "waited" } | { kind: "aborted" };

/** Whichever comes first: the call ending, the wait running out, or the turn being cancelled. */
function raceOf<T>(
  done: Promise<T>,
  waitMs: number | undefined,
  signal: AbortSignal,
): Promise<Waited<T>> {
  return new Promise((resolve, reject) => {
    const tidy = (): void => {
      clearTimeout(timer);
      signal.removeEventListener("abort", onAbort);
    };
    const onAbort = (): void => {
      tidy();
      resolve({ kind: "aborted" });
    };
    const timer =
      waitMs === undefined
        ? undefined
        : setTimeout(() => {
            tidy();
            resolve({ kind: "waited" });
          }, waitMs);

    signal.addEventListener("abort", onAbort, { once: true });
    done.then(
      (output) => {
        tidy();
        resolve({ kind: "done", output });
      },
      (error: unknown) => {
        tidy();
        reject(error);
      },
    );
  });
}

/** What a deferrable call spent, when it ended before it became a task. */
interface Bill {
  usage?: Usage | undefined;
}

const TOLD_WHEN_DONE =
  `You will be told when it ends, so do not sleep or poll for that. If nothing else is left to do until then, call ${TASK_WAIT_NAME}. Stop it with ${TASK_STOP_NAME}.`;

/** What the model reads in place of a result, for a call that is still running. */
function runningNotice(task: OpenTask, movedAfterMs?: number): string {
  const waited =
    movedAfterMs === undefined || movedAfterMs >= 1_000
      ? `${String(Math.round((movedAfterMs ?? 0) / 1_000))} s`
      : `${String(movedAfterMs)} ms`;
  const head =
    movedAfterMs === undefined
      ? `Running in the background as ${task.id}.`
      : `It did not finish in ${waited} and was moved to the background as ${task.id}.`;
  const log =
    task.outputPath === undefined
      ? ""
      : " Its output is written to outputPath: read it with read_file or grep when you need it.";
  return `${head}${log} ${TOLD_WHEN_DONE}`;
}

/**
 * Runs a call that may outlive its turn. The tool gets the task's signal, not
 * the turn's: once the call is in the background, cancelling the turn must not
 * touch it.
 */
async function runDeferrable(
  entry: ToolRegistryEntry,
  input: unknown,
  wantsBackground: boolean,
  call: ToolCall,
  context: ToolRunContext,
  tasks: TaskRegistry,
  bill: Bill,
  contextFor: (signal: AbortSignal, task: ToolTask) => ToolContext,
): Promise<unknown> {
  const cancelled = (): AgentError =>
    new AgentError("run/aborted", `${entry.name} was cancelled.`, {
      details: { toolName: entry.name },
    });
  if (context.signal.aborted) throw cancelled();

  const spec = entry.tool.background ?? { log: false, always: false };
  const id = spec.taskId?.(input);
  // Awaited only when it is a promise: a tick here would move every deferred call's start.
  const named = spec.label?.(input, { sessionId: context.sessionId });
  const label = named instanceof Promise ? await named : named;
  if (context.signal.aborted) throw cancelled();
  const task = tasks.open({
    toolName: entry.name,
    toolCallId: call.toolCallId,
    label: label ?? callLine(entry.name, describeCall(entry.tool, input) ?? ""),
    log: spec.log,
    ...(id === undefined ? {} : { id }),
  });
  let done: Promise<unknown>;
  try {
    done = entry.tool.execute(input, contextFor(task.signal, task.context));
  } catch (error) {
    // A tool that throws before it returns a promise never became a task.
    task.discard();
    throw error;
  }
  // Nobody may be waiting for it yet, and an unheard rejection ends the process.
  done.catch(() => {});

  // Asked into the background, a call gets a moment to fail fast; any other
  // waits as long as the tool says, or for ever.
  const wait = wantsBackground ? tasks.graceMs : spec.moveAfterMs?.(input);

  let outcome: Waited<unknown>;
  try {
    outcome = await raceOf(done, wait, context.signal);
  } catch (error) {
    // It failed while we were still waiting: an ordinary error of an ordinary call.
    bill.usage = task.spent();
    task.discard();
    throw error;
  }

  // Ended in the foreground, there is no task record to say what it spent: the outcome does.
  if (outcome.kind === "done") {
    bill.usage = task.spent();
    task.discard();
    return outcome.output;
  }
  if (outcome.kind === "aborted") {
    task.stop("host");
    bill.usage = task.spent();
    task.discard();
    throw cancelled();
  }

  task.background(done);
  const output = task.output();
  return {
    status: "running",
    taskId: task.id,
    ...(task.outputPath === undefined ? {} : { outputPath: task.outputPath }),
    ...(output === "" ? {} : { output }),
    notice: runningNotice(task, wantsBackground ? undefined : wait),
  };
}

/** The names the registry gives its own tools, which no on-demand tool may take. */
const OWN_TOOL_NAMES: ReadonlySet<string> = new Set([
  TASK_STOP_NAME,
  TASK_WAIT_NAME,
  SEARCH_TOOLS_NAME,
  CALL_TOOL_NAME,
]);

/** Onto a list of tools; a second tool under one name is an error, never a silent override. */
function addTool(
  into: Map<string, ToolRegistryEntry>,
  entry: ToolRegistryEntry,
  options: ToolRegistryOptions,
  logger: Logger,
  seen: (name: string) => boolean = () => true,
): void {
  if (!isVisible(entry.name, options) || !seen(entry.name)) {
    logger.debug("tool hidden by configuration", { tool: entry.name });
    return;
  }
  const clash = into.get(entry.name);
  if (clash !== undefined) {
    throw new AgentError(
      "tool/duplicate-name",
      `Two tool sources both provide "${entry.name}" ("${clash.sourceId}" and "${entry.sourceId}").`,
      { details: { tool: entry.name } },
    );
  }
  into.set(entry.name, entry);
}

function isVisible(name: string, options: ToolRegistryOptions): boolean {
  if (options.deny?.some((pattern) => matchPattern(pattern, name)) === true) return false;
  if (options.allow === undefined) return true;
  return options.allow.some((pattern) => matchPattern(pattern, name));
}

/**
 * The model must be able to tell "a person said no" from "nobody was there":
 * the second is worth mentioning to the user, the first is not. Both end with
 * "do not retry", since a retried refusal costs a whole step.
 */
function refusalMessage(toolName: string, outcome: ApprovalOutcome): string {
  const why = outcome.reason === undefined ? "" : ` (${outcome.reason})`;
  if (outcome.decidedBy === "unattended") {
    return `${toolName} needs approval and there is nobody to ask${why}, so it was refused. Do not retry it — take a different approach, or tell the user what you would need.`;
  }
  const who = outcome.decidedBy === "classifier" ? "The approval policy" : "The user";
  return `${who} denied this call${why}. Do not retry it — take a different approach or ask what to do instead.`;
}

function failure(
  call: ToolCall,
  error: unknown,
  events: AgentEventPayload[],
  usage?: Usage,
): ToolOutcome {
  const outcome: ToolOutcome = {
    toolCallId: call.toolCallId,
    toolName: call.toolName,
    error: serializeError(error),
  };
  if (events.length > 0) outcome.events = events;
  // A call that failed still cost what it had spent by then.
  if (usage !== undefined) outcome.usage = usage;
  return outcome;
}

function defaultIdGenerator(): (prefix: string) => string {
  let counter = 0;
  return (prefix) => `${prefix}-${++counter}-${Math.random().toString(36).slice(2, 8)}`;
}
