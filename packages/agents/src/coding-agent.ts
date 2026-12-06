import { mkdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  AgentError,
  APP_NAME,
  INHERIT_MODEL,
  SERVICE_KEY_ENV,
  TOOL_POLICY_GUIDANCE,
  approvalModes,
  builtinSubagents,
  builtinToolSource,
  catalogTables,
  chainApproval,
  composeSystemPrompt,
  createAgent,
  createClassifierApproval,
  createCompactor,
  createConversation,
  createFileSessionStore,
  createInbox,
  createMcpServers,
  createModelsDevCapabilities,
  createPermissionPolicy,
  createSession,
  createSubagents,
  createTaskRegistry,
  createToolRegistry,
  defaultCompactionPolicy,
  environmentBlock,
  fileCredentialStore,
  fileMcpAuthStore,
  inspectProject,
  loadConfig,
  loadInstructions,
  loadSubagents,
  parseConfig,
  permissiveCapabilities,
  readTrust,
  registryFromConfig,
  sessionSideDir,
  subagentSessionStore,
  toPosix,
  webToolSource,
  type AppPaths,
  type ApprovalHandler,
  type ApprovalMode,
  type Config,
  type ConfigInput,
  type ConfiguredRegistry,
  type Conversation,
  type ExtraRoot,
  type Instructions,
  type LoadedConfig,
  type McpServers,
  type Model,
  type ModelCapabilities,
  type ProjectInspection,
  type ProjectTrust,
  type Session,
  type SessionStore,
  type SubagentType,
  type Subagents,
  type ToolRegistry,
  type AgentTool,
  type ToolSource,
} from "@wraith-ai/core";
import { capabilitySnapshot } from "@wraith-ai/core/snapshot";

/**
 * An agent that works on code in one directory, from the blocks `wraith`
 * itself is built from: the file and shell tools, the web tools, background
 * tasks, agents it can start, MCP servers and compaction.
 */

/** Higher than `createAgent`'s: a coding task takes more steps than an answer. */
export const CODING_AGENT_MAX_STEPS = 200;

/**
 * Whether the project's own `.wraith/` files, `.env` settings and AGENTS.md
 * files may configure the agent. The user's own config and AGENTS.md are read
 * in every case but `undefined`.
 *
 * - `"trusted"`, `"untrusted"`: decided by the host.
 * - `"remembered"`: what `wraith trust` stored for this repository; nothing stored is untrusted.
 * - a function: asked with what the project brings, only when it brings something.
 */
export type ProjectConfig =
  | ProjectTrust
  | "remembered"
  | ((project: ProjectInspection) => boolean | Promise<boolean>);

export interface CodingAgentOptions {
  /** The workspace. The file tools act inside it, and the shell starts there. */
  cwd: string;
  /**
   * A model, or a name to look up: a profile or `"provider:model"`. Absent:
   * the config's `defaultModel`. With none anywhere, creation fails with
   * `model/not-configured`. A resumed session runs on this one too, not on the
   * model it was started with.
   */
  model?: Model | string | undefined;
  /**
   * `"ask"`: what the policy does not allow goes to `approve`. `"auto"`: a model
   * answers first, and passes what it is unsure of to `approve`. `"yolo"`: no
   * questions; `deny` rules still hold. Absent: what the config says, else ask.
   */
  mode?: ApprovalMode | undefined;
  /**
   * Answers what the policy and the classifier left open. Absent: nobody is
   * asked, and the call goes back to the model refused, saying so.
   */
  approve?: ApprovalHandler | undefined;
  /**
   * Absent: no file and no `WRAITH_*` variable is read; the config is the
   * defaults with `overrides` on top. Given: the user's files and variables
   * are read, and the project's as this says.
   */
  config?: ProjectConfig | undefined;
  /** Anything a config file can set, over every other layer. */
  overrides?: ConfigInput | undefined;
  /** Tools, or sources of them, beside the built-in ones. `tools.deny` takes a built-in one away. */
  tools?: readonly (AgentTool | ToolSource)[] | undefined;
  /**
   * A directory to keep sessions in, or a store. Absent: nothing is written;
   * the conversation holds its session, which is gone at `close()`.
   */
  sessions?: string | SessionStore | undefined;
  /**
   * A session to carry on, by id, from `sessions`. Without `sessions` it fails
   * with `config/invalid`; one the store does not have, with `session/not-found`.
   */
  session?: string | undefined;
  /** The agent's role. The environment and the permission guidance are always added. */
  system?: string | undefined;
  /** Where provider keys and MCP servers' variables come from. Absent: `process.env`. */
  env?: Readonly<Record<string, string | undefined>> | undefined;
}

