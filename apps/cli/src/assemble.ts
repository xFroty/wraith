import {
  AgentError,
  agentForModel,
  builtinToolSource,
  chainApproval,
  createClassifierApproval,
  createCompactor,
  createPermissionPolicy,
  createProviderRegistry,
  createTitler,
  createToolRegistry,
  defaultCompactionPolicy,
  loadConfig,
  resolveAuxiliaryModel,
  resolvePrices,
  type Agent,
  type AppPaths,
  type ApprovalHandler,
  type CompactionPolicy,
  type Config,
  type ModelCapabilities,
  type ModelMessage,
  type ModelPrices,
  type PermissionPolicy,
  type PermissionRule,
  type ProviderRegistry,
  type ResolvedModel,
  type Session,
  type SessionRecordInput,
  type SessionStore,
  type ToolRegistry,
  type WorkspaceWrites,
} from "@wraith-ai/core";
import type { ApprovalMode } from "./approval";
import { loadCapabilities, type CapabilitiesForRun } from "./capabilities";
import { surprisingKeySources } from "./key-notice";
import { loadSystemPrompt, trustBoundary } from "./prompt";
import { openSessionStore } from "./store";
import { builtinToolOptions } from "./tool-options";

/**
 * Putting an agent together, in two halves.
 *
 * `wraith run` needs this once and could have kept it inline — it did, for two
 * milestones. The TUI cannot: `/model` changes the model in the middle of a
 * live session, and the model, the classifier and the compactor are bound to
 * `session.id` through `cacheKey` (§5.12), so switching means assembling them
 * *again* while the process runs. A function that does it once on the way to a
 * renderer has no second call to give.
 *
 * The split is along what changes. A **workspace** is what the disk and the
 * network handed us — config, catalog, provider registry, session store — and
 * it is read once. A **build** is what one turn's settings make of that: the
 * permission policy, the tools, the auxiliary models, the agent. Switching the
 * model, or the permission mode, is a second build against the same workspace.
 *
 * The two also differ in who may call them. `openWorkspace` touches the disk
 * and the network, so it stays here in `apps/cli`; the TUI is handed the
 * builder and can only ask for another agent (§8.3).
 */

export interface Workspace {
  /** Workspace root the tools act in. */
  cwd: string;
  config: Config;
  paths: AppPaths;
  capabilities: ModelCapabilities;
  /** Present when there is a catalog that can be refreshed in the background. */
  catalog: CapabilitiesForRun["catalog"];
  registry: ProviderRegistry;
  store: SessionStore;
  /**
   * Anything surprising about where the API key came from (§5.14). Returned as
   * lines rather than written here: this module has no terminal, and the TUI
   * puts them somewhere quite different from the CLI.
   */
  notices: string[];
  /**
   * Reads the config files again and answers with what they say now (§8.2.3).
   *
   * The workspace read them once, and `buildAgent` takes its settings from that
   * copy — so a setting changed from a front end would still be the old one at
   * the next build without this. Only `config` is refreshed: the registry, the
   * catalog and the store were composed from it too, and pretending otherwise
   * would move the same staleness one floor down where it is harder to see.
   */
  reload(): Config;
}

export async function openWorkspace(options: { cwd: string }): Promise<Workspace> {
  const loaded = loadConfig({ cwd: options.cwd });
  const { config, paths } = loaded;
  const { capabilities, catalog } = await loadCapabilities(config, paths.cacheDir);

  const workspace: Workspace = {
    cwd: options.cwd,
    config,
    paths,
    capabilities,
    catalog,
    registry: createProviderRegistry(config, (variable) => process.env[variable], { capabilities }),
    store: openSessionStore(config, paths),
    notices: surprisingKeySources(loaded),
    reload: () => {
      workspace.config = loadConfig({ cwd: options.cwd }).config;
      return workspace.config;
    },
  };

  return workspace;
}

/**
 * Permission settings a front end may change without restarting (§8.2.3).
 *
 * Only the two the file cannot answer for a live session. `mode` is not here
 * because it has its own late-read question already, and the classifier is not
 * here because composing it needs the network.
 */
export interface SessionPermissions {
  workspaceWrites?: WorkspaceWrites;
  /**
   * Added to the rules in the config file, never a replacement for them: a
   * `deny` written down means never, and the policy's strictest-wins merge is
   * what keeps that true (§5.6).
   */
  rules?: readonly PermissionRule[];
}

