/**
 * Public API of @wraith-ai/core.
 *
 * Everything a host (CLI, TUI, HTTP server, worker) is allowed to touch is
 * re-exported here. Importing from deeper paths is not supported.
 */

export { CORE_VERSION, DEV_VERSION, isDevBuild } from "./version";

export {
  APP_NAME,
  CONFIG_FILE_NAME,
  CREDENTIALS_FILE_NAME,
  ENV_PREFIX,
  LOCAL_CONFIG_FILE_NAME,
  PROJECT_DIR_NAME,
  PROMPT_FILE_NAME,
  WRAITH,
  type AppIdentity,
  defineApp,
  envVar,
} from "./app";

export {
  AgentError,
  isAgentError,
  serializeError,
  type AgentErrorCode,
  type AgentErrorOptions,
  type SerializedError,
} from "./errors";

export {
  noopLogger,
  withLevel,
  type LogFields,
  type Logger,
  type LogLevel,
} from "./logger";

export {
  checkoutMeta,
  inCheckout,
  projectSlug,
  resolveAppPaths,
  type AppPaths,
  type EntryKind,
  type PathEnvironment,
  type SessionPlace,
} from "./config/paths";

export {
  describeCheckout,
  environmentBlock,
  type EnvironmentOptions,
} from "./config/environment";

export {
  loadSubagents,
  parseSubagent,
  type LoadedSubagents,
  type SkippedSubagentFile,
} from "./config/subagents";

export {
  configSchema,
  credentialsSchema,
  defaultApiKeyEnv,
  maskSecret,
  modelPricingSchema,
  parseConfig,
  reasoningEffortSchema,
  withHostSettings,
  DEFAULT_CLASSIFIER_DECIDES,
  INHERIT_MODEL,
  SERVICE_KEY_ENV,
  type ServiceName,
  type CacheConfig,
  type Config,
  type ConfigInput,
  type Credentials,
  type ProviderCacheConfig,
  type ClassifierConfig,
  type ModelPricingConfig,
  type ModelProfile,
  type PermissionDecision,
  type PermissionMode,
  type PermissionRule,
  type ProviderConfig,
  type ReasoningEffort,
} from "./config/schema";

export {
  inspectProject,
  loadConfig,
  redactConfig,
  type ConfigOrigin,
  type IgnoredSetting,
  type InspectProjectOptions,
  type LoadConfigOptions,
  type LoadedConfig,
  type ProjectInspection,
  type ProjectTrust,
} from "./config/load";

export {
  loadInstructions,
  type InstructionFile,
  type Instructions,
  type InstructionSource,
  type LoadInstructionsOptions,
} from "./config/instructions";

export { readTrust, trustFilePath, writeTrust } from "./config/trust";

export {
  readConfigLayer,
  setConfigValue,
  targetFor,
  withValueAt,
  type ConfigLayer,
  type SetConfigOptions,
  type SetConfigValue,
} from "./config/write";

export {
  PROVIDER_SEPARATOR,
  createProviderRegistry,
  registryFromConfig,
  resolveAuxiliaryModel,
  type AuxiliaryModelOptions,
  type ConfiguredRegistry,
  type ProviderEntry,
  type ProviderKeyOrigin,
  type ProviderRegistry,
  type RegistryFromConfigOptions,
  type RegistryModel,
  type ResolveOptions,
} from "./providers/registry";

export {
  fromAiSdk,
  isModel,
  providerFrom,
  toModel,
  type Model,
  type ModelOverrides,
  type Provider,
  type ProviderOptions,
  type ProviderSetup,
} from "./providers/model";

export {
  DEFAULT_CACHE_OPTIONS,
  cacheOptionsFor,
  mergeProviderOptions,
  withRequestFields,
  type CacheDialect,
  type CacheOptions,
  type CacheSupport,
  type CacheTtl,
  type ProviderOptionsMap,
  type RequestFields,
} from "./providers/cache";

export { parseModelCatalog, type CatalogModel } from "./providers/catalog";

export { builtinProviderFactories } from "./providers/factories/index";

export {
  REFRESH_MARGIN_MS,
  REFRESH_TIMEOUT_MS,
  credentialSource,
  memoryCredentialStore,
  notSignedIn,
  type CredentialSourceOptions,
  type CredentialStore,
  type LoginAttempt,
  type OAuthCredential,
  type OAuthMethod,
  type OAuthMethodLoader,
} from "./providers/oauth";