/** A setting that was written and not used, and why. */
export interface SkippedSetting {
  setting: string;
  source: string;
  reason: string;
}

export interface CodingAgent {
  /** Send prompts here, and subscribe to what happens. */
  readonly conversation: Conversation;
  /** The model the next turn runs on. */
  readonly model: Model;
  /**
   * Runs the next turn on another model: a profile, "provider:model", a bare id
   * when the config has one provider, or a `Model` made in code. A turn in
   * flight finishes on the old one. New sub-agents follow, and so do the
   * compactor and the classifier when the config gives them no model of their own.
   */
  setModel(model: string | Model): Promise<Model>;
  /** The mode it runs in, after the config had its say. */
  readonly mode: ApprovalMode;
  readonly tools: ToolRegistry;
  readonly subagents: Subagents;
  /** Present when the config names MCP servers. */
  readonly mcp?: McpServers;
  /** The config's providers: what a name in `model` was looked up in. */
  readonly providers: ConfiguredRegistry;
  /**
   * The AGENTS.md files the model is given: the user's, and a trusted
   * project's from its root down to `cwd`. Absent when there were none, or
   * when `config` was not given and no file was read at all.
   */
  readonly instructions?: Instructions;
  /** What the config said and this agent does not do. */
  readonly skipped: readonly SkippedSetting[];
  /** Stops the turn, the tasks, the agents and the servers, and removes the session's temp files. */
  close(): Promise<void>;
}

const DEFAULT_ROLE =
  "You are a coding agent working in the user's workspace. Read the code before you change it, " +
  "make the change the task asks for, check it where you can, and say plainly what you did and what is left.";

/** Settings of `wraith` the preset has nothing for, with the reason it gives. */
const NOT_USED: Record<string, (config: Config) => unknown> = {
  "session.store": (config) => config.session.store,
  "session.dir": (config) => config.session.dir,
  "session.autoTitle": (config) => config.session.autoTitle,
  "session.titleModel": (config) => config.session.titleModel,
  logLevel: (config) => config.logLevel,
};

const NOT_USED_REASON: Record<string, string> = {
  "session.store": "sessions come from the sessions option",
  "session.dir": "sessions come from the sessions option",
};

