/**
 * Public API of @wraith-ai/core.
 *
 * Everything a host (CLI, TUI, HTTP server, worker) is allowed to touch is
 * re-exported here. Importing from deeper paths is not supported.
 */

export const CORE_VERSION = "0.0.0";

export {
  APP_NAME,
  CONFIG_FILE_NAME,
  ENV_PREFIX,
  LOCAL_CONFIG_FILE_NAME,
  PROJECT_DIR_NAME,
  PROMPT_FILE_NAME,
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

export { resolveAppPaths, type AppPaths, type PathEnvironment } from "./config/paths";

export {
  configSchema,
  defaultApiKeyEnv,
  maskSecret,
  type Config,
  type ConfigInput,
  type ModelProfile,
  type PermissionDecision,
  type PermissionMode,
  type PermissionRule,
  type ProviderConfig,
  type ReasoningEffort,
} from "./config/schema";

export {
  loadConfig,
  redactConfig,
  type ConfigOrigin,
  type LoadConfigOptions,
  type LoadedConfig,
} from "./config/load";

export {
  PROVIDER_SEPARATOR,
  createProviderRegistry,
  type ProviderRegistry,
  type ProviderRegistryOptions,
} from "./providers/registry";

export { parseModelCatalog, type CatalogModel } from "./providers/catalog";

export { builtinProviderFactories } from "./providers/factories/index";

export {
  capabilitiesFromTable,
  permissiveCapabilities,
  type ModelCapabilities,
  type ModelInfo,
} from "./providers/capabilities";

export {
  findRejectedParameter,
  mapProviderError,
  type ProviderErrorContext,
} from "./providers/errors";

export {
  addUsage,
  type AgentEvent,
  type AgentEventType,
  type FinishReason,
  type Usage,
} from "./events/types";

export { createAgent, agentForModel, type Agent, type AgentOptions } from "./agent/agent";

export { run, type RunDeps, type RunInput, type RunResult } from "./agent/loop";

export { toolResultMessage, userMessage, withUserPrompt } from "./agent/messages";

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
  type ToolCall,
  type ToolOutcome,
  type ToolRunContext,
  type ToolRunner,
} from "./agent/tools";

export { couldMatchInside, globToRegExp, matchGlob } from "./glob";

export {
  defineTool,
  type AgentTool,
  type AgentToolDefinition,
  type DangerLevel,
  type ResourceClaim,
  type ToolContext,
} from "./tools/define";

export { BUILTIN_SOURCE_ID, exposedName, type ToolSource } from "./tools/source";

export { builtinToolSource, builtinTools } from "./tools/builtin";

export {
  createToolRegistry,
  type ToolRegistry,
  type ToolRegistryEntry,
  type ToolRegistryOptions,
} from "./tools/registry";

export { toModelTool, toModelTools, type ModelToolDefinition } from "./tools/to-model";

export { runProcess, type ProcessResult, type RunProcessOptions } from "./tools/bin";

export {
  isInsideWorkspace,
  resolveInWorkspace,
  toPosix,
  workspaceRelative,
} from "./paths";

export { createPermissionPolicy, type PolicyOptions } from "./permissions/policy";

export { describeRule, matchPattern, ruleMatches, type RuleTarget } from "./permissions/match";

export { analyzeCommand, type CommandAnalysis } from "./permissions/command";

export type {
  ApprovalDecision,
  ApprovalHandler,
  ApprovalRequest,
  PermissionPolicy,
  PermissionPolicyConfig,
  PermissionQuery,
  PermissionVerdict,
} from "./permissions/types";

export {
  createSession,
  summarize,
  type CreateSessionInit,
  type Session,
  type SessionSummary,
} from "./session/session";

export type { SessionStore } from "./session/store";

export {
  createMemorySessionStore,
  type MemorySessionStoreOptions,
} from "./session/memory-store";

export {
  settingsFromProfile,
  type ModelCallSettings,
  type ProviderFactory,
  type ProviderFactoryContext,
  type ProviderFactoryLoader,
  type ProviderInstance,
  type ResolvedModel,
} from "./providers/types";
