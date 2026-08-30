import {
  AgentError,
  agentForModel,
  builtinToolSource,
  chainApproval,
  createClassifierApproval,
  createCompactor,
  createPermissionPolicy,
  createProviderRegistry,
  createToolRegistry,
  loadConfig,
  resolveAuxiliaryModel,
  resolvePrices,
  run,
  type ApprovalHandler,
  type Config,
  type ModelPrices,
  type ResolvedModel,
  type Session,
  type SessionStore,
} from "@wraith-ai/core";
import { loadCapabilities, refreshInBackground } from "../capabilities";
import { terminalApproval } from "../approval";
import { type CliIO, writeLine } from "../io";
import { surprisingKeySources } from "../key-notice";
import { loadSystemPrompt, trustBoundary } from "../prompt";
import { createRenderer } from "../render";
import { openSessionStore } from "../store";
import { builtinToolOptions } from "../tool-options";

/**
 * `wraith run` — one prompt, streamed, then the process ends.
 *
 * This is the command the whole milestone exists for, and the one every other
 * front end is a variation of: the loop yields events, something renders them,
 * the host writes the records to a store. The TUI in M7 replaces the renderer
 * and nothing else.
 */

export interface RunOptions {
  cwd: string;
  prompt?: string;
  json: boolean;
  yolo: boolean;
  /** Put the classifier in front of the human for this run (§5.13). */
  auto: boolean;
  reasoning: boolean;
  verbose: boolean;
  model?: string;
  maxSteps?: number;
  /** Continue the newest `run` session of this project. */
  continueSession: boolean;
  /** Continue this session; it has to exist. */
  sessionId?: string;
}

/** What a session started by this command is marked as, for `--continue` (§8.2.2). */
export const RUN_SOURCE = "run";

