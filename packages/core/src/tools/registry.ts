import type {
  Preflight,
  ToolCall,
  ToolOutcome,
  ToolRunContext,
  ToolRunner,
} from "../agent/tools";
import { AgentError, serializeError } from "../errors";
import type { AgentEventPayload } from "../events/types";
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
import type { AgentTool, ResourceClaim, ToolContext, ToolTask } from "./define";
import { BACKGROUND_FLAG, callLine, describeCall } from "./describe";
import { exposedName, type ToolSource } from "./source";
import { TASKS_SOURCE_ID, taskStopTool, type OpenTask, type TaskRegistry } from "./tasks";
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
  sources: readonly ToolSource[];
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
  readonly entries: readonly ToolRegistryEntry[];
  /** Always present here, unlike on the port it fills in. */
  preflight(call: ToolCall): Preflight;
  close(): Promise<void>;
}

/** What a call is, before anybody is asked or anything runs. */
type Assessment =
  | { kind: "not-found" }
  | { kind: "invalid"; entry: ToolRegistryEntry; error: unknown }
  | {
      kind: "ready";
      entry: ToolRegistryEntry;
      /** The tool's own input: what the model sent, without the background flag. */
      input: unknown;
      /** The model asked for this call to be deferred. */
      wantsBackground: boolean;
      claim: ResourceClaim;
      verdict: PermissionVerdict;
    };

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

