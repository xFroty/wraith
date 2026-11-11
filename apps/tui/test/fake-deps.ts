import {
  AgentError,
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
  type DangerLevel,
  type PermissionRule,
  type ResourceClaim,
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
  testModel,
  type ScriptedStep,
} from "@wraith-ai/testing";
import type {
  BuildRequest,
  ClipboardImage,
  CopyReceipt,
  ModelOption,
  ProviderStatus,
  TuiBuild,
  TuiDeps,
} from "../src/deps";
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
   * fire. `/compact` is a button on the mechanism, and a fake compactor
   * would leave the interesting half — the records it writes — untested.
   */
  compaction?: { contextLimit: number; policy: CompactionPolicy; summary: string };
  /** Where the session starts. Defaults to `ask`, like a bare `wraith chat`. */
  permission?: ApprovalMode;
  /** What `Shift+Tab` may reach. Defaults to the pair without `yolo`. */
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
  /** How this build's tools name their own calls. */
  toolDescriber?: ToolDescriber;
  /** What `@` completion finds. Absent means a host that offers no paths. */
  paths?: readonly string[];
  /** Stands in for `/tools` and `/doctor` running the CLI commands. */
  report?: TuiDeps["report"];
  /**
   * What the call being approved claims it touches. Empty by default, which is
   * what a tool declaring nothing looks like; a command here is what makes the
   * card offer a standing grant (`grant.ts`).
   */
  claim?: ResourceClaim;
  /** What the call being approved declares itself to be; a command unless said otherwise. */
  danger?: DangerLevel;
  /** Absent means a host with nowhere to write settings, like `--no-config`. */
  settings?: false;
  /** What the config files say before anything is written from the screen. */
  settingValues?: Record<string, unknown>;
  /**
   * Values a layer above the written one holds — a project's file over the
   * user's — so a write lands and the merged answer still says something else.
   */
  settingsAbove?: Record<string, unknown>;
  /**
   * How the fake clipboard answers. Absent means a confirmed native write;
   * `false` means a host with no clipboard at all.
   */
  clipboard?: false | CopyReceipt;
  /** What reading an image off the clipboard finds. Absent: nothing. */
  clipboardImage?: ClipboardImage;
  /** Files a pasted path may name, by the path as pasted. */
  files?: Record<string, Uint8Array>;
  /** What `/model` searches. Absent means a host with no catalog. */
  models?: readonly ModelOption[];
  /** The levels the catalog lists for every model built. */
  efforts?: readonly string[];
  /** Whether the catalog says the models reason. */
  reasons?: boolean;
  /** What a session was running, as the host reads it from the config. */
  resumeModel?: TuiDeps["resumeModel"];
  /** Models a build refuses, the way one whose provider left the config does. */
  unusable?: readonly string[];
  /** `--model`: what to start on, over the default and a resumed session's. */
  model?: string;
  /**
   * What a build that names no model throws — a host with no `defaultModel`
   * fails the way the registry does, with `model/not-configured`. A
   * `config/missing-api-key` stops being thrown once that provider has a key.
   */
  defaultFails?: AgentError;
  /** What the host says about each provider. Absent means a host that cannot say. */
  providers?: readonly ProviderStatus[];
  /**
   * Providers whose models cannot be built until a key is stored for them —
   * the registry's `config/missing-api-key`, for refs written `provider:model`.
   */
  keyless?: readonly string[];
  /** A browser sign-in the test drives. Absent means only a terminal can sign in. */
  signIn?: TuiDeps["signIn"];
  /** What every turn fails with — a request refused before the model said a word. */
  turnFails?: AgentError;
  /** The host's advice for an error. Absent means a host that adds none. */
  hint?: TuiDeps["hint"];
  /** The session's inbox and tasks. Absent means a host with no background work. */
  runtime?: TuiDeps["runtime"];
  /** The host's MCP servers. Absent means a host without them. */
  mcp?: TuiDeps["mcp"];
}

