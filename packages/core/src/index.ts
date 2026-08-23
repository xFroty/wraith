/**
 * Public API of @agent/core.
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
  settingsFromProfile,
  type ModelCallSettings,
  type ProviderFactory,
  type ProviderFactoryContext,
  type ProviderFactoryLoader,
  type ProviderInstance,
  type ResolvedModel,
} from "./providers/types";
