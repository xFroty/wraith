import {
  AgentError,
  agentForModel,
  chainApproval,
  checkoutMeta,
  createClassifierApproval,
  createCompactor,
  createLayeredPolicy,
  createPermissionPolicy,
  createProviderRegistry,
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
import { dropEmptyScratchpad, sessionRoots, touchScratchpad } from "./roots";
import { openSessionStore } from "./store";
import { toolSources, webToolOptions } from "./tool-options";
import { providerEnv, type Scope } from "./trust";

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
  config: HostConfig;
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
  /** What the web tools are built with: whether search is on, and its key (§7.4). */
  web: WebToolOptions;
  /**
   * Reads the config files again and answers with what they say now (§8.2.3).
   *
   * The workspace read them once, and `buildAgent` takes its settings from that
   * copy — so a setting changed from a front end would still be the old one at
   * the next build without this. The registry is made again with it: it reads
   * keys and the provider list when it is created, so a key stored a moment ago
   * reaches nothing until there is a new one (§5.9.1). Read `workspace.registry`
   * where it is used; a copy kept in a variable is the old one.
   *
   * The store is left alone on purpose: it holds the session that has not
   * reached the disk yet (§5.7).
   */
  reload(): HostConfig;
  /**
   * The catalog again, for a provider the config did not name before: the cache
   * is cut to the providers known when it was fetched. Goes to the network once
   * when that cut is stale, time-boxed like every refresh.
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
    reload: () => {
      const again = loadHostConfig(scope);
      workspace.config = again.config;
      workspace.registry = registryFor(again, workspace.capabilities);
      workspace.web = webToolOptions(again);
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

/** Re-exported so a host wiring this up has one import, not two (§8.2.3). */
export type { SessionPermissions };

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
  /** Effort over the profile's, for this build only (§5.9.1). */
  reasoning?: ReasoningEffort;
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
   * Two policies, and the live one chosen per call.
   *
   * The layering — the file's settings, plus whatever this session has changed,
   * chosen at the moment a call needs deciding — belongs to the core, because
   * its merge rule is reversible in silence (§8.2.3). What is left here is the
   * one decision that is this application's: what `--yolo` means.
   *
   * `decide` stays synchronous and deterministic, which is what §5.13 asks of
   * it. And `yolo` is enforced *here*, by the policy — so the handler keeps its
   * one job of narrowing the space of questions and can never widen the space
   * of actions, whatever the mode says.
   */
  // Bound to the session, like the model: `/new` is a new log, new results and
  // a new scratch directory.
  const outside = sessionRoots(config, paths, options.session.id);
  const { roots, resultsDir, scratchpad } = outside;

  const configured = createLayeredPolicy(
    config.permissions,
    () => options.permissions?.(),
    { cwd, roots },
  );

  // `--yolo` drops the rules along with the mode, as it always has: it means
  // "skip the check", not "check against a friendlier table". A config file
  // saying the same thing is not a flag — its rules are written down, and a
  // `deny` written down means never — so that spelling keeps them.
  const bare = createPermissionPolicy({ mode: "yolo", rules: [] }, { cwd, roots });
  const unchecked = (): PermissionPolicy =>
    config.permissions.mode === "yolo" ? configured : bare;

  const policy: PermissionPolicy = {
    decide: (query) => (options.mode() === "yolo" ? unchecked() : configured).decide(query),
  };

  // Effort, most specific first: this build's, the profile's, then `defaultEffort`
  // (§5.9.1) — a profile names one model, the default names none.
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
        // So the first stage thinks as little as this model takes: a bare
        // `none` was refused by GPT-6.1 Sol, and every question fell to a person.
        modelInfo: classifierModel.info,
        // Empty means "use the default", and the default is composed here
        // rather than in the core, which may not read the disk (§4).
        environment:
          classifierConfig.environment.trim() === ""
            ? await trustBoundary(paths, cwd, outside)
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
    sources: await toolSources(config, paths, workspace.web),
    cwd,
    roots,
    ...(resultsDir === undefined ? {} : { resultsDir }),
    policy,
    ...(approval === undefined ? {} : { approval }),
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
          // Reads `compaction.model`, which until M5.5 was a knob that
          // validated, displayed in `config show`, and changed nothing.
          model: compactionModel.model,
          ...(compactionPricing === undefined ? {} : { pricing: compactionPricing }),
          contextLimit,
          policy: contextPolicy,
        });

  // The scratch directory is made when a tool first runs, not here: a chat
  // opened and left without a word must leave nothing behind (§5.18).
  const runner: ToolRunner = {
    modelTools: tools.modelTools,
    preflight: (call) => tools.preflight(call),
    execute: (call, context) => {
      touchScratchpad(scratchpad);
      return tools.execute(call, context);
    },
  };

  const pricing = pricesFor(config, resolved);
  const agent = agentForModel(resolved, {
    system: await loadSystemPrompt(paths, cwd, resolved.modelId, outside),
    tools: runner,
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
 * A build that carries on with what a resumed session was running (§5.9.1).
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

/** What a new session's header says about itself — the two things `--continue` filters by. */
export function sessionMeta(source: SessionSource, place: SessionPlace): Record<string, unknown> {
  return { source, ...checkoutMeta(place) };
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
    // history and write turns nobody typed (§8.2.2).
    //
    // And only this checkout's: worktrees share the directory, and another
    // one's conversation is about files that are not here (§5.7).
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
