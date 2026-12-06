import { z } from "zod";
import { AgentError } from "../errors";
import { DANGER_LEVELS, type DangerLevel } from "../tools/define";
import { mcpServerSchema } from "../tools/mcp/config";

/**
 * The single source of truth for everything configurable. Defaults live here
 * and nowhere else, so `loadConfig` only has to merge partial inputs.
 *
 * Model identifiers are deliberately absent: slugs baked into the code would go
 * stale, as models change weekly. Providers are declared in config, and models
 * are discovered with `wraith models`.
 */

/**
 * The value of a model reference meaning "whatever the run is using".
 * Spelled as a real string, not left `undefined`, so `wraith config show`
 * renders it. Reserved: a profile cannot be named this.
 */
export const INHERIT_MODEL = "inherit";

/** What `instructions.files` is when nobody wrote it. */
export const DEFAULT_INSTRUCTION_FILES: readonly string[] = ["AGENTS.md"];

export const logLevelSchema = z.enum(["silent", "error", "warn", "info", "debug"]);

export const permissionModeSchema = z.enum(["ask", "yolo", "deny"]);

export const permissionDecisionSchema = z.enum(["allow", "ask", "deny"]);

/**
 * A host for a rule: one name, `*.name` for its subdomains at any depth but not
 * the name itself, or `*` for every host. A star anywhere else is refused:
 * `example.*` would match a domain anybody can register.
 */
const domainPatternSchema = z
  .string()
  .regex(
    /^(?:\*|(?:\*\.)?[a-z0-9-]+(?:\.[a-z0-9-]+)*\.?)$/i,
    'must be a host name, "*.name" for its subdomains, or "*"',
  );

/**
 * Strict, and never empty: a rule with a misspelled key, its condition stripped,
 * matched every call, so `{ "tol": "bash", "decision": "allow" }` allowed all of them.
 * A rule for every tool says so with `"tool": "*"`.
 */
export const permissionRuleSchema = z
  .strictObject({
    tool: z.string().optional(),
    path: z.string().optional(),
    command: z.string().optional(),
    /** The host of the address a call claims. Never matched against the address as text. */
    domain: domainPatternSchema.optional(),
    decision: permissionDecisionSchema,
  })
  .refine(
    (rule) => rule.tool !== undefined || rule.path !== undefined || rule.command !== undefined || rule.domain !== undefined,
    'a rule needs tool, path, command or domain; "tool": "*" is every tool',
  );

export const dangerLevelSchema = z.enum(DANGER_LEVELS);

/**
 * What the classifier settles unless told otherwise; anything else goes to a
 * person. One list for the config default and a hand-built classifier.
 */
export const DEFAULT_CLASSIFIER_DECIDES: readonly DangerLevel[] = ["write", "exec", "network"];

/**
 * Whether writing inside the workspace needs approval. Writing outside the
 * workspace is a deny that this setting cannot override.
 */
export const workspaceWritesSchema = z.enum(["ask", "allow"]);

/**
 * The classifier that settles approvals. Every field has a default, so the
 * block is always present and `config show` lists it.
 */
export const classifierSchema = z.object({
  /** Off by default: it costs money and puts a model in the decision loop. */
  enabled: z.boolean().default(false),
  /** Profile name, "provider:model", or `INHERIT_MODEL` for the run's own. */
  model: z.string().min(1).default(INHERIT_MODEL),
  /** Which danger levels it may settle. The rest go to a human regardless. */
  decides: z.array(dangerLevelSchema).default([...DEFAULT_CLASSIFIER_DECIDES]),
  /** What a timeout, a provider error or an unparseable answer means. */
  onUnsure: z.enum(["ask", "deny"]).default("ask"),
  escalateAfter: z
    .object({
      consecutive: z.number().int().positive().default(3),
      total: z.number().int().positive().default(20),
    })
    .prefault({}),
  /**
   * The trust boundary text in the classifier prompt. Empty means "use the
   * built-in default", never "there is none". An empty value is the one input
   * that would quietly halve the classifier's accuracy.
   */
  environment: z.string().default(""),
  blockRules: z.array(z.string()).default([]),
  allowExceptions: z.array(z.string()).default([]),
});

/** Portable reasoning effort: AI SDK 7 maps these onto each vendor's native knob. */
export const reasoningEffortSchema = z.enum([
  "provider-default",
  "none",
  "minimal",
  "low",
  "medium",
  "high",
  "xhigh",
  "max",
]);

export const cacheTtlSchema = z.enum(["5m", "1h", "24h"]);

/**
 * Whether this endpoint understands OpenAI's prompt-cache fields. Opt-in,
 * because vLLM answers an unknown body field with a 400.
 */
export const cacheDialectSchema = z.enum(["openai", "none"]);

export const cacheSchema = z.object({
  enabled: z.boolean().default(true),
  ttl: cacheTtlSchema.default("1h"),
});

