import type { ToolCall, ToolOutcome, ToolRunContext, ToolRunner } from "../agent/tools";
import { AgentError, serializeError } from "../errors";
import type { AgentEventPayload } from "../events/types";
import { noopLogger, type Logger } from "../logger";
import { matchPattern } from "../permissions/match";
import {
  resolveApproval,
  type ApprovalHandler,
  type ApprovalOutcome,
  type PermissionPolicy,
} from "../permissions/types";
import type { AgentTool, ToolContext } from "./define";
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
  /** Workspace root. Tools cannot touch anything outside it. */
  cwd: string;
  policy: PermissionPolicy;
  /** Missing handler means an "ask" verdict resolves to a refusal. */
  approval?: ApprovalHandler;
  logger?: Logger;
  /** Name globs; deny wins, and an allow list makes everything else invisible. */
  allow?: readonly string[];
  deny?: readonly string[];
  timeoutMs?: number;
  newId?: (prefix: string) => string;
}

export interface ToolRegistry extends ToolRunner {
  readonly entries: readonly ToolRegistryEntry[];
  close(): Promise<void>;
}

const DEFAULT_TIMEOUT_MS = 120_000;

export async function createToolRegistry(options: ToolRegistryOptions): Promise<ToolRegistry> {
  const logger = options.logger ?? noopLogger;
  const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const newId = options.newId ?? defaultIdGenerator();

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

  return {
    entries: [...tools.values()],
    modelTools,

    async close(): Promise<void> {
      for (const source of options.sources) await source.close?.();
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
      const entry = tools.get(call.toolName);

      if (entry === undefined) {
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

      try {
        entry.tool.parseInput(call.input);
        const claim = entry.tool.resources(call.input);

        const verdict = options.policy.decide({
          toolName: entry.name,
          danger: entry.tool.danger,
          claim,
        });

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
          const approvalId = newId("approval");
          // The same line the transcript shows, built the same way, so the
          // question and the record of it cannot read differently (§8.1). Full
          // arguments still travel beside it in `input`: shortening belongs to
          // whoever draws, and an approval prompt never shortens.
          const summary = callLine(entry.name, describeCall(entry.tool, call.input) ?? "");

          publish({
            type: "tool-approval-request",
            approvalId,
            toolCallId: call.toolCallId,
            toolName: entry.name,
            input: call.input,
            danger: entry.tool.danger,
            summary,
          });

          // No handler means nobody can be asked; a handler that answers with
          // nothing means nobody *was* asked (§5.13). Both refuse, and neither
          // message may claim a user said no — the registry sees one handler
          // and knows nothing about the chain a host may have built from it.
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

        const output = await runTool(entry, call.input, context, {
          cwd: options.cwd,
          logger,
          timeoutMs,
        });

        const outcome: ToolOutcome = {
          toolCallId: call.toolCallId,
          toolName: call.toolName,
          output,
        };
        if (events.length > 0) outcome.events = events;
        return outcome;
      } catch (error) {
        logger.debug("tool call failed", { tool: entry.name, error: String(error) });
        return failure(call, error, events);
      }
    },
  };
}

interface RunOptions {
  cwd: string;
  logger: Logger;
  timeoutMs: number;
}

/**
 * The timeout both cancels the tool (through its signal) and rejects the call,
 * so a tool that ignores its signal still cannot hold the run open. Killing the
 * process behind that signal is `bin.ts`'s job, and means the whole process
 * group — a signal to the shell alone leaves what the shell started.
 */
async function runTool(
  entry: ToolRegistryEntry,
  input: unknown,
  context: ToolRunContext,
  options: RunOptions,
): Promise<unknown> {
  // A cancelled run starts nothing new. Racing would not do: a tool that
  // resolves immediately would win the race and run anyway.
  if (context.signal.aborted) {
    throw new AgentError("run/aborted", `${entry.name} was cancelled.`, {
      details: { toolName: entry.name },
    });
  }

  const timeout = AbortSignal.timeout(options.timeoutMs);
  const signal = AbortSignal.any([context.signal, timeout]);

  const toolContext: ToolContext = {
    cwd: options.cwd,
    signal,
    logger: options.logger,
    sessionId: context.sessionId,
    runId: context.runId,
  };

  return Promise.race([
    entry.tool.execute(input, toolContext),
    rejectWhenAborted(signal, timeout, entry.name, options.timeoutMs),
  ]);
}

function rejectWhenAborted(
  signal: AbortSignal,
  timeout: AbortSignal,
  toolName: string,
  timeoutMs: number,
): Promise<never> {
  const abortError = (): AgentError =>
    timeout.aborted
      ? new AgentError("tool/timeout", `${toolName} took longer than ${String(timeoutMs)} ms.`, {
          details: { toolName },
        })
      : new AgentError("run/aborted", `${toolName} was cancelled.`, { details: { toolName } });

  return new Promise((_, reject) => {
    if (signal.aborted) {
      reject(abortError());
      return;
    }
    signal.addEventListener("abort", () => reject(abortError()), { once: true });
  });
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
