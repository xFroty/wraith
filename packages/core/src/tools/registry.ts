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
import { compactChange, type FileChange, type FileEdit } from "./change";
import type { AgentTool, ResourceClaim, ToolContext } from "./define";
import { callLine, describeCall } from "./describe";
import { exposedName, type ToolSource } from "./source";
import { toModelTools } from "./to-model";

/**
 * The registry is where the loop's `ToolRunner` port is finally filled in: it
 * merges sources, applies allow/deny, asks the policy, asks the human when the
 * policy says to, and runs the tool under a timeout.
 *
 * The rule that shapes all of it: **a refusal is a tool result, not an
 * exception**. The model is told what happened and picks another route; the run
 * survives. An exception only escapes for something the model cannot answer.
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
   * Directories outside the workspace the file tools may use (§5.18). The
   * policy needs the same list: one that lacks it refuses, which is the safe
   * way for the two to disagree.
   */
  roots?: readonly ExtraRoot[];
  /**
   * Where a tool keeps a result too big to return. Must sit inside the
   * workspace or a root, or nothing saved there could be read back (§5.18).
   */
  resultsDir?: string;
  policy: PermissionPolicy;
  /** Missing handler means an "ask" verdict resolves to a refusal. */
  approval?: ApprovalHandler;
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
      claim: ResourceClaim;
      verdict: PermissionVerdict;
    };

/** Only what reads: a write never joins a group, even when the policy would allow it (§5.4.2). */
function concurrencySafe(tool: AgentTool): boolean {
  return tool.danger === "safe" || tool.danger === "read";
}

export async function createToolRegistry(options: ToolRegistryOptions): Promise<ToolRegistry> {
  const logger = options.logger ?? noopLogger;
  const newId = options.newId ?? defaultIdGenerator();

  // The one way these two can disagree and still look like they work.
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

  const modelTools = toModelTools(
    new Map([...tools].map(([name, entry]) => [name, entry.tool] as const)),
  );

  // Shared by `preflight` and `execute`: two copies of this sequence would drift apart (§5.4.2).
  const assess = (call: ToolCall): Assessment => {
    const entry = tools.get(call.toolName);
    if (entry === undefined) return { kind: "not-found" };
    try {
      entry.tool.parseInput(call.input);
      const claim = entry.tool.resources(call.input);
      const verdict = options.policy.decide({
        toolName: entry.name,
        danger: entry.tool.danger,
        claim,
      });
      return { kind: "ready", entry, claim, verdict };
    } catch (error) {
      return { kind: "invalid", entry, error };
    }
  };

  // One question at a time: the policy can change between preflight and execute,
  // and the TUI's single card would lose the first of two questions (§5.4.2).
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
    // The same line the transcript shows, built the same way, so the question
    // and the record of it cannot read differently (§8.1). Full arguments still
    // travel beside it in `input`: shortening belongs to whoever draws, and an
    // approval prompt never shortens.
    const summary = callLine(entry.name, describeCall(entry.tool, call.input) ?? "");
    const change = await previewOf(entry.tool, call.input, context);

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

    // No handler means nobody can be asked; a handler that answers with nothing
    // means nobody *was* asked (§5.13). Both refuse, and neither message may
    // claim a user said no — the registry sees one handler and knows nothing
    // about the chain a host may have built from it.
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
  ): ToolContext => ({
    cwd: options.cwd,
    signal,
    logger,
    sessionId: context.sessionId,
    runId: context.runId,
    showChange,
    ...(options.roots === undefined ? {} : { roots: options.roots }),
    ...(options.resultsDir === undefined ? {} : { resultsDir: options.resultsDir }),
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
      // Published straight away when the caller can take them, collected into
      // the outcome when it cannot — never both, or one approval is recorded
      // twice (§5.4.1).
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

      const { entry, claim, verdict } = assessment;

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
            askFor(entry, call, claim, verdict, context, publish),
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
        const output = await runTool(
          entry,
          call.input,
          context,
          toolContextFor(context, context.signal, (edit) => {
            change = compactChange(edit);
          }),
        );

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
 * No timeout here. A single one over every tool cut `bash` short of the limit
 * it offers the model, and could stop nothing that ignored its signal; the
 * tools that can run long carry their own, as in every agent we compared (§M7.6).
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

function isVisible(name: string, options: ToolRegistryOptions): boolean {
  if (options.deny?.some((pattern) => matchPattern(pattern, name)) === true) return false;
  if (options.allow === undefined) return true;
  return options.allow.some((pattern) => matchPattern(pattern, name));
}

/**
 * The model has to be able to tell "a person said no" from "nobody was there",
 * because the second one is worth mentioning back to the user and the first is
 * not. Both end with the same instruction: a refusal the model retries is a
 * refusal that costs a whole step.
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