/** Per-provider override: only the keys someone actually wrote. */
export const providerCacheSchema = z.object({
  enabled: z.boolean().optional(),
  ttl: cacheTtlSchema.optional(),
  dialect: cacheDialectSchema.optional(),
});

/**
 * `type` selects the factory that builds the provider. Built-ins cover
 * OpenRouter and anything speaking the OpenAI wire format; a host can register
 * more without changing the core.
 */
export const providerSchema = z.object({
  type: z.string().min(1),
  /** Inline key. Prefer `apiKeyEnv` so secrets stay out of the config file. */
  apiKey: z.string().optional(),
  /** Environment variable holding the key. Defaults to `<NAME>_API_KEY`. */
  apiKeyEnv: z.string().optional(),
  baseURL: z.string().optional(),
  headers: z.record(z.string(), z.string()).default({}),
  /** Passed verbatim to the provider factory. */
  options: z.record(z.string(), z.unknown()).default({}),
  /** Overrides the global cache settings for this provider only. */
  cache: providerCacheSchema.optional(),
});

/**
 * `~/.wraith/credentials.json`: provider name to key, and nothing else.
 *
 * Deliberately not part of `configSchema`: this file holds secrets, is never
 * printed, and is written by `wraith key set` rather than edited by hand.
 */
export const credentialsSchema = z.record(
  z.string(),
  z.object({ apiKey: z.string().min(1) }),
);

export type Credentials = z.infer<typeof credentialsSchema>;

/**
 * Keys for services that are not model providers: the name `key set` takes,
 * and the variable that wins over the stored key.
 */
export const SERVICE_KEY_ENV = { exa: "EXA_API_KEY" } as const;

export type ServiceName = keyof typeof SERVICE_KEY_ENV;

/**
 * What this model costs, in USD per million tokens.
 *
 * A model with no price gets no cost, not zero, unless one is written here.
 * A price written here wins over the catalog: it states the bill that actually
 * arrives, not a public list price.
 */
export const modelPricingSchema = z.object({
  input: z.number().nonnegative(),
  output: z.number().nonnegative(),
  /** Optional; missing rates fall back to multipliers of `input`. */
  cacheRead: z.number().nonnegative().optional(),
  cacheWrite: z.number().nonnegative().optional(),
});

export const modelProfileSchema = z.object({
  /** "provider:model", or a bare model id when only one provider is configured. */
  model: z.string().min(1),
  pricing: modelPricingSchema.optional(),
  /**
   * The model's context window in tokens, over the catalog's. For a local model,
   * which no catalog knows; without a window nothing is compacted.
   */
  contextLimit: z.number().int().positive().optional(),
  reasoning: reasoningEffortSchema.optional(),
  temperature: z.number().min(0).max(2).optional(),
  topP: z.number().min(0).max(1).optional(),
  maxOutputTokens: z.number().int().positive().optional(),
  /** Escape hatch for vendor-specific settings, passed straight through. */
  providerOptions: z.record(z.string(), z.record(z.string(), z.unknown())).optional(),
});

/** A profile may be written as a bare string when it needs no settings. */
export const modelProfileInputSchema = z
  .union([z.string().min(1), modelProfileSchema])
  .transform((value) => (typeof value === "string" ? { model: value } : value));