export async function runCommand(io: CliIO, options: RunOptions): Promise<number> {
  const prompt = (options.prompt ?? (await io.readStdin())).trim();
  if (prompt === "") {
    writeLine(io.err, 'Nothing to do: pass a prompt as an argument or pipe one in.');
    return 2;
  }

  const loaded = loadConfig({ cwd: options.cwd });
  const { config, paths } = loaded;
  const { capabilities, catalog } = await loadCapabilities(config, paths.cacheDir);

  for (const line of surprisingKeySources(loaded)) writeLine(io.err, line);

  const permissions = options.yolo ? { mode: "yolo" as const, rules: [] } : config.permissions;
  const policy = createPermissionPolicy(permissions, { cwd: options.cwd });

  // Nobody at a terminal means nobody to ask. The core turns an "ask" verdict
  // with no handler into a refusal that says so, which is a better answer than
  // a prompt written into a pipe where no one will ever see it (§8.2.3).
  const terminal = io.interactive ? terminalApproval(io) : undefined;

  // A missing session leaves as `session/not-found`; main maps the code to an
  // exit status, so this command never decides one for itself.
  const store = openSessionStore(config, paths);
  const opened = await openSession(store, options);
  const session = opened.session;

  // The session has to exist before the model is resolved: `cacheKey` is the
  // provider's routing hint, and without it every invocation of a continued
  // conversation lands somewhere that has never seen its prefix (§5.12).
  const registry = createProviderRegistry(config, (variable) => process.env[variable], {
    capabilities,
  });
  const resolved = await registry.resolve(options.model, { cacheKey: session.id });

  // `--yolo` asks nothing, so there is nothing for a classifier to shorten; the
  // flag turns it on for this run even when config leaves it off, because that
  // is a decision somebody just made on the command line.
  const classifierConfig = config.permissions.classifier;
  const classifierModel =
    !options.yolo && (options.auto || classifierConfig.enabled)
      ? await resolveAuxiliaryModel(registry, {
          ref: classifierConfig.model,
          inheritFrom: resolved.ref,
          // Its own prefix, so the judge's prompt and the run's do not
          // evict one another from the provider's cache (§5.12).
          cacheKey: `classifier:${session.id}`,
        })
      : undefined;

  const classifierPricing =
    classifierModel === undefined ? undefined : pricesFor(config, classifierModel);

  const classifier =
    classifierModel === undefined
      ? undefined
      : createClassifierApproval({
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
              ? await trustBoundary(paths, options.cwd)
              : classifierConfig.environment,
          blockRules: classifierConfig.blockRules,
          allowExceptions: classifierConfig.allowExceptions,
        });

  // Cheapest first, human last. An answer ends the chain; only silence — a
  // classifier that could not decide — travels to the next link (§5.13).
  const approval: ApprovalHandler | undefined = chainApproval(classifier, terminal?.handler);

  const tools = await createToolRegistry({
    sources: [builtinToolSource(await builtinToolOptions(config, paths))],
    cwd: options.cwd,
    policy,
    ...(approval === undefined ? {} : { approval }),
    ...(config.tools.allow === undefined ? {} : { allow: config.tools.allow }),
    deny: config.tools.deny,
    timeoutMs: config.limits.toolTimeoutMs,
  });

  const contextLimit = capabilities.lookup(resolved.providerName, resolved.modelId)?.contextLimit;
  const compactionModel =
    config.compaction.enabled && contextLimit !== undefined
      ? await resolveAuxiliaryModel(registry, {
          ref: config.compaction.model,
          inheritFrom: resolved.ref,
          cacheKey: session.id,
        })
      : undefined;

  const compactionPricing =
    compactionModel === undefined ? undefined : pricesFor(config, compactionModel);

  const compactor =
    compactionModel === undefined || contextLimit === undefined
      ? undefined
      : createCompactor({
          // Reads `compaction.model`, which until now was a knob that validated,
          // displayed in `config show`, and changed nothing.
          model: compactionModel.model,
          ...(compactionPricing === undefined ? {} : { pricing: compactionPricing }),
          contextLimit,
          policy: {
            keepLastTurns: config.compaction.keepLastTurns,
            bufferTokens: config.compaction.bufferTokens,
          },
        });

  const pricing = pricesFor(config, resolved);
  const agent = agentForModel(resolved, {
    system: await loadSystemPrompt(paths, options.cwd, resolved.modelId),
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

  // The session id has to be discoverable from the first invocation or a script
  // cannot come back to it. In `--json` it rides on run-start; in text mode it
  // goes to stderr, so redirecting stdout still yields a clean document.
  if (!options.json) {
    const note = opened.startedFresh && options.continueSession ? " (nothing to continue)" : "";
    writeLine(io.err, `session ${session.id}${note}`);
  }

  const renderer = createRenderer(io, {
    json: options.json,
    reasoning: options.reasoning,
    verbose: options.verbose,
    // The prompt shows the question and the answer as they happen; rendering
    // the events too would say both a second time.
    approvalsPromptedElsewhere: terminal !== undefined,
    progress: io.colour && !options.json,
  });

  const controller = new AbortController();
  const stopInterrupting = interruptOnce(controller, io);

  // Started once the run is committed, so a stale catalog costs nobody a wait.
  refreshInBackground(catalog);

  try {
    const stream = run(agent, { session, prompt }, { signal: controller.signal });

    let step = await stream.next();
    while (step.done !== true) {
      renderer.handle(step.value);
      step = await stream.next();
    }
    renderer.finish();

    // Written after the run rather than during it: the loop produces records
    // and stores nothing itself, so this is the only place the log grows (§5.7).
    await store.append(session.id, step.value.records);

    return step.value.reason === "aborted" ? 130 : 0;
  } finally {
    stopInterrupting();
    terminal?.close();
    await tools.close();
  }
}

/**
 * What a model costs: the profile's own price, else the catalog's.
 *
 * Each model resolved in this command gets its own — the run's, the
 * compactor's, the classifier's — because they can be three different models
 * and pricing all three at the conversation's rate is a mistake no assertion
 * about "cost greater than zero" can see (§5.16, decision 3).
 */
function pricesFor(config: Config, model: ResolvedModel): ModelPrices | undefined {
  return resolvePrices(model.info, config.models[model.ref]?.pricing);
}

/**
 * New session by default; continuing is something you ask for.
 *
 * `--continue` with nothing to continue creates one and says so instead of
 * failing: the first run of a scheduled job has no predecessor, and an error
 * there would be hostile. Silence would be worse than either (§8.2.2).
 */
interface OpenedSession {
  session: Session;
  /** True when a new session was created rather than an existing one resumed. */
  startedFresh: boolean;
}

async function openSession(store: SessionStore, options: RunOptions): Promise<OpenedSession> {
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
    // Newest first, and only this command's own sessions: a scheduled run that
    // latched onto somebody's interactive conversation would inherit its
    // history and write turns nobody typed (§8.2.2).
    const previous = (await store.list()).find((summary) => summary.source === RUN_SOURCE);
    if (previous !== undefined) {
      const found = await store.get(previous.id);
      if (found !== null) return { session: found, startedFresh: false };
    }
  }

  return { session: await store.create({ meta: { source: RUN_SOURCE } }), startedFresh: true };
}

/**
 * First interrupt cancels the run, so the loop can finish its records and the
 * log closes properly. A second one means the first did not take, and then
 * leaving is more useful than being tidy.
 */
function interruptOnce(controller: AbortController, io: CliIO): () => void {
  const onSignal = (): void => {
    if (controller.signal.aborted) {
      process.exit(130);
    }
    writeLine(io.err, "\ninterrupted — finishing the current step, press Ctrl+C again to force");
    controller.abort();
  };

  process.on("SIGINT", onSignal);
  return () => void process.off("SIGINT", onSignal);
}