export async function createCodingAgent(options: CodingAgentOptions): Promise<CodingAgent> {
  const { cwd } = options;
  const env = options.env ?? process.env;
  const read = await readConfig(options, env);
  const { config, paths } = read;
  const skipped = [...read.skipped, ...notUsed(config)];
  const instructions = read.loaded === undefined ? undefined : await loadInstructions(read.loaded, { cwd });
  for (const file of instructions?.files ?? []) {
    if (!file.truncated) continue;
    skipped.push({
      setting: "instructions.maxBytes",
      source: file.path,
      reason: `the file was cut: the instruction files together may hold ${String(config.instructions.maxBytes)} bytes`,
    });
  }

  const capabilities = capabilitiesFor(config);
  const providers = registryFromConfig(config, {
    env: (variable) => env[variable],
    capabilities,
    credentials: fileCredentialStore(paths.userOAuthDir),
  });

  // Resolved before anything is started: a missing model leaves nothing to close.
  const model =
    typeof options.model === "object" ? options.model : await providers.resolve(options.model);
  // One place says which model the conversation is on: its agent's, however it was switched.
  // A copy kept here went stale when a host called `conversation.use` itself.
  let chat: Conversation | undefined;
  const currentModel = (): Model => chat?.agent?.model ?? model;

  const store = sessionStore(options.sessions);
  const session = await openSession(store, options.session);

  const mode = options.mode ?? approvalModes(config, { yolo: false, auto: false, switchable: false }).initial;
  const classifier = config.permissions.classifier;
  const approval =
    mode === "auto"
      ? chainApproval(
          createClassifierApproval({
            // Inherited, it asks whichever model the conversation is on now.
            model: classifier.model === INHERIT_MODEL ? currentModel : await providers.resolve(classifier.model),
            cacheKey: `classifier:${session.id}`,
            decides: classifier.decides,
            onUnsure: classifier.onUnsure,
            escalateAfter: classifier.escalateAfter,
            ...(classifier.environment.trim() === "" ? {} : { environment: classifier.environment }),
            blockRules: classifier.blockRules,
            allowExceptions: classifier.allowExceptions,
          }),
          options.approve,
        )
      : options.approve;

  // Inherited, the summariser is left out and the compactor uses the run's model, whichever it is now.
  const compactionModel =
    config.compaction.enabled && config.compaction.model !== INHERIT_MODEL
      ? await providers.resolve(config.compaction.model)
      : undefined;
  if (config.compaction.enabled && model.contextLimit === undefined) {
    const name = model.ref ?? `${model.providerName}:${model.modelId}`;
    skipped.push({
      setting: "compaction",
      source: name,
      reason:
        `the context window of ${name} is unknown, so the conversation is not compacted while it runs on it; ` +
        "give it as .model(id, { contextLimit }), or as contextLimit in the model's profile in the config",
    });
  }

  // Per session, not per agent: a resumed session sends the system prompt it
  // was started with, and that names these directories.
  const temp = sessionSideDir(join(tmpdir(), APP_NAME, "agents"), session.id);
  await mkdir(temp, { recursive: true });
  const scratchpad = join(temp, "scratchpad");
  const tasksDir = join(temp, "tasks");
  const resultsDir =
    typeof options.sessions === "string"
      ? join(sessionSideDir(options.sessions, session.id), "tool-results")
      : undefined;
  const roots: ExtraRoot[] = [
    { path: scratchpad, access: "write" },
    { path: tasksDir, access: "read" },
    ...(resultsDir === undefined ? [] : [{ path: resultsDir, access: "read" as const }]),
  ];
  const sessionLines = [
    `Scratch directory: ${toPosix(scratchpad)}`,
    "Put temporary files there — clones, downloads, throwaway scripts — not in the project.",
    `Background task logs: ${toPosix(tasksDir)}`,
    "Read them with read_file or grep, without asking. A log stays after its task ends.",
  ];
  const environment = (of: Model): Promise<string> =>
    environmentBlock({ cwd, paths, model: of.modelId, session: sessionLines });

  const opened: { close(): unknown }[] = [];
  try {
    const inbox = createInbox();
    const tasks = createTaskRegistry({ dir: tasksDir, inbox });
    opened.push(tasks);

    const kinds = await subagentKinds(read);
    skipped.push(...kinds.skipped);
    const maxSteps = config.limits.maxSteps ?? CODING_AGENT_MAX_STEPS;
    const subagents = createSubagents({
      agents: kinds.agents,
      // Asked at each start, so agents started after a model switch run on the new model.
      model: currentModel,
      models: providers,
      ...(typeof options.sessions === "string"
        ? { store: subagentSessionStore({ dir: options.sessions, parentId: session.id }) }
        : {}),
      // Given, not left out: absent, they would get `createAgent`'s limit.
      maxSteps,
      compaction: config.compaction.enabled ? { model: config.compaction.model } : false,
      environment,
      instructions: () => instructions?.text,
    });
    opened.push(subagents);

    const mcp =
      Object.keys(config.mcpServers).length === 0
        ? undefined
        : createMcpServers(config.mcpServers, {
            cwd,
            env,
            jobDir: paths.cacheDir,
            auth: fileMcpAuthStore(join(paths.userOAuthDir, "mcp")),
          });
    if (mcp !== undefined) opened.push(mcp);

    const searchKey = env[SERVICE_KEY_ENV.exa] ?? read.serviceKeys.exa;
    const tools = await createToolRegistry({
      tools: [
        builtinToolSource({
          ...(config.tools.bashPath === undefined ? {} : { bashPath: config.tools.bashPath }),
          cacheDir: paths.cacheDir,
          ripgrep: {
            ...(config.tools.ripgrepPath === undefined ? {} : { configured: config.tools.ripgrepPath }),
            cacheDir: paths.cacheDir,
          },
        }),
        webToolSource(
          !config.web.search.enabled
            ? { search: false }
            : searchKey === undefined || searchKey === ""
              ? {}
              : { exaApiKey: searchKey },
        ),
        subagents.toolSource(),
        ...(mcp === undefined ? [] : [mcp.toolSource()]),
        ...(options.tools ?? []),
      ],
      cwd,
      roots,
      ...(resultsDir === undefined ? {} : { resultsDir }),
      policy: createPermissionPolicy(
        {
          ...config.permissions,
          // A `deny` written down stays one in every mode; so does a deny rule.
          mode: mode === "yolo" ? "yolo" : config.permissions.mode === "deny" ? "deny" : "ask",
        },
        { cwd, roots },
      ),
      ...(approval === undefined ? {} : { approval }),
      tasks,
      ...(config.tools.allow === undefined ? {} : { allow: config.tools.allow }),
      deny: config.tools.deny,
    });
    opened.push(tools);

    // Built whatever the window: an unknown one is the loop's to report each run, and a
    // model chosen later with a known one compacts.
    const compactor = !config.compaction.enabled
      ? undefined
      : createCompactor({
          ...(compactionModel === undefined ? {} : { model: compactionModel }),
          policy: {
            ...defaultCompactionPolicy,
            keepLastTurns: config.compaction.keepLastTurns,
            bufferTokens: config.compaction.bufferTokens,
            summaryMaxTokens: config.compaction.summaryMaxTokens,
          },
        });

    const systemFor = async (of: Model): Promise<string> =>
      composeSystemPrompt(options.system ?? DEFAULT_ROLE, await environment(of), TOOL_POLICY_GUIDANCE);
    const agent = createAgent({
      model,
      system: await systemFor(model),
      instructions: instructions?.text,
      tools,
      maxSteps,
      ...(compactor === undefined ? {} : { compactor }),
    });

    const conversation = createConversation({ agent, session, inbox, ...(store === undefined ? {} : { store }) });
    chat = conversation;

    return {
      conversation,
      get model() {
        return currentModel();
      },
      async setModel(next) {
        // Resolved first: a name the registry does not know throws, and nothing changes.
        const resolved = typeof next === "object" ? next : await providers.resolve(next);
        const current = conversation.agent ?? agent;
        // The system prompt names the model, so it is written again for the new one.
        conversation.use(createAgent({ ...current, model: resolved, system: await systemFor(resolved) }));
        return resolved;
      },
      mode,
      tools,
      subagents,
      ...(mcp === undefined ? {} : { mcp }),
      providers,
      ...(instructions === undefined ? {} : { instructions }),
      skipped,
      close: async () => {
        await conversation.close();
        // Agents first: what their logs gain is a note that they were stopped.
        await subagents.close();
        tasks.close();
        await tools.close();
        await mcp?.close();
        await rm(temp, { recursive: true, force: true });
      },
    };
  } catch (error) {
    for (const resource of opened.reverse()) await Promise.resolve(resource.close()).catch(() => undefined);
    await rm(temp, { recursive: true, force: true });
    throw error;
  }
}

