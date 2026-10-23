import {
  AgentError,
  agentForModel,
  chainApproval,
  checkoutMeta,
  createClassifierApproval,
  createCompactor,
  createInbox,
  createLayeredPolicy,
  createMcpServers,
  createPermissionPolicy,
  createProviderRegistry,
  createTaskRegistry,
  createTitler,
  createToolRegistry,
  defaultCompactionPolicy,
  inCheckout,
  resolveAuxiliaryModel,
  resolvePrices,
  resumeModel,
  type Agent,
  type AppPaths,
  type ApprovalHandler,
  type CompactionPolicy,
  type Config,
  type InboxQueue,
  type McpServers,
  type ModelCapabilities,
  type ModelMessage,
  type ModelPrices,
  type PermissionPolicy,
  type ProviderRegistry,
  type ReasoningEffort,
  type ResolvedModel,
  type Session,
  type SessionPlace,
  type SessionRecordInput,
  type SessionPermissions,
  type SessionStore,
  type TaskRegistry,
  type ToolRegistry,
  type ToolRunner,
  type WebToolOptions,
} from "@wraith-ai/core";
import type { ApprovalMode } from "./approval";
import { loadCapabilities, type CapabilitiesForRun } from "./capabilities";
import { loadHostConfig, type HostConfig } from "./host-config";
import { surprisingKeySources } from "./key-notice";
import { fileCredentialStore } from "./oauth-store";
import { loadSystemPrompt, trustBoundary } from "./prompt";
import { dropEmptyScratchpad, dropEmptyTasksDir, sessionRoots, touchScratchpad } from "./roots";
import { openSessionStore } from "./store";
import { toolSources, webToolOptions } from "./tool-options";
import { mcpEnv, providerEnv, type Scope } from "./trust";

/**
 * Assembles the agent in two halves. A workspace is read once from disk and
 * network: config, catalog, provider registry, session store. A build turns
 * turn settings into the permission policy, tools and agent for one session,
 * bound to it through `cacheKey`; a model or mode change makes another build.
 * `openWorkspace` touches disk and network, so it stays in `apps/cli`; the
 * TUI gets only the builder.
 */

export interface Workspace {
  /** Workspace root the tools act in. */
  cwd: string;
  config: HostConfig;
  paths: AppPaths;
  capabilities: ModelCapabilities;
  /** Present when there is a catalog that can be refreshed in the background. */
  catalog: CapabilitiesForRun["catalog"];
  registry: ProviderRegistry;
  store: SessionStore;
  /**
   * Anything surprising about where the API key came from, returned as lines:
   * this module has no terminal to print them to.
   */
  notices: string[];
  /** What the web tools are built with: whether search is on, and its key. */
  web: WebToolOptions;
  /**
   * The MCP servers, started at open and kept for the whole process: a build is
   * made again on every model change and must not restart them. `reload()`
   * starts, stops and restarts what the files now say. Close it on the way out.
   */
  mcp: McpServers;
  /**
   * Reads the config files again and returns what they say now. `buildAgent`
   * takes its settings from the copy read at open, so a change is seen only
   * after `reload()` runs. The registry is made again too: it reads keys and
   * the provider list at creation, so a key stored since then reaches nothing
   * until `reload()` runs. Read `workspace.registry` where it is used; a copy
   * kept in a variable is the old one.
   *
   * The store is left alone: it holds the session not yet on disk.
   */
  reload(): HostConfig;
  /**
   * Reads the catalog again, for a provider the config did not name before. The
   * cache is cut to the providers known when it was fetched; when that cut is
   * stale, the network is asked once, time-boxed.
   */
  reloadCatalog(): Promise<void>;
}

type Loaded = ReturnType<typeof loadHostConfig>;

/** How long a newly added provider's model list is worth waiting for. */
const CATALOG_WAIT_MS = 3_000;

/** The one place a registry is made, at start and on every reload. */
function registryFor(loaded: Loaded, capabilities: ModelCapabilities): ProviderRegistry {
  return createProviderRegistry(loaded.config, {
    env: providerEnv(loaded),
    capabilities,
    credentials: fileCredentialStore(loaded.paths.userOAuthDir),
  });
}