export interface BuildOptions {
  /**
   * The session this agent answers in. It has to exist before the model is
   * resolved: `cacheKey` is the provider's routing hint, and without it every
   * invocation of a continued conversation lands somewhere that has never seen
   * its prefix (§5.12).
   */
  session: Session;
  /** Profile name or `provider:model`; absent means the configured default. */
  model?: string;
  maxSteps?: number;
  /**
   * Who answers permission questions — **asked at the moment a call needs
   * deciding, never captured here** (§8.3.1, rule 6).
   *
   * A thunk rather than a value because that is the entire difference between
   * `Shift+Tab` working during a turn and waiting for the end of one. The
   * registry asks the policy and the handler per call, so a build that reads
   * the mode late never has to be replaced; a build that reads it early has to
   * be, and replacing it closes the tool registry the running turn is using.
   */
  mode: () => ApprovalMode;
  /**
   * Every mode this process can reach, decided at launch (§8.3.1). Read for one
   * thing only: whether a classifier is worth composing at all.
   */
  modes: readonly ApprovalMode[];
  /**
   * Permission settings this session has changed, asked per call like the mode
   * (§8.2.3).
   *
   * A thunk for the reason the mode is one, and then for a second one that
   * decided it: "allow this command from now on" is answered *on the card, in
   * the middle of a turn*, and a rule that arrived by rebuilding could not take
   * effect until the turn ended — so the next call of the very command just
   * permitted would ask again. A promise a front end cannot keep is worse than
   * one it never made.
   */
  permissions?: () => SessionPermissions;
  /**
   * The last link of the approval chain. The CLI passes a terminal prompt, the
   * TUI a card, a server an unresolved promise — the chain is composed here so
   * that ordering rule lives in one place (§5.13).
   */
  human?: ApprovalHandler;
}

export interface Build {
  agent: Agent;
  resolved: ResolvedModel;
  /** What the catalog says the model's window is, when it says anything. */
  contextLimit?: number;
  /**
   * The thresholds compaction works to, composed once here.
   *
   * Handed out because a context meter has to measure against the point where
   * history is taken away, not against the bare window — and a front end that
   * composed the policy a second time would disagree with the compactor at the
   * first change to it (§5.16.6).
   */
  contextPolicy: CompactionPolicy;
  tools: ToolRegistry;
  /**
   * Why there is no classifier, when `auto` was reachable and one could not be
   * composed. Present only for a build that does not need it yet — needing it
   * now throws instead (§M7, session 2, step 4).
   */
  classifierProblem?: string;
  /**
   * Releases what the build holds. A second build against the same workspace
   * has to close the first, or every `/model` leaks a tool registry.
   */
  close(): Promise<void>;
}