interface ReadConfig {
  config: Config;
  paths: AppPaths;
  /** Absent when no file was read: then no directory of agent files is either. */
  loaded?: LoadedConfig;
  serviceKeys: LoadedConfig["serviceKeys"];
  skipped: SkippedSetting[];
}

async function readConfig(
  options: CodingAgentOptions,
  env: Readonly<Record<string, string | undefined>>,
): Promise<ReadConfig> {
  const { cwd } = options;
  const overrides = options.overrides ?? {};

  if (options.config === undefined) {
    // Paths still: the environment block names the project, and sign-ins live there.
    const { paths } = inspectProject({ cwd, env: { ...env } });
    return { config: parseConfig(overrides), paths, serviceKeys: {}, skipped: [] };
  }

  const project = await projectTrust(options.config, cwd, env, overrides);
  const loaded = loadConfig({ project, cwd, env: { ...env }, overrides });
  return {
    config: loaded.config,
    paths: loaded.paths,
    loaded,
    serviceKeys: loaded.serviceKeys,
    skipped: loaded.ignored.map((item) => ({ ...item })),
  };
}

async function projectTrust(
  decision: ProjectConfig,
  cwd: string,
  env: Readonly<Record<string, string | undefined>>,
  overrides: ConfigInput,
): Promise<ProjectTrust> {
  if (decision === "trusted" || decision === "untrusted") return decision;

  // With the overrides: one that names more instruction files makes more to ask about.
  const inspection = inspectProject({ cwd, env: { ...env }, overrides });
  // Nothing of the project's own to load, so nothing to decide.
  if (inspection.files.length === 0 && inspection.variables.length === 0) return "trusted";

  if (decision === "remembered") {
    // The repository, not the checkout: a worktree of a trusted repository is not a stranger.
    return readTrust(inspection.paths.userDir, inspection.paths.repoRoot) ?? "untrusted";
  }
  return (await decision(inspection)) ? "trusted" : "untrusted";
}