export { builtinOAuthMethods } from "./providers/oauth/methods";
export { fileCredentialStore } from "./config/credential-file-store";

export {
  capabilitiesFromTable,
  permissiveCapabilities,
  type ModelCapabilities,
  type ModelInfo,
  type ModelListing,
} from "./providers/capabilities";

export {
  TURN_EFFORT_MODELS,
  TURN_OPTIONS_KEY,
  effortOf,
  explicitEffort,
  quickestEffort,
  type ExplicitEffort,
} from "./providers/turn-effort";

export {
  CAPABILITY_CACHE_VERSION,
  DEFAULT_TTL_MS,
  MODELS_DEV_ENDPOINT,
  createModelsDevCapabilities,
  parseCapabilityIndex,
  parseModelIndex,
  type CapabilityIndex,
  type CapabilityStorage,
  type ModelsDevCapabilities,
  type ModelsDevOptions,
  type RefreshOutcome,
} from "./providers/models-dev";

export {
  CODEX_MODELS,
  catalogTables,
  catalogView,
  listInView,
  lookupInView,
  type CatalogView,
} from "./providers/catalog-view";

export {
  findRejectedParameter,
  mapProviderError,
  type ProviderErrorContext,
} from "./providers/errors";

export {
  USAGE_KEYS,
  addUsage,
  normaliseUsage,
  type AgentEvent,
  type AgentEventType,
  type CostSource,
  FINISH_REASONS,
  type FinishReason,
  type Usage,
} from "./events/types";

export { createAgent, type Agent, type AgentOptions } from "./agent/agent";

export { run, type RunDeps, type RunInput, type RunResult } from "./agent/loop";

export { createInbox, type Inbox, type InboxQueue, type InboxRecord } from "./agent/inbox";

export {
  createConversation,
  type Conversation,
  type ConversationEvent,
  type ConversationOptions,
} from "./agent/conversation";

export {
  DEFAULT_ALLOW_EXCEPTIONS,
  DEFAULT_BLOCK_RULES,
  DEFAULT_ENVIRONMENT,
  classifierSystemPrompt,
  classifyCall,
  createClassifierApproval,
  projectTranscript,
  type ClassifierAbstention,
  type ClassifierDecision,
  type ClassifierOptions,
  type ClassifierOutcome,
  type ClassifierPromptOptions,
  type ClassifierVerdict,
  type ClassifyInput,
} from "./agent/classifier";

export {
  COMPACTION_TEMPLATE,
  IMAGE_TOKEN_ESTIMATE,
  applyCompaction,
  contextUsage,
  createCompactor,
  defaultCompactionPolicy,
  estimateTokens,
  findCut,
  renderTranscript,
  type CompactionInput,
  type CompactionRun,
  type CompactionPolicy,
  type CompactionResult,
  type Compactor,
  type CompactorOptions,
  type ContextUsage,
} from "./agent/compact";

export {
  TITLE_TEMPLATE,
  cleanTitle,
  createTitler,
  type TitleSuggestion,
  type Titler,
  type TitlerOptions,
} from "./agent/title";

export {
  CACHE_READ_MULTIPLIER,
  CACHE_WRITE_MULTIPLIER,
  billableInputTokens,
  costOf,
  estimateCost,
  priceCall,
  providerCostMicros,
  resolvePrices,
  routedProvider,
  type ModelPrices,
} from "./agent/cost";

export { TOOL_POLICY_GUIDANCE, composeSystemPrompt } from "./agent/prompts";

export { isOnDemandNotice, lastOnDemandNotice, onDemandNames, onDemandNotice } from "./agent/on-demand";
export {
  instructionFilesOf,
  instructionsMessage,
  isInstructionsMessage,
  lastInstructions,
} from "./agent/instructions";

export {
  attachmentOf,
  hostMessage,
  isHostMessage,
  isSummaryMessage,
  toolResultMessage,
  toolResultValue,
  userInputOf,
  userMessage,
  withUserPrompt,
  type ModelMessage,
  type UserMessage,
} from "./agent/messages";