export async function openWorkspace(scope: Scope): Promise<Workspace> {
  const loaded = loadHostConfig(scope);
  const { config, paths } = loaded;
  const { capabilities, catalog } = await loadCapabilities(config, paths.cacheDir);

  const workspace: Workspace = {
    cwd: scope.cwd,
    config,
    paths,
    capabilities,
    catalog,
    registry: registryFor(loaded, capabilities),
    store: openSessionStore(config, paths),
    notices: surprisingKeySources(loaded),
    web: webToolOptions(loaded),
    mcp: createMcpServers(config.mcpServers, {
      cwd: scope.cwd,
      env: mcpEnv(loaded),
      jobDir: paths.cacheDir,
    }),
    reload: () => {
      const again = loadHostConfig(scope);
      workspace.config = again.config;
      workspace.registry = registryFor(again, workspace.capabilities);
      workspace.web = webToolOptions(again);
      workspace.mcp.update(again.config.mcpServers);
      return workspace.config;
    },
    reloadCatalog: async () => {
      const again = loadHostConfig(scope);
      const next = await loadCapabilities(again.config, again.paths.cacheDir);
      if (next.catalog?.isStale() === true) {
        // Waited for, but briefly: the model list opens right after, and an
        // empty one reads as broken. A slower fetch still lands in this object.
        await Promise.race([
          next.catalog.refresh().catch(() => undefined),
          new Promise((resolve) => setTimeout(resolve, CATALOG_WAIT_MS)),
        ]);
      }
      workspace.config = again.config;
      workspace.capabilities = next.capabilities;
      workspace.catalog = next.catalog;
      workspace.registry = registryFor(again, next.capabilities);
      workspace.web = webToolOptions(again);
    },
  };

  return workspace;
}

/** Re-exported so a host wiring this up has one import, not two. */
export type { SessionPermissions };

export interface BuildOptions {
  /**
   * The session this agent answers in. It must exist before the model is
   * resolved: its id is the `cacheKey`, the provider's routing hint, and
   * without it a continued conversation misses the cache.
   */
  session: Session;
  /** Profile name or `provider:model`; absent means the configured default. */
  model?: string;
  /** Effort over the profile's, for this build only. */
  reasoning?: ReasoningEffort;
  maxSteps?: number;
  /**
   * Who answers permission questions. Read per call, when the call needs
   * deciding, and never captured here: that is what lets `Shift+Tab` work
   * during a turn. A build that captured it would have to be replaced, and
   * replacing it closes the tool registry the running turn is using.
   */
  mode: () => ApprovalMode;
  /**
   * Every mode this process can reach, decided at launch. Read for one thing
   * only: whether a classifier is worth composing at all.
   */
  modes: readonly ApprovalMode[];
  /**
   * Permission settings this session has changed, asked per call like the mode.
   * A rule added on the card applies to the next call of that command in the
   * same turn. A rebuild would apply it only after the turn ended, and that
   * call would ask again.
   */
  permissions?: () => SessionPermissions;
  /**
   * The last link of the approval chain. The chain is composed here, so its
   * ordering lives in one place.
   */
  human?: ApprovalHandler;
  /**
   * The session's background tasks, from `sessionRuntime`. Not made here: a
   * build is replaced on every change of model, and tasks have to outlive it.
   */
  tasks?: TaskRegistry;
}

/** What a session keeps beside its agent: where things arrive, and what runs behind it. */
export interface SessionRuntime {
  inbox: InboxQueue;
  tasks: TaskRegistry;
}

/**
 * One inbox and one task registry for a session. The same inbox has to reach
 * whatever runs the turns: tasks put their endings into this one.
 */
export function sessionRuntime(workspace: Workspace, session: Session): SessionRuntime {
  const { tasksDir } = sessionRoots(workspace.config, workspace.paths, session.id);
  const inbox = createInbox();
  const tasks = createTaskRegistry({ dir: tasksDir, inbox });

  return {
    inbox,
    tasks: {
      ...tasks,
      close: () => {
        tasks.close();
        dropEmptyTasksDir(tasksDir);
      },
    },
  };
}

export interface Build {
  agent: Agent;
  resolved: ResolvedModel;
  /** What the catalog says the model's window is, when it says anything. */
  contextLimit?: number;
  /**
   * The thresholds compaction works to, composed once here. A context meter
   * measures against them, not against the bare window, and a second
   * composition would disagree with the compactor at the first change to it.
   */
  contextPolicy: CompactionPolicy;
  tools: ToolRegistry;
  /**
   * Why there is no classifier, when `auto` was reachable and one could not be
   * composed. Set only when the mode is not `auto`; in `auto` the build throws.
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
   * Two policies, and the live one chosen per call. The layering of file
   * settings and session changes is the core's; what is left here is what
   * `--yolo` means. `decide` stays synchronous and deterministic. `yolo` is
   * enforced here, by the policy, so the approval handler can narrow the
   * questions and never widen the actions, whatever the mode says.
   */
  // Per session, like the model: a new session gets new results and a new
  // scratch directory.
  const outside = sessionRoots(config, paths, options.session.id);
  const { roots, resultsDir, scratchpad } = outside;