export async function buildAgent(workspace: Workspace, options: BuildOptions): Promise<Build> {
  const { config, paths, cwd } = workspace;

  /**
   * Two policies, composed once, and the live one chosen per call.
   *
   * `decide` stays synchronous and deterministic, which is what §5.13 asks of
   * it: the mode is an input read late, not a question put to anybody. And
   * `yolo` is enforced *here*, by the policy — so the handler keeps its one job
   * of narrowing the space of questions and can never widen the space of
   * actions, whatever the mode says.
   */
  const fromFile = createPermissionPolicy(config.permissions, { cwd });

  /**
   * The configured policy, remade when this session has changed one of its
   * settings — never mutated.
   *
   * What is late here is the *choice between* immutable policies, exactly as it
   * already is for the mode. That distinction is the whole answer to §8.2.3's
   * objection: a verdict stays reproducible because the instance that gave it
   * still describes itself the same way, and the journal records which rule
   * spoke. Memoised on the overrides object, because `decide` runs on every
   * call and composing a policy per call is work done to reach the same answer.
   */
  let lastOverrides: SessionPermissions | undefined;
  let lastPolicy = fromFile;

  const configured = (): PermissionPolicy => {
    const overrides = options.permissions?.();
    if (overrides === undefined) return fromFile;

    if (overrides !== lastOverrides) {
      lastOverrides = overrides;
      lastPolicy = createPermissionPolicy(
        {
          ...config.permissions,
          ...(overrides.workspaceWrites === undefined
            ? {}
            : { workspaceWrites: overrides.workspaceWrites }),
          // Appended, not substituted. A session may widen what it is asked
          // about; it may not quietly drop a `deny` somebody wrote down, and
          // the policy's strictest-wins merge is what enforces that (§5.6).
          rules: [...config.permissions.rules, ...(overrides.rules ?? [])],
        },
        { cwd },
      );
    }

    return lastPolicy;
  };

  // `--yolo` drops the rules along with the mode, as it always has: it means
  // "skip the check", not "check against a friendlier table". A config file
  // saying the same thing is not a flag — its rules are written down, and a
  // `deny` written down means never — so that spelling keeps them.
  const bare = createPermissionPolicy({ mode: "yolo", rules: [] }, { cwd });
  const unchecked = (): PermissionPolicy =>
    config.permissions.mode === "yolo" ? configured() : bare;

  const policy: PermissionPolicy = {
    decide: (query) => (options.mode() === "yolo" ? unchecked() : configured()).decide(query),
  };

  const resolved = await workspace.registry.resolve(options.model, {
    cacheKey: options.session.id,
  });

  /**
   * The classifier is composed when `auto` is *reachable*, not when it is
   * current, and that is two decisions in one line.
   *
   * `Shift+Tab` must not leave the next question waiting on a model resolve.
   * And the escalation counter — three refusals in a row, twenty in total —
   * lives inside this closure, so a classifier rebuilt on every mode change
   * would be a counter cleared by two keystrokes, which is not a counter
   * (§5.13).
   */
  const classifierConfig = config.permissions.classifier;
  let classifier: ApprovalHandler | undefined;
  let classifierProblem: string | undefined;

  if (options.modes.includes("auto")) {
    try {
      const classifierModel = await resolveAuxiliaryModel(workspace.registry, {
        ref: classifierConfig.model,
        inheritFrom: resolved.ref,
        // Its own prefix, so the judge's prompt and the run's do not evict
        // one another from the provider's cache (§5.12).
        cacheKey: `classifier:${options.session.id}`,
      });
      const classifierPricing = pricesFor(config, classifierModel);

      classifier = createClassifierApproval({
        model: classifierModel.model,
        // Its own prices, not the run's: a cheap judge billed at the
        // conversation's rate is invisible to every test (§5.16, decision 3).
        ...(classifierPricing === undefined ? {} : { pricing: classifierPricing }),
        decides: classifierConfig.decides,
        onUnsure: classifierConfig.onUnsure,
        escalateAfter: classifierConfig.escalateAfter,
        // Empty means "use the default", and the default is composed here
        // rather than in the core, which may not read the disk (§4).
        environment:
          classifierConfig.environment.trim() === ""
            ? await trustBoundary(paths, cwd)
            : classifierConfig.environment,
        blockRules: classifierConfig.blockRules,
        allowExceptions: classifierConfig.allowExceptions,
      });
    } catch (error) {
      // Fatal only for somebody who needs it now. A session that merely *could*
      // switch into auto keeps the reason instead and shows it on the card row
      // that would have used it: an option that silently does nothing is worse
      // than one that says why it cannot (§5.10.1).
      if (options.mode() === "auto") throw error;
      classifierProblem = error instanceof Error ? error.message : String(error);
    }
  }

  /**
   * Cheapest first, human last — but only while the mode says so.
   *
   * The chain is composed once and keeps its rule where it belongs: an answer
   * ends it, only silence travels on (§5.13). What is read per call is whether
   * the classifier is in it at all — which is why `permissions.classifier.
   * enabled` is folded into the *mode* by `approvalModes` rather than consulted
   * here. Two roads to "a model answers" mean the bar can say `ask` while one
   * does.
   */
  const chained = chainApproval(classifier, options.human);
  const approval: ApprovalHandler | undefined =
    chained === undefined
      ? undefined
      : (request, context) =>
          classifier !== undefined && options.mode() === "auto"
            ? chained(request, context)
            : (options.human?.(request, context) ?? Promise.resolve(undefined));

  const tools = await createToolRegistry({
    sources: [builtinToolSource(await builtinToolOptions(config, paths))],
    cwd,
    policy,
    ...(approval === undefined ? {} : { approval }),
    ...(config.tools.allow === undefined ? {} : { allow: config.tools.allow }),
    deny: config.tools.deny,
    timeoutMs: config.limits.toolTimeoutMs,
  });

  const contextLimit = workspace.capabilities.lookup(
    resolved.providerName,
    resolved.modelId,
  )?.contextLimit;

  const contextPolicy: CompactionPolicy = {
    ...defaultCompactionPolicy,
    keepLastTurns: config.compaction.keepLastTurns,
    bufferTokens: config.compaction.bufferTokens,
  };

  const compactionModel =
    config.compaction.enabled && contextLimit !== undefined
      ? await resolveAuxiliaryModel(workspace.registry, {
          ref: config.compaction.model,
          inheritFrom: resolved.ref,
          cacheKey: options.session.id,
        })
      : undefined;

  const compactionPricing =
    compactionModel === undefined ? undefined : pricesFor(config, compactionModel);

  const compactor =
    compactionModel === undefined || contextLimit === undefined
      ? undefined
      : createCompactor({
          // Reads `compaction.model`, which until M5.5 was a knob that
          // validated, displayed in `config show`, and changed nothing.
          model: compactionModel.model,
          ...(compactionPricing === undefined ? {} : { pricing: compactionPricing }),
          contextLimit,
          policy: contextPolicy,
        });

  const pricing = pricesFor(config, resolved);
  const agent = agentForModel(resolved, {
    system: await loadSystemPrompt(paths, cwd, resolved.modelId),
    tools,
    maxSteps: options.maxSteps ?? config.limits.maxSteps,
    // Prices and window travel with the agent so the bill and the context meter
    // reach a front end that has no catalog of its own (§5.16).
    ...(pricing === undefined ? {} : { pricing }),
    ...(contextLimit === undefined ? {} : { contextLimit }),
    // No window size means no compactor, deliberately: one that cannot know
    // when to fire is a feature that looks present and does nothing (§5.11).
    ...(compactor === undefined ? {} : { compactor }),
  });

  return {
    agent,
    resolved,
    ...(contextLimit === undefined ? {} : { contextLimit }),
    contextPolicy,
    tools,
    ...(classifierProblem === undefined ? {} : { classifierProblem }),
    close: () => tools.close(),
  };
}