export {
  IMAGE_MEDIA_TYPES,
  MAX_IMAGE_BASE64,
  MAX_IMAGE_SIDE,
  checkImageSize,
  describeImage,
  imageFromBytes,
  imageInfo,
  looksLikeImage,
  toUserInput,
  type Attachment,
  type ImageInfo,
  type Prompt,
  type UserInput,
} from "./agent/attachments";

export { imageLeftOut, imagesForModel, imagesNote, takesImages } from "./agent/request-images";

export {
  anyOf,
  hasToolCall,
  isStepCount,
  isTokenCount,
  type LoopState,
  type StopCondition,
} from "./agent/stop";

export {
  emptyToolRunner,
  type Preflight,
  type ToolCall,
  type ToolOutcome,
  type ToolRunContext,
  type ToolRunner,
} from "./agent/tools";

export { couldMatchInside, globToRegExp, matchGlob } from "./glob";

export {
  defineTool,
  // The list, not just the type: anything drawing danger levels needs to
  // enumerate them. A host that retypes the five names goes stale in silence.
  DANGER_LEVELS,
  type AgentTool,
  type AgentToolDefinition,
  type BackgroundSpec,
  type DangerLevel,
  type DelegateOptions,
  type Delegation,
  type ResourceClaim,
  type ToolContext,
  type ToolTask,
} from "./tools/define";

export { compactChange, type FileChange, type FileEdit } from "./tools/change";

export { BUILTIN_SOURCE_ID, exposedName, type ToolSource } from "./tools/source";

export {
  callLine,
  describeCall,
  describeTools,
  isRunningResult,
  type ToolDescriber,
  type ToolDescription,
} from "./tools/describe";

export {
  TASKS_SOURCE_ID,
  TASK_STOP_NAME,
  TASK_TAIL_BYTES,
  TASK_WAIT_NAME,
  createTaskRegistry,
  type OpenTask,
  type TaskInbox,
  type TaskRegistry,
  type TaskRegistryOptions,
  type TaskSnapshot,
  type TaskSpec,
  type TaskWaitOutcome,
} from "./tools/tasks";

export {
  REPORT_LIMIT_BYTES,
  SEND_MESSAGE_NAME,
  SUBAGENTS_SOURCE_ID,
  SUBAGENT_NAME,
  SUBAGENT_SESSION_SOURCE,
  builtinSubagents,
  createSubagents,
  type SubagentSnapshot,
  type SubagentType,
  type Subagents,
  type SubagentsOptions,
} from "./tools/subagents";

export {
  builtinToolSource,
  builtinTools,
  type BuiltinToolOptions,
} from "./tools/builtin";

export {
  WEB_SOURCE_ID,
  webToolSource,
  webTools,
  type WebToolOptions,
} from "./tools/web/source";

export { createWebFetchTool, type WebFetchOptions } from "./tools/web/fetch";

export {
  createWebSearchTool,
  type WebSearch,
  type WebSearchResult,
} from "./tools/web/search";

export { exaSearch, type ExaSearchOptions } from "./tools/web/exa";

export type { HostLookup } from "./tools/web/address";

export { createBashTool, type BashToolOptions } from "./tools/shell/bash";

export { createGrepTool, type GrepToolOptions } from "./tools/fs/grep";

export {
  RIPGREP_COMMAND,
  checkRipgrep,
  describeRipgrep,
  resolveRipgrep,
  unpackedRipgrepPath,
  withSpawnRetry,
  type BundledRipgrep,
  type RipgrepDeps,
  type RipgrepLocation,
  type RipgrepOptions,
  type RipgrepStatus,
} from "./tools/fs/ripgrep";

export {
  bashPathFromExecPath,
  checkBash,
  describeBash,
  findBash,
  type BashStatus,
  type CheckBashDeps,
  type FindBashDeps,
} from "./tools/shell/find-bash";

export {
  ON_DEMAND_SOURCE_ID,
  createToolRegistry,
  type ToolRegistry,
  type ToolRegistryEntry,
  type ToolRegistryOptions,
} from "./tools/registry";

export {
  DEFAULT_MCP_CALL_TIMEOUT_MS,
  MCP_SERVER_NAME,
  checkMcpServer,
  expandVariables,
  mcpServerSchema,
  type McpOAuthSettings,
  type McpServerCheck,
  type McpServerConfig,
  type ResolvedMcpServer,
} from "./tools/mcp/config";

