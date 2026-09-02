import {
  createAgent,
  createCompactor,
  createMemorySessionStore,
  defaultCompactionPolicy,
  type ApprovalHandler,
  type CompactionPolicy,
  type Session,
  type SessionRecordInput,
  type SessionStore,
  type ToolOutcome,
  type ToolRunner,
} from "@wraith-ai/core";
import {
  fixedClock,
  scriptedModel,
  scriptedSummary,
  sequentialIds,
  stubToolRunner,
  type ScriptedStep,
} from "@wraith-ai/testing";
import type { BuildRequest, TuiBuild, TuiDeps } from "../src/deps";

/**
 * A workspace the CLI would have opened, assembled without a disk.
 *
 * The point is to exercise the real turn loop and the real approval seam: the
 * agent is a real `Agent` over a scripted model, the store is the real
 * in-memory one that answers the same contract suite as the file store, and
 * `buildAgent` really does compose a new agent every time it is called — which
 * is what `/model` and `Shift+Tab` depend on.
 */

export interface FakeDepsOptions {
  steps?: readonly ScriptedStep[];
  /** Answers whatever the model asks for, through the approval handler. */
  toolNames?: readonly string[];
  contextLimit?: number;
  titleRecords?: TuiDeps["titleRecords"];
  session?: Session;
  store?: SessionStore;
  modelProfiles?: readonly string[];
  /**
   * A real compactor over a scripted summary, with thresholds small enough to
   * fire. `/compact` is a button on the mechanism from M4, and a fake compactor
   * would leave the interesting half — the records it writes — untested.
   */
  compaction?: { contextLimit: number; policy: CompactionPolicy; summary: string };
}

export interface FakeWorkspace {
  deps: TuiDeps;
  store: SessionStore;
  /** Every build the front end asked for, in order. */
  builds: BuildRequest[];
  /** Builds that were closed, by index — a leaked registry shows up here. */
  closed: number[];
  /** Tool calls that reached the runner, meaning approval let them through. */
  executed: string[];
}

export async function fakeDeps(options: FakeDepsOptions = {}): Promise<FakeWorkspace> {
  const nextId = sequentialIds();
  const store = options.store ?? createMemorySessionStore({ newId: () => nextId("session") });
  const session = options.session ?? (await store.create({ meta: { source: "chat" } }));

  const scripted = scriptedModel(options.steps ?? [{ text: "hello" }]);
  const builds: BuildRequest[] = [];
  const closed: number[] = [];
  const executed: string[] = [];

  const runnerFor = (human: ApprovalHandler | undefined): ToolRunner => {
    const stub = stubToolRunner({ names: options.toolNames ?? ["probe"], output: "ok" });
    return {
      modelTools: stub.modelTools,
      execute: async (call, context): Promise<ToolOutcome> => {
        const answer = await human?.(
          {
            approvalId: `approval-${call.toolCallId}`,
            toolCallId: call.toolCallId,
            toolName: call.toolName,
            input: call.input,
            danger: "exec",
            claim: {},
            summary: `${call.toolName} would run`,
          },
          { sessionId: context.sessionId, runId: context.runId, messages: [] },
        );

        const decision = typeof answer === "string" ? answer : answer?.decision;
        if (decision !== "approved") {
          return {
            toolCallId: call.toolCallId,
            toolName: call.toolName,
            error: {
              code: "tool/denied",
              message: "The user denied this call.",
              details: { toolName: call.toolName },
            },
          };
        }

        executed.push(call.toolName);
        return stub.execute(call, context);
      },
    };
  };

  const compactor =
    options.compaction === undefined
      ? undefined
      : createCompactor({
          model: scriptedSummary(options.compaction.summary).model as never,
          contextLimit: options.compaction.contextLimit,
          policy: options.compaction.policy,
        });

  const contextLimit = options.compaction?.contextLimit ?? options.contextLimit;
  const contextPolicy = options.compaction?.policy ?? defaultCompactionPolicy;

  const buildAgent = async (request: BuildRequest): Promise<TuiBuild> => {
    const index = builds.length;
    builds.push(request);

    const agent = createAgent({
      model: scripted.model as never,
      modelId: request.model ?? "vendor/model",
      providerName: "stub",
      tools: runnerFor(request.human),
      maxSteps: 4,
      now: fixedClock(),
      newId: sequentialIds(),
      ...(contextLimit === undefined ? {} : { contextLimit }),
    });

    return {
      agent: compactor === undefined ? agent : { ...agent, compactor },
      modelRef: request.model ?? "default",
      modelId: request.model ?? "vendor/model",
      providerName: "stub",
      contextLimit,
      contextPolicy,
      close: async () => void closed.push(index),
    };
  };

  const deps: TuiDeps = {
    cwd: "/workspace",
    version: "0.0.0-test",
    mode: "classic",
    colour: false,
    // Off by default so a test that does not care about the wheel never has to
    // reason about escape codes appearing in what it asserts on.
    mouse: false,
    scrollSpeed: 3,
    session,
    store,
    permission: "ask",
    buildAgent,
    newSession: () => store.create({ meta: { source: "chat" } }),
    modelProfiles: options.modelProfiles ?? ["default", "fast"],
    notices: [],
    ...(options.titleRecords === undefined ? {} : { titleRecords: options.titleRecords }),
  };

  return { deps, store, builds, closed, executed };
}

/** Records a titler would return, without a model to write them. */
export function titleAs(title: string): NonNullable<TuiDeps["titleRecords"]> {
  return async (): Promise<SessionRecordInput[]> => [
    { type: "usage", usage: { inputTokens: 20, outputTokens: 4, costMicros: 3 } },
    { type: "title", title, source: "model" },
  ];
}
