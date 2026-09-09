import {
  createAgent,
  createCompactor,
  createMemorySessionStore,
  describeTools,
  defaultCompactionPolicy,
  type ApprovalDecidedBy,
  type ApprovalDecision,
  type ApprovalHandler,
  type ApprovalRequest,
  type CompactionPolicy,
  type Session,
  type SessionRecordInput,
  type SessionStore,
  type ToolDescriber,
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
import type { ApprovalMode } from "../src/state";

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
  /** Where the session starts. Defaults to `ask`, like a bare `wraith chat`. */
  permission?: ApprovalMode;
  /** What `Shift+Tab` may reach. Defaults to the pair without `yolo` (§8.3.1). */
  modes?: readonly ApprovalMode[];
  /**
   * Stands in for the classifier `assemble.ts` composes, and is consulted on
   * exactly the same condition: only while the **live** mode says `auto`. A
   * fake that asked it regardless would pass whether or not the mode is read
   * late, which is the one thing these tests exist to hold.
   */
  classifier?: ApprovalHandler;
  /** A classifier that could not be composed, so the card row can say why. */
  classifierProblem?: string;
  /** How this build's tools name their own calls (§8.1). */
  toolDescriber?: ToolDescriber;
  /** What `@` completion finds. Absent means a host that offers no paths. */
  paths?: readonly string[];
  /** Stands in for `/tools` and `/doctor` running the CLI commands. */
  report?: TuiDeps["report"];
}

/** Who answered, per call. Asserted on instead of "did the tool run" (M5.5). */
export interface FakeApproval {
  toolName: string;
  decision: ApprovalDecision;
  decidedBy: ApprovalDecidedBy;
  reason?: string;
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
  /** Every settled permission question, and who settled it. */
  approvals: FakeApproval[];
}

export async function fakeDeps(options: FakeDepsOptions = {}): Promise<FakeWorkspace> {
  const nextId = sequentialIds();
  const store = options.store ?? createMemorySessionStore({ newId: () => nextId("session") });
  const session = options.session ?? (await store.create({ meta: { source: "chat" } }));

  const scripted = scriptedModel(options.steps ?? [{ text: "hello" }]);
  const builds: BuildRequest[] = [];
  const closed: number[] = [];
  const executed: string[] = [];
  const approvals: FakeApproval[] = [];

  const classifier: ApprovalHandler =
    options.classifier ??
    (async () => ({
      decision: "approved",
      decidedBy: "classifier",
      reason: "the classifier allowed this",
    }));

  const runnerFor = (request: BuildRequest): ToolRunner => {
    const stub = stubToolRunner({ names: options.toolNames ?? ["probe"], output: "ok" });
    return {
      modelTools: stub.modelTools,
      execute: async (call, context): Promise<ToolOutcome> => {
        const asked: ApprovalRequest = {
          approvalId: `approval-${call.toolCallId}`,
          toolCallId: call.toolCallId,
          toolName: call.toolName,
          input: call.input,
          danger: "exec",
          claim: {},
          summary: `${call.toolName} would run`,
        };
        const where = { sessionId: context.sessionId, runId: context.runId, messages: [] };

        /**
         * The chain `assemble.ts` composes, in miniature — and read the same
         * way: the mode is asked for *now*, never remembered from the moment
         * this agent was built (§8.3.1, rule 6). A fake that captured it would
         * pass just as happily against a front end that rebuilds.
         */
        const mode = request.mode();
        const answer =
          mode === "yolo"
            ? { decision: "approved" as const, reason: "permission mode is yolo" }
            : mode === "auto" && options.classifierProblem === undefined
              ? ((await classifier(asked, where)) ?? (await request.human?.(asked, where)))
              : await request.human?.(asked, where);

        const decision = typeof answer === "string" ? answer : answer?.decision;
        approvals.push({
          toolName: call.toolName,
          decision: decision ?? "denied",
          decidedBy:
            answer === undefined || typeof answer === "string"
              ? answer === undefined
                ? "unattended"
                : "user"
              : (answer.decidedBy ?? "user"),
          ...(typeof answer === "object" && answer?.reason !== undefined
            ? { reason: answer.reason }
            : {}),
        });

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
      tools: runnerFor(request),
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
      // A stub runner has no `AgentTool` behind it, so by default nothing can
      // be described and the transcript falls back to raw arguments — which is
      // exactly what a host with unknown tools sees. A test proving the wiring
      // passes its own describer instead.
      tools: options.toolDescriber ?? describeTools([]),
      ...(options.classifierProblem === undefined
        ? {}
        : { classifierProblem: options.classifierProblem }),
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
    permission: options.permission ?? "ask",
    modes: options.modes ?? ["ask", "auto"],
    buildAgent,
    newSession: () => store.create({ meta: { source: "chat" } }),
    modelProfiles: options.modelProfiles ?? ["default", "fast"],
    notices: [],
    ...(options.titleRecords === undefined ? {} : { titleRecords: options.titleRecords }),
    ...(options.report === undefined ? {} : { report: options.report }),
    ...(options.paths === undefined
      ? {}
      : {
          completePath: async (prefix: string) =>
            options.paths?.filter((path) => path.startsWith(prefix)) ?? [],
        }),
  };

  return { deps, store, builds, closed, executed, approvals };
}

/** Records a titler would return, without a model to write them. */
export function titleAs(title: string): NonNullable<TuiDeps["titleRecords"]> {
  return async (): Promise<SessionRecordInput[]> => [
    { type: "usage", usage: { inputTokens: 20, outputTokens: 4, costMicros: 3 } },
    { type: "title", title, source: "model" },
  ];
}