export {
  MCP_SOURCE_ID,
  createMcpServers,
  type McpServerState,
  type McpServerStatus,
  type McpServers,
  type McpServersOptions,
  type McpSignInOptions,
} from "./tools/mcp/servers";

export {
  fileMcpAuthStore,
  memoryMcpAuthStore,
  type McpAuthEntry,
  type McpAuthStore,
} from "./tools/mcp/auth-store";

export type { SignIn } from "./sign-in/attempt";

export {
  CALL_TOOL_NAME,
  SEARCH_TOOLS_NAME,
  parametersOf,
  searchCatalog,
  type FoundTool,
  type SearchResult,
} from "./tools/on-demand";

export { toModelTool, toModelTools, type ModelToolDefinition } from "./tools/to-model";

export {
  runProcess,
  stopRunningProcesses,
  type ProcessResult,
  type RunProcessOptions,
} from "./tools/bin";
export { describeJobRunner, jobRunner, type JobRunnerStatus } from "./tools/job";

export { formatDuration } from "./units";

export {
  SPILL_LIMIT_BYTES,
  formatBytes,
  openSpill,
  type Spill,
  type SpillOptions,
  type SpilledFile,
} from "./tools/spill";

export {
  displayPath,
  extraRootOf,
  isInsideWorkspace,
  pathOrRoot,
  resolveInWorkspace,
  toPosix,
  workspaceRelative,
  type ExtraRoot,
  type PathScope,
} from "./paths";

export { createPermissionPolicy, type PolicyOptions } from "./permissions/policy";
export { createLayeredPolicy, type SessionPermissions } from "./permissions/layered";

export {
  describeRule,
  hostOf,
  matchPattern,
  ruleMatches,
  type RuleTarget,
} from "./permissions/match";

export { analyzeCommand, type CommandAnalysis } from "./permissions/command";

export { chainApproval } from "./permissions/chain";
export {
  approvalModes,
  type ApprovalMode,
  type ApprovalModeOptions,
  type ApprovalModes,
} from "./permissions/modes";

export { resolveApproval } from "./permissions/types";

export type {
  ApprovalContext,
  ApprovalDecidedBy,
  ApprovalDecision,
  ApprovalHandler,
  ApprovalOutcome,
  ApprovalRequest,
  ApprovalResolution,
  PermissionPolicy,
  PermissionPolicyConfig,
  PermissionPolicyInput,
  PermissionQuery,
  PermissionVerdict,
  WorkspaceWrites,
} from "./permissions/types";

export {
  createSession,
  resumeModel,
  sessionModel,
  sourceOf,
  summarize,
  type CreateSessionInit,
  type ResumedModel,
  type Session,
  type SessionModel,
  type SessionSummary,
} from "./session/session";

export {
  createSessionStore,
  type SessionStore,
  type SessionStoreOptions,
} from "./session/store";

export type { SessionBackend, SessionEnds } from "./session/backend";

export {
  SESSION_FORMAT_VERSION,
  TASK_STATES,
  TASK_STOPPERS,
  TITLE_SOURCES,
  advanceStats,
  applyRecords,
  decodeLog,
  encodeRecord,
  messageOf,
  migrate,
  migrations,
  project,
  statsFromCheckpoint,
  statsOf,
  summaryFrom,
  summaryMessage,
  unfinishedTasks,
  usageOwed,
  type LogStats,
  type Migration,
  type SessionRecord,
  type SessionRecordInput,
  type SessionRecordType,
  type TaskState,
  type TaskStopper,
  type TitleSource,
} from "./session/format";

export {
  createMemorySessionBackend,
  createMemorySessionStore,
  type MemorySessionStoreOptions,
} from "./session/memory-store";

export {
  createFileSessionBackend,
  createFileSessionStore,
  sessionSideDir,
  subagentSessionStore,
  type FileSessionBackendOptions,
  type FileSessionStoreOptions,
} from "./session/file-store";

export {
  settingsFromProfile,
  type AgentLanguageModel,
  type ModelCallSettings,
  type ProviderFactory,
  type ProviderFactoryContext,
  type ProviderFactoryLoader,
  type ProviderInstance,
} from "./providers/types";