/** Who answered, per call. Asserted on instead of "did the tool run". */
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
  /** Settings written to the "file", in order. */
  saved: { path: string; value: unknown; layer: string }[];
  /** Rules appended to the "file", in order. */
  addedRules: PermissionRule[];
  /** Provider keys stored, in order. Asserted on to prove where they went. */
  keys: { provider: string; key: string }[];
  /** Everything written to the clipboard, in order. */
  copied: string[];
  /** The prompt of every call the model got, in order. */
  modelCalls: readonly unknown[];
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
  const saved: { path: string; value: unknown; layer: string }[] = [];
  const addedRules: PermissionRule[] = [];
  const keys: { provider: string; key: string }[] = [];
  const copied: string[] = [];
  const receipt: CopyReceipt =
    options.clipboard === undefined || options.clipboard === false
      ? { via: "fake", confirmed: true }
      : options.clipboard;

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
          danger: options.danger ?? "exec",
          claim: options.claim ?? {},
          summary: `${call.toolName} would run`,
        };
        const where = { sessionId: context.sessionId, runId: context.runId, messages: [] };

        /**
         * The chain `assemble.ts` composes, in miniature — and read the same
         * way: the mode is asked for *now*, never remembered from the moment
         * this agent was built. A fake that captured it would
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
    if (request.model !== undefined && options.unusable?.includes(request.model) === true) {
      throw new Error(`Unknown provider in "${request.model}".`);
    }
    const hasKey = (provider: unknown): boolean => keys.some((entry) => entry.provider === provider);
    if (request.model === undefined && options.defaultFails !== undefined) {
      const failure = options.defaultFails;
      const keyed = failure.code === "config/missing-api-key" && hasKey(failure.details["provider"]);
      if (!keyed) throw failure;
    }
    const provider = request.model?.split(":")[0];
    if (provider !== undefined && options.keyless?.includes(provider) === true && !hasKey(provider)) {
      throw new AgentError("config/missing-api-key", `Provider "${provider}" has no API key.`, {
        details: { provider },
      });
    }
    const index = builds.length;
    builds.push(request);

    // Refused at the request, which is where a missing sign-in is found out.
    const failure = options.turnFails;
    const model =
      failure === undefined
        ? scripted.model
        : {
            ...(scripted.model as object),
            doStream: async () => {
              throw failure;
            },
          };

    const agent = createAgent({
      model: testModel(model as never, { modelId: request.model ?? "vendor/model" }),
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
      effort: request.effort === "provider-default" ? undefined : request.effort,
      efforts: options.efforts,
      reasons: options.reasons,
      close: async () => void closed.push(index),
    };
  };

  const deps: TuiDeps = {
    cwd: "/workspace",
    location: "~/workspace",
    glyphs: "unicode",
    version: "0.0.0-test",
    mode: "classic",
    colour: false,
    // Off by default so a test that does not care about the wheel never has to
    // reason about escape codes appearing in what it asserts on.
    mouse: false,
    scrollSpeed: 3,
    // A scripted model asks within milliseconds of `Enter`, so the production
    // wait would put a second in front of every card. The typing tests set one.
    approvalIdleMs: 0,
    copyOnSelect: true,
    nativeSelectKey: "Shift",
    session,
    store,
    ...(options.model === undefined ? {} : { model: options.model }),
    permission: options.permission ?? "ask",
    modes: options.modes ?? ["ask", "auto"],
    ...(options.hint === undefined ? {} : { hint: options.hint }),
    ...(options.runtime === undefined ? {} : { runtime: options.runtime }),
    ...(options.mcp === undefined ? {} : { mcp: options.mcp }),
    buildAgent,
    newSession: () => store.create({ meta: { source: "chat" } }),
    modelProfiles: options.modelProfiles ?? ["default", "fast"],
    ...(options.models === undefined ? {} : { models: () => options.models ?? [] }),
    ...(options.resumeModel === undefined ? {} : { resumeModel: options.resumeModel }),
    ...(options.providers === undefined
      ? {}
      : {
          // A key stored a moment ago reads as connected, as the host's own answer would.
          providers: async (only?: string) =>
            (options.providers ?? [])
              .filter((provider) => only === undefined || provider.name === only)
              .map((provider) => ({
                ...provider,
                ready: provider.ready || keys.some((entry) => entry.provider === provider.name),
              })),
        }),
    ...(options.signIn === undefined ? {} : { signIn: options.signIn }),
    notices: [],
    ...(options.clipboard === false
      ? {}
      : {
          clipboard: {
            copy: async (text: string): Promise<CopyReceipt> => {
              copied.push(text);
              return receipt;
            },
            readImage: async (): Promise<ClipboardImage> => options.clipboardImage ?? { kind: "empty" },
          },
        }),
    readFile: async (path: string) => options.files?.[path],
    ...(options.titleRecords === undefined ? {} : { titleRecords: options.titleRecords }),
    ...(options.report === undefined ? {} : { report: options.report }),
    ...(options.paths === undefined
      ? {}
      : {
          completePath: async (prefix: string) =>
            options.paths?.filter((path) => path.startsWith(prefix)) ?? [],
        }),
    ...(options.settings === false
      ? {}
      : {
          settings: {
            values: async (wanted) =>
              Object.fromEntries(
                wanted.map((path) => [
                  path,
                  // Last write wins, exactly as re-reading the files would —
                  // unless a layer above says otherwise.
                  options.settingsAbove?.[path] ??
                    saved.findLast((entry) => entry.path === path)?.value ??
                    options.settingValues?.[path],
                ]),
              ),
            save: async (change) => {
              saved.push({ path: change.path, value: change.value, layer: change.layer });
              return `/fake/${change.layer}.json`;
            },
            addRule: async (rule, layer) => {
              addedRules.push(rule);
              return `/fake/${layer}.json`;
            },
            saveKey: async (provider, key) => {
              keys.push({ provider, key });
              return "/fake/credentials.json";
            },
          },
        }),
  };

  return {
    deps,
    store,
    builds,
    closed,
    executed,
    approvals,
    saved,
    addedRules,
    keys,
    copied,
    modelCalls: scripted.calls,
  };
}

/** Records a titler would return, without a model to write them. */
export function titleAs(title: string): NonNullable<TuiDeps["titleRecords"]> {
  return async (): Promise<SessionRecordInput[]> => [
    { type: "usage", usage: { inputTokens: 20, outputTokens: 4, costMicros: 3 } },
    { type: "title", title, source: "model" },
  ];
}