/**
 * What a model costs: the profile's own price, else the catalog's.
 *
 * Each model in a build gets its own — the run's, the compactor's, the
 * classifier's — because they can be three different models, and pricing all
 * three at the conversation's rate is a mistake no assertion about "cost
 * greater than zero" can see (§5.16, decision 3).
 */
function pricesFor(config: Config, model: ResolvedModel): ModelPrices | undefined {
  return resolvePrices(model.info, config.models[model.ref]?.pricing);
}

/**
 * A name for the session, written by a model, as records ready to append.
 *
 * Returns nothing at all when it is switched off, when there is no model to
 * ask, or when the model said nothing usable — and "nothing" is the right
 * answer in all three cases, because the derived title is already there and
 * this only ever improves on it (§5.7).
 *
 * **`wraith chat` calls this and `wraith run` does not**, deliberately. `run`
 * creates a fresh session on every invocation by default, so titling there
 * would put an extra model call on every scripted run of a loop that never
 * opens a picker — the kind of per-invocation tax §5.16.4 is about. The derived
 * name still applies to those sessions.
 */
export async function titleRecords(
  workspace: Workspace,
  input: { session: Session; messages: readonly ModelMessage[]; inheritFrom: string },
): Promise<SessionRecordInput[]> {
  if (!workspace.config.session.autoTitle) return [];

  let model;
  try {
    model = await resolveAuxiliaryModel(workspace.registry, {
      ref: workspace.config.session.titleModel,
      inheritFrom: input.inheritFrom,
      // Its own prefix: a two-hundred-token question must not evict the
      // conversation's prompt from the provider's cache (§5.12).
      cacheKey: `title:${input.session.id}`,
    });
  } catch {
    return [];
  }

  const pricing = pricesFor(workspace.config, model);
  const titler = createTitler({
    model: model.model,
    ...(pricing === undefined ? {} : { pricing }),
  });

  const suggestion = await titler.suggest(input.messages);
  if (suggestion === undefined) return [];

  // Usage first, and as its own record: the title is an artefact, the tokens
  // are money, and only `usage` records move the running totals (§5.16.4).
  return [
    { type: "usage", usage: suggestion.usage },
    { type: "title", title: suggestion.title, source: "model" },
  ];
}

/** Which front end started a session, for `--continue` to filter by (§8.2.2). */
export type SessionSource = "run" | "chat";

export interface OpenedSession {
  session: Session;
  /** True when a new session was created rather than an existing one resumed. */
  startedFresh: boolean;
}

/**
 * New session by default; continuing is something you ask for.
 *
 * `--continue` with nothing to continue creates one and says so instead of
 * failing: the first run of a scheduled job has no predecessor, and an error
 * there would be hostile. Silence would be worse than either (§8.2.2).
 */
export async function openSession(
  store: SessionStore,
  options: { source: SessionSource; sessionId?: string; continueSession: boolean },
): Promise<OpenedSession> {
  if (options.sessionId !== undefined) {
    const found = await store.get(options.sessionId);
    if (found === null) {
      throw new AgentError(
        "session/not-found",
        `No session with id "${options.sessionId}" in this project.`,
        { details: { id: options.sessionId } },
      );
    }
    return { session: found, startedFresh: false };
  }

  if (options.continueSession) {
    // Newest first, and only this front end's own sessions: a scheduled run
    // that latched onto somebody's interactive conversation would inherit its
    // history and write turns nobody typed (§8.2.2).
    const previous = (await store.list()).find((summary) => summary.source === options.source);
    if (previous !== undefined) {
      const found = await store.get(previous.id);
      if (found !== null) return { session: found, startedFresh: false };
    }
  }

  return { session: await store.create({ meta: { source: options.source } }), startedFresh: true };
}