/** Only what reads: a write never joins a group, even when the policy would allow it. */
function concurrencySafe(tool: AgentTool): boolean {
  return tool.danger === "safe" || tool.danger === "read";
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

  const tools = new Map<string, ToolRegistryEntry>();
  for (const source of options.sources) {
    for (const tool of await source.list()) {
      const name = exposedName(source.namespace, tool.name);
      if (!isVisible(name, options)) {
        logger.debug("tool hidden by configuration", { tool: name });
        continue;
      }
      const clash = tools.get(name);
      if (clash !== undefined) {
        throw new AgentError(
          "tool/duplicate-name",
          `Two tool sources both provide "${name}" ("${clash.sourceId}" and "${source.id}").`,
          { details: { tool: name } },
        );
      }
      tools.set(name, { name, sourceId: source.id, tool });
    }
  }

  const tasks = options.tasks;
  // A task nobody can stop is worse than no tasks, so the tool comes with the registry.
  if (tasks !== undefined) {
    const tool = taskStopTool(tasks);
    const clash = tools.get(tool.name);
    if (clash !== undefined) {
      throw new AgentError(
        "tool/duplicate-name",
        `Two tool sources both provide "${tool.name}" ("${clash.sourceId}" and "${TASKS_SOURCE_ID}").`,
        { details: { tool: tool.name } },
      );
    }
    if (isVisible(tool.name, options)) {
      tools.set(tool.name, { name: tool.name, sourceId: TASKS_SOURCE_ID, tool });
    }
  }

  /** Whether calls to this tool may be deferred here: the tool allows it and the host can hold tasks. */
  const deferrable = (tool: AgentTool): boolean => tasks !== undefined && tool.background !== undefined;

  // The model sees the flag; the map keeps the tool as written, so its own
  // schema, claims and description never meet it.
  const modelTools = toModelTools(
    new Map(
      [...tools].map(
        ([name, entry]) =>
          [name, deferrable(entry.tool) ? withBackgroundFlag(entry.tool) : entry.tool] as const,
      ),
    ),
  );

  // Shared by `preflight` and `execute`: two copies of this sequence would
  // drift apart.
  const assess = (call: ToolCall): Assessment => {
    const entry = tools.get(call.toolName);
    if (entry === undefined) return { kind: "not-found" };
    try {
      // Only where we added the flag: another tool may have a field of that name.
      const { input, background } = deferrable(entry.tool)
        ? splitBackground(call.input)
        : { input: call.input, background: false };
      entry.tool.parseInput(input);
      const claim = entry.tool.resources(input);
      const verdict = options.policy.decide({
        toolName: entry.name,
        danger: entry.tool.danger,
        claim,
      });
      return { kind: "ready", entry, input, wantsBackground: background, claim, verdict };
    } catch (error) {
      return { kind: "invalid", entry, error };
    }
  };

  // One question at a time: the policy can change between preflight and
  // execute, and the TUI's single card would lose the first of two questions.
  let approvals: Promise<void> = Promise.resolve();
  const oneAtATime = <T>(question: () => Promise<T>): Promise<T> => {
    const turn = approvals.then(question);
    approvals = turn.then(
      () => undefined,
      () => undefined,
    );
    return turn;
  };

  const askFor = async (
    entry: ToolRegistryEntry,
    call: ToolCall,
    input: unknown,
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
    const summary = callLine(entry.name, describeCall(entry.tool, call.input) ?? "");
    const change = await previewOf(entry.tool, input, context);

    publish({
      type: "tool-approval-request",
      approvalId,
      toolCallId: call.toolCallId,
      toolName: entry.name,
      input: call.input,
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
              input: call.input,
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
      const edit = await tool.preview(input, toolContextFor(context, context.signal, () => {}));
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
    task?: ToolTask,
  ): ToolContext => ({
    cwd: options.cwd,
    signal,
    logger,
    sessionId: context.sessionId,
    runId: context.runId,
    showChange,
    ...(options.roots === undefined ? {} : { roots: options.roots }),
    ...(options.resultsDir === undefined ? {} : { resultsDir: options.resultsDir }),
    ...(task === undefined ? {} : { task }),
  });

  return {
    entries: [...tools.values()],
    modelTools,

    async close(): Promise<void> {
      for (const source of options.sources) await source.close?.();
    },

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
        return failure(
          call,
          new AgentError(
            "tool/not-found",
            `No tool named "${call.toolName}" is available. Available tools: ${[...tools.keys()].join(", ")}.`,
            { details: { toolName: call.toolName } },
          ),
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

      const { entry, input, wantsBackground, claim, verdict } = assessment;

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
            askFor(entry, call, input, claim, verdict, context, publish),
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
        const output =
          tasks !== undefined && entry.tool.background !== undefined
            ? await runDeferrable(entry, input, wantsBackground, call, context, tasks, (signal, task) =>
                toolContextFor(context, signal, showChange, task),
              )
            : await runTool(entry, input, context, toolContextFor(context, context.signal, showChange));

        const outcome: ToolOutcome = {
          toolCallId: call.toolCallId,
          toolName: call.toolName,
          output,
        };
        if (change !== undefined) outcome.change = change;
        if (events.length > 0) outcome.events = events;
        return outcome;
      } catch (error) {
        logger.debug("tool call failed", { tool: entry.name, error: String(error) });
        return failure(call, error, events);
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

const TOLD_WHEN_DONE =
  "You will be told when it ends, so do not wait, sleep or poll for that. Stop it with task_stop.";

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
  contextFor: (signal: AbortSignal, task: ToolTask) => ToolContext,
): Promise<unknown> {
  const cancelled = (): AgentError =>
    new AgentError("run/aborted", `${entry.name} was cancelled.`, {
      details: { toolName: entry.name },
    });
  if (context.signal.aborted) throw cancelled();

  const spec = entry.tool.background ?? { log: false };
  const task = tasks.open({
    toolName: entry.name,
    toolCallId: call.toolCallId,
    label: callLine(entry.name, describeCall(entry.tool, input) ?? ""),
    log: spec.log,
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
    task.discard();
    throw error;
  }

  if (outcome.kind === "done") {
    task.discard();
    return outcome.output;
  }
  if (outcome.kind === "aborted") {
    task.stop("host");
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

function failure(call: ToolCall, error: unknown, events: AgentEventPayload[]): ToolOutcome {
  const outcome: ToolOutcome = {
    toolCallId: call.toolCallId,
    toolName: call.toolName,
    error: serializeError(error),
  };
  if (events.length > 0) outcome.events = events;
  return outcome;
}

function defaultIdGenerator(): (prefix: string) => string {
  let counter = 0;
  return (prefix) => `${prefix}-${++counter}-${Math.random().toString(36).slice(2, 8)}`;
}