export const configSchema = z.object({
  providers: z
    .record(z.string(), providerSchema)
    .prefault({ openrouter: { type: "openrouter", headers: {}, options: {} } }),
  /** Named profiles the application refers to. Empty until the user picks one. */
  models: z.record(z.string(), modelProfileInputSchema).prefault({}),
  /** Which profile (or "provider:model") to use when none is named. */
  defaultModel: z.string().optional(),
  limits: z
    .object({
      // No default: each host applies its own, and a written number beats it.
      maxSteps: z.number().int().positive().max(1000).optional(),
    })
    .prefault({}),
  tools: z
    .object({
      allow: z.array(z.string()).optional(),
      deny: z.array(z.string()).default([]),
      /** Where bash is, when neither PATH nor git can say. */
      bashPath: z.string().min(1).optional(),
      /** Where ripgrep is, when neither the bundled copy nor PATH will do. */
      ripgrepPath: z.string().min(1).optional(),
    })
    .prefault({}),
  /**
   * The network tools. Search has its own `enabled` switch, because every query
   * goes to a third party. `web_fetch` is turned off like any other tool:
   * through `tools.deny`.
   */
  web: z
    .object({
      search: z.object({ enabled: z.boolean().default(true) }).prefault({}),
    })
    .prefault({}),
  permissions: z
    .object({
      mode: permissionModeSchema.default("ask"),
      workspaceWrites: workspaceWritesSchema.default("ask"),
      rules: z.array(permissionRuleSchema).default([]),
      classifier: classifierSchema.prefault({}),
    })
    .prefault({}),
  session: z
    .object({
      store: z.enum(["memory", "file"]).default("file"),
      dir: z.string().optional(),
      /**
       * Let a model name the session after its first turn. The derived name,
       * the first line of the first prompt, stays either way.
       */
      autoTitle: z.boolean().default(true),
      /** Profile that writes it, or `INHERIT_MODEL` for the conversation's own. */
      titleModel: z.string().min(1).default(INHERIT_MODEL),
    })
    .prefault({}),
  /** The files whose text the agent is given as instructions: AGENTS.md and the like. */
  instructions: z
    .object({
      /** Names looked for in each directory, first found wins; `[]` reads none. */
      files: z
        .array(
          z
            .string()
            .min(1)
            .refine((name) => !/[\\/:\0]/.test(name) && name !== "." && name !== "..", "must be a file name"),
        )
        .default([...DEFAULT_INSTRUCTION_FILES]),
      /** All files together; a longer one is cut there, and says so. `0` reads none. */
      maxBytes: z.number().int().min(0).default(32_768),
    })
    .prefault({}),
  compaction: z
    .object({
      enabled: z.boolean().default(true),
      /** Profile used to write the summary, or `INHERIT_MODEL` for the run's own. */
      model: z.string().min(1).default(INHERIT_MODEL),
      keepLastTurns: z.number().int().min(0).max(50).default(2),
      bufferTokens: z.number().int().min(0).default(20_000),
      /** A cap on the summary's length. Absent: as long as the model writes and its window holds. */
      summaryMaxTokens: z.number().int().positive().optional(),
    })
    .prefault({}),
  capabilities: z
    .object({
      /** "off" for networks that do not let a CLI call out. */
      source: z.enum(["models.dev", "off"]).default("models.dev"),
      ttlHours: z.number().positive().default(24),
    })
    .prefault({}),
  /** MCP servers by name. A project file can turn one off with `{ "enabled": false }`. */
  mcpServers: z.record(z.string(), mcpServerSchema).default({}),
  /** On by default: a provider that cannot cache ignores it. */
  cache: cacheSchema.prefault({}),
  logLevel: logLevelSchema.default("info"),
});

/**
 * The core's schema plus a host's own settings. A host adds keys and never
 * redefines one: its `permissions` would be a second policy. Unknown keys are
 * stripped, so a setting nobody declared can be written to the file and never
 * read back.
 */
export function withHostSettings(extend: z.ZodObject | undefined): z.ZodObject {
  if (extend === undefined) return configSchema;

  const taken = Object.keys(extend.shape).filter((key) => key in configSchema.shape);
  if (taken.length > 0) {
    throw new AgentError(
      "config/invalid",
      `A host's settings cannot redefine the core's: ${taken.join(", ")}.`,
      { details: { keys: taken } },
    );
  }
  return configSchema.extend(extend.shape);
}

/**
 * A config from an object, with every default filled in: what `loadConfig`
 * does once its layers are merged, for a host that reads no files.
 */
export function parseConfig(input: unknown, extend?: z.ZodObject): Config {
  const parsed = withHostSettings(extend).safeParse(input);
  if (!parsed.success) {
    const issues = parsed.error.issues.map((issue) => ({
      path: issue.path.join("."),
      message: issue.message,
    }));
    const summary = issues.map((issue) => `${issue.path || "(root)"}: ${issue.message}`).join("; ");
    throw new AgentError("config/invalid", `Invalid configuration — ${summary}`, {
      details: { issues },
    });
  }
  // The schema is assembled at run time, so its output type is stated here once.
  return parsed.data as Config;
}

export type Config = z.infer<typeof configSchema>;
export type ConfigInput = z.input<typeof configSchema>;
export type LogLevelName = z.infer<typeof logLevelSchema>;
export type PermissionMode = z.infer<typeof permissionModeSchema>;
export type PermissionDecision = z.infer<typeof permissionDecisionSchema>;
export type PermissionRule = z.infer<typeof permissionRuleSchema>;
export type PermissionPolicyConfig = z.infer<typeof configSchema>["permissions"];
export type WorkspaceWrites = z.infer<typeof workspaceWritesSchema>;
export type ClassifierConfig = z.infer<typeof classifierSchema>;
export type ProviderConfig = z.infer<typeof providerSchema>;
export type CacheConfig = z.infer<typeof cacheSchema>;
export type ProviderCacheConfig = z.infer<typeof providerCacheSchema>;
export type ModelProfile = z.infer<typeof modelProfileSchema>;
export type ReasoningEffort = z.infer<typeof reasoningEffortSchema>;

/** Conventional environment variable for a provider that declares none. */
export function defaultApiKeyEnv(providerName: string): string {
  return `${providerName.replace(/[^a-zA-Z0-9]+/g, "_").toUpperCase()}_API_KEY`;
}

/**
 * Renders a secret for display. Never returns enough to reconstruct the value,
 * but enough to tell two keys apart.
 */
export function maskSecret(value: string | undefined): string {
  if (value === undefined || value.length === 0) return "(not set)";
  if (value.length <= 8) return "*".repeat(value.length);
  return `${value.slice(0, 4)}${"*".repeat(6)}${value.slice(-4)}`;
}