  const configured = createLayeredPolicy(
    config.permissions,
    () => options.permissions?.(),
    { cwd, roots },
  );

  // `--yolo` drops the rules along with the mode: it skips the check. A config
  // file that sets `yolo` keeps its rules: a `deny` written down means never.
  const bare = createPermissionPolicy({ mode: "yolo", rules: [] }, { cwd, roots });
  const unchecked = (): PermissionPolicy =>
    config.permissions.mode === "yolo" ? configured : bare;

  const policy: PermissionPolicy = {
    decide: (query) => (options.mode() === "yolo" ? unchecked() : configured).decide(query),
  };

  // Effort, most specific first: this build's, the profile's, then
  // `defaultEffort`. A profile names one model; the default names none.
  const profile = config.models[options.model ?? config.defaultModel ?? ""];
  let reasoning = options.reasoning;
  if (profile?.reasoning !== undefined) {
    // "default" asked for by name means the profile's own, not the provider's.
    if (reasoning === "provider-default") reasoning = undefined;
  } else {
    reasoning ??= config.defaultEffort;
  }

  const resolved = await workspace.registry.resolve(options.model, {
    cacheKey: options.session.id,
    ...(reasoning === undefined ? {} : { reasoning }),
  });

  /**
   * The classifier is composed when `auto` is reachable, not when it is
   * current. `Shift+Tab` must not leave the next question waiting on a model
   * resolve. The escalation counter (three refusals in a row, twenty in total)
   * lives in this closure: a classifier rebuilt on a mode change clears it.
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
        // one another from the provider's cache.
        cacheKey: `classifier:${options.session.id}`,
      });
      const classifierPricing = pricesFor(config, classifierModel);

      classifier = createClassifierApproval({
        model: classifierModel.model,
        // Its own prices, not the run's: a cheap judge billed at the
        // conversation's rate is invisible to every test.
        ...(classifierPricing === undefined ? {} : { pricing: classifierPricing }),
        decides: classifierConfig.decides,
        onUnsure: classifierConfig.onUnsure,
        escalateAfter: classifierConfig.escalateAfter,
        // So the first stage thinks as little as this model takes: a bare
        // `none` can be refused, and then every question falls to a person.
        modelInfo: classifierModel.info,
        // Empty means "use the default", composed here because the core may not
        // read the disk.
        environment:
          classifierConfig.environment.trim() === ""
            ? await trustBoundary(paths, cwd, outside)
            : classifierConfig.environment,
        blockRules: classifierConfig.blockRules,
        allowExceptions: classifierConfig.allowExceptions,
      });
    } catch (error) {
      // Fatal only when `auto` is the current mode. Otherwise the reason is
      // kept and shown on the card row that would have used it.
      if (options.mode() === "auto") throw error;
      classifierProblem = error instanceof Error ? error.message : String(error);
    }
  }

  /**
   * Cheapest first, human last, and only while the mode says so. The chain is
   * composed once: an answer ends it, and only silence travels on. Whether the
   * classifier is in it is read per call, which is why
   * `permissions.classifier.enabled` is folded into the mode by `approvalModes`
   * rather than consulted here. Two roads to "a model answers" mean the bar can
   * say `ask` while one does.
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
    sources: [...(await toolSources(config, paths, workspace.web)), workspace.mcp.toolSource()],
    cwd,
    roots,
    ...(resultsDir === undefined ? {} : { resultsDir }),
    policy,
    ...(approval === undefined ? {} : { approval }),
    ...(options.tasks === undefined ? {} : { tasks: options.tasks }),
    ...(config.tools.allow === undefined ? {} : { allow: config.tools.allow }),
    deny: config.tools.deny,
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
          // Reads `compaction.model`, resolved above.
          model: compactionModel.model,
          ...(compactionPricing === undefined ? {} : { pricing: compactionPricing }),
          contextLimit,
          policy: contextPolicy,
        });

  // The scratch directory is made when a tool first runs, not here: a chat
  // opened and left without a word must leave nothing behind.
  const runner: ToolRunner = {
    modelTools: tools.modelTools,
    preflight: (call) => tools.preflight(call),
    execute: (call, context) => {
      touchScratchpad(scratchpad);
      return tools.execute(call, context);
    },
    ...(tools.onDemandTools === undefined ? {} : { onDemandTools: tools.onDemandTools }),
  };

  const pricing = pricesFor(config, resolved);
  const agent = agentForModel(resolved, {
    system: await loadSystemPrompt(paths, cwd, resolved.modelId, outside),
    tools: runner,
    maxSteps: options.maxSteps ?? config.limits.maxSteps,
    // Prices and window travel with the agent so the bill and the context meter
    // reach a front end that has no catalog of its own.
    ...(pricing === undefined ? {} : { pricing }),
    ...(contextLimit === undefined ? {} : { contextLimit }),
    // No window size means no compactor: one that cannot know when to fire is a
    // feature that looks present and does nothing.
    ...(compactor === undefined ? {} : { compactor }),
  });

  return {
    agent,
    resolved,
    ...(contextLimit === undefined ? {} : { contextLimit }),
    contextPolicy,
    tools,
    ...(classifierProblem === undefined ? {} : { classifierProblem }),
    close: async () => {
      await tools.close();
      dropEmptyScratchpad(scratchpad);
    },
  };
}

export interface ResumedBuild {
  built: Build;
  /** Why the session's own model was not used, when it was not. */
  notice?: string;
}