/** Written and not used: told, not dropped. A default nobody wrote is not news. */
function notUsed(config: Config): SkippedSetting[] {
  const defaults = parseConfig({});
  return Object.entries(NOT_USED)
    .filter(([, value]) => value(config) !== value(defaults))
    .map(([setting]) => ({
      setting,
      source: "config",
      reason: NOT_USED_REASON[setting] ?? "createCodingAgent does not use it",
    }));
}

/**
 * The catalog the build carries, in memory: windows and prices without a
 * request at start. `wraith models --refresh` is what updates the cache on disk.
 */
function capabilitiesFor(config: Config): ModelCapabilities {
  if (config.capabilities.source === "off") return permissiveCapabilities;
  const snapshot = capabilitySnapshot();
  return createModelsDevCapabilities({
    tables: catalogTables(config.providers),
    ...(snapshot === undefined ? {} : { snapshot }),
  });
}

/**
 * No store without `sessions`: the conversation already holds its session, and
 * a store in memory would keep every record a second time for nobody to read.
 */
function sessionStore(sessions: CodingAgentOptions["sessions"]): SessionStore | undefined {
  if (sessions === undefined) return undefined;
  return typeof sessions === "string" ? createFileSessionStore({ dir: sessions }) : sessions;
}

async function openSession(store: SessionStore | undefined, id: string | undefined): Promise<Session> {
  if (store === undefined) {
    if (id !== undefined) {
      throw new AgentError("config/invalid", `Session "${id}" cannot be resumed without the sessions option.`, {
        details: { id },
      });
    }
    // Unique: the temp directory is named after the session.
    return createSession(`session-${crypto.randomUUID()}`);
  }
  if (id === undefined) return store.create();
  const found = await store.get(id);
  if (found === null) {
    throw new AgentError("session/not-found", `No session with id "${id}" in this store.`, {
      details: { id },
    });
  }
  return found;
}

/**
 * The two built in, then the user's files, then a trusted project's. With no
 * config read, the built-in ones only.
 */
async function subagentKinds(
  read: ReadConfig,
): Promise<{ agents: Record<string, SubagentType>; skipped: SkippedSetting[] }> {
  if (read.loaded === undefined) return { agents: { ...builtinSubagents }, skipped: [] };
  const { paths } = read.loaded;
  // Untrusted, `loadConfig` leaves the project's directory out of the paths.
  const dirs = [paths.userAgentsDir, ...(paths.projectAgentsDir === undefined ? [] : [paths.projectAgentsDir])];
  const { agents, skipped } = await loadSubagents(dirs);
  return {
    agents: { ...builtinSubagents, ...agents },
    skipped: skipped.map((file) => ({ setting: "agent", source: file.path, reason: file.reason })),
  };
}