/**
 * A build that carries on with what a resumed session was running.
 *
 * The session's model and effort unless the caller named a model — an
 * explicit `--model` wins. A model that can no longer be used (its provider
 * left the config, its key is gone) is not a failed resume: the default takes
 * over and the notice says so.
 */
export async function buildForSession(
  workspace: Workspace,
  options: BuildOptions,
): Promise<ResumedBuild> {
  const resumed = options.model === undefined ? resumeModel(workspace.config, options.session) : {};

  try {
    return { built: await buildAgent(workspace, { ...resumed, ...options }) };
  } catch (error) {
    if (resumed.model === undefined) throw error;
    const reason = error instanceof Error ? error.message : String(error);
    return {
      built: await buildAgent(workspace, options),
      notice: `This session ran on ${resumed.model}, which cannot be used now — continuing on the default model. (${reason})`,
    };
  }
}

/**
 * What a model costs: the profile's own price, else the catalog's.
 *
 * Each model in a build gets its own, since the run, the compactor and the
 * classifier can be three different models. One rate for all three is wrong.
 */
function pricesFor(config: Config, model: ResolvedModel): ModelPrices | undefined {
  return resolvePrices(model.info, config.models[model.ref]?.pricing);
}

/**
 * A name for the session, written by a model, as records ready to append.
 *
 * Returns no records when titling is switched off, when there is no model to
 * ask, or when the model gives nothing usable. The derived title stays, and
 * this only improves on it.
 *
 * `wraith chat` calls this and `wraith run` does not. `run` creates a fresh
 * session on every invocation by default, so titling there would add a model
 * call to every scripted run. The derived name still applies to those sessions.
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
      // Its own prefix, so the titling request does not evict the
      // conversation's prompt from the provider's cache.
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

  // Usage first, as its own record: only `usage` records move the running
  // totals.
  return [
    { type: "usage", usage: suggestion.usage },
    { type: "title", title: suggestion.title, source: "model" },
  ];
}

/** Which front end started a session, for `--continue` to filter by. */
export type SessionSource = "run" | "chat";

export interface OpenedSession {
  session: Session;
  /** True when a new session was created rather than an existing one resumed. */
  startedFresh: boolean;
}

/** What a new session's header says about itself — the two things `--continue` filters by. */
export function sessionMeta(source: SessionSource, place: SessionPlace): Record<string, unknown> {
  return { source, ...checkoutMeta(place) };
}

/**
 * New session by default; continuing is something you ask for.
 *
 * `--continue` with nothing to continue creates one and says so instead of
 * failing: the first run of a scheduled job has no predecessor, and an error
 * there would be hostile.
 */
export async function openSession(
  store: SessionStore,
  options: {
    source: SessionSource;
    place: SessionPlace;
    sessionId?: string;
    continueSession: boolean;
  },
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
    // history and write turns nobody typed.
    //
    // Only this checkout's too: worktrees share the directory, and another
    // one's conversation is about files that are not here.
    const previous = (await store.list()).find(
      (summary) => summary.source === options.source && inCheckout(summary, options.place),
    );
    if (previous !== undefined) {
      const found = await store.get(previous.id);
      if (found !== null) return { session: found, startedFresh: false };
    }
  }

  return {
    session: await store.create({ meta: sessionMeta(options.source, options.place) }),
    startedFresh: true,
  };
}
