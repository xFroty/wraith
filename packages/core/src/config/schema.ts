import { z } from "zod";
import { DANGER_LEVELS, type DangerLevel } from "../tools/define";

/**
 * The single source of truth for everything configurable. Defaults live here
 * and nowhere else, so `loadConfig` only has to merge partial inputs.
 *
 * Deliberately absent: model identifiers. Which models exist is the provider's
 * business and it changes weekly — baking slugs into the code would make them
 * stale and would tie the template to one vendor. Providers are declared in
 * config, models are discovered with `wraith models`.
 */

/**
 * The value of a model reference meaning "whatever the run is using".
 *
 * Spelled as a real string rather than left `undefined`, so a knob whose
 * default is inheritance still renders in `wraith config show`. An optional
 * field that nobody set is invisible, and a setting you cannot see is a setting
 * you have to read documentation to discover. Reserved: a profile cannot be
 * named this.
 */
export const INHERIT_MODEL = "inherit";

export const logLevelSchema = z.enum(["silent", "error", "warn", "info", "debug"]);

export const permissionModeSchema = z.enum(["ask", "yolo", "deny"]);

export const permissionDecisionSchema = z.enum(["allow", "ask", "deny"]);

/**
 * A host for a rule: one name, `*.name` for its subdomains at any depth but not
 * the name itself, or `*` for every host. A star anywhere else is refused —
 * `example.*` would match a domain anybody can register (§7.4).
 */
const domainPatternSchema = z
  .string()
  .regex(
    /^(?:\*|(?:\*\.)?[a-z0-9-]+(?:\.[a-z0-9-]+)*\.?)$/i,
    'must be a host name, "*.name" for its subdomains, or "*"',
  );

export const permissionRuleSchema = z.object({
  tool: z.string().optional(),
  path: z.string().optional(),
  command: z.string().optional(),
  /** The host of the address a call claims. Never matched against the address as text. */
  domain: domainPatternSchema.optional(),
  decision: permissionDecisionSchema,
});

export const dangerLevelSchema = z.enum(DANGER_LEVELS);

/**
 * What the classifier settles unless told otherwise; anything else goes to a
 * person. One list for the config default and for a classifier built by hand,
 * because two copies of it had already been written (§5.13).
 */
export const DEFAULT_CLASSIFIER_DECIDES: readonly DangerLevel[] = ["write", "exec", "network"];

/**
 * Whether writing inside the workspace needs approval.
 *
 * Expressible as a rule, and deliberately given its own knob anyway: "stop
 * asking about my own files, keep asking about the shell" is the single most
 * common setting once the classifier is on, and a setting that requires writing
 * a rule is a setting nobody changes (§5.10.1). Safe by construction — writing
 * *outside* the workspace is a deny this cannot override (§5.6).
 */
export const workspaceWritesSchema = z.enum(["ask", "allow"]);

/**
 * The model in the approving seat (§5.13).
 *
 * Mandatory rather than optional, all of it: an optional block nobody wrote is
 * invisible in `config show`, and a safety mechanism you have to read the docs
 * to discover is one that stays off. It ships off, but it ships visible.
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
   * Three slots in a fixed prompt template. Empty means "use the built-in
   * default", never "there is none" — an empty trust boundary is the one input
   * that would quietly halve the classifier's accuracy (§5.13).
   */
  environment: z.string().default(""),
  blockRules: z.array(z.string()).default([]),
  allowExceptions: z.array(z.string()).default([]),
});

/**
 * Portable reasoning effort. AI SDK 7 maps these onto each vendor's native
 * knob, so the same setting works across providers.
 */
export const reasoningEffortSchema = z.enum([
  "provider-default",
  "none",
  "minimal",
  "low",
  "medium",
  "high",
  "xhigh",
]);

export const cacheTtlSchema = z.enum(["5m", "1h", "24h"]);

/**
 * Whether this endpoint understands OpenAI's prompt-cache fields. Opt-in,
 * because vLLM answers an unknown body field with a 400 and the same factory
 * serves OpenAI and a laptop running Ollama (§5.12).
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
 * OpenRouter and anything speaking the OpenAI wire format (Ollama, LM Studio,
 * vLLM, gateways); a host can register more without changing the core.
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
 * `~/.wraith/credentials.json` — provider name to key, and nothing else (§5.14).
 *
 * Deliberately not part of `configSchema`: this file holds secrets, is never
 * printed, and is written by `wraith key set` rather than edited by hand. Sharing
 * a schema with the settings would invite putting settings in it.
 */
export const credentialsSchema = z.record(
  z.string(),
  z.object({ apiKey: z.string().min(1) }),
);

export type Credentials = z.infer<typeof credentialsSchema>;

/**
 * Keys for services that are not model providers: the name `key set` takes, and
 * the variable that wins over the stored key (§5.14). Today that is web search.
 */
export const SERVICE_KEY_ENV = { exa: "EXA_API_KEY" } as const;

export type ServiceName = keyof typeof SERVICE_KEY_ENV;

/**
 * What this model costs, in USD per million tokens (§5.16.4).
 *
 * The other half of "absent is not zero": a gateway or a private deployment the
 * catalog has never heard of has no price, so it gets no cost — unless whoever
 * runs it writes one here. It sits on the profile because that is where the
 * model is already named, and it wins over the catalog: this is a statement
 * about the bill that actually arrives, not a public list price.
 */
export const modelPricingSchema = z.object({
  input: z.number().nonnegative(),
  output: z.number().nonnegative(),
  /** Optional; missing rates fall back to multipliers of `input` (§5.12). */
  cacheRead: z.number().nonnegative().optional(),
  cacheWrite: z.number().nonnegative().optional(),
});

export const modelProfileSchema = z.object({
  /** "provider:model", or a bare model id when only one provider is configured. */
  model: z.string().min(1),
  pricing: modelPricingSchema.optional(),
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
  /** The effort for a model whose profile names none. Absent leaves it to the provider. */
  defaultEffort: reasoningEffortSchema.optional(),
  limits: z
    .object({
      maxSteps: z.number().int().positive().max(1000).default(20),
    })
    .prefault({}),
  tools: z
    .object({
      allow: z.array(z.string()).optional(),
      deny: z.array(z.string()).default([]),
      /** Where bash is, when neither PATH nor git can say (§7.2.1). */
      bashPath: z.string().min(1).optional(),
      /**
       * Where ripgrep is, when neither the bundled copy nor PATH will do
       * (§7.1.1). The same escape hatch as `bashPath` and for the same reason:
       * the vendor with the largest install base still collects "cannot find
       * it despite correct configuration" reports *with* this knob, so shipping
       * without it would be repeating their bug without their resources.
       */
      ripgrepPath: z.string().min(1).optional(),
    })
    .prefault({}),
  /**
   * The network tools (§7.4). Search has a switch of its own because every
   * query goes to a third party; `web_fetch` is turned off like any other tool,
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
       * Let a model name the session after its first turn (§5.7). Default on,
       * because the derived name — the first line of the first prompt — is
       * often "fix this". Off is for whoever pays per call or runs a local
       * model only; the derived name stays either way.
       */
      autoTitle: z.boolean().default(true),
      /** Profile that writes it, or `INHERIT_MODEL` for the conversation's own. */
      titleModel: z.string().min(1).default(INHERIT_MODEL),
    })
    .prefault({}),
  compaction: z
    .object({
      enabled: z.boolean().default(true),
      /** Profile used to write the summary, or `INHERIT_MODEL` for the run's own. */
      model: z.string().min(1).default(INHERIT_MODEL),
      keepLastTurns: z.number().int().min(0).max(50).default(2),
      bufferTokens: z.number().int().min(0).default(20_000),
      summaryMaxTokens: z.number().int().positive().default(4_096),
    })
    .prefault({}),
  capabilities: z
    .object({
      /** "off" for networks that do not let a CLI call out. */
      source: z.enum(["models.dev", "off"]).default("models.dev"),
      ttlHours: z.number().positive().default(24),
    })
    .prefault({}),
  /** On by default: a provider that cannot cache ignores it (§5.12). */
  cache: cacheSchema.prefault({}),
  /**
   * Read by the front end and by nothing else (§8.3). It lives in the core
   * schema anyway because `Config` is inferred from this object and unknown
   * keys are stripped: a `tui.mode` nobody declared here can be written to the
   * file and never read back, which is a setting that looks like it works.
   */
  tui: z
    .object({
      /**
       * Fullscreen by default. The classic frame is not a lesser mode — it is
       * the fallback for terminals where the alternate screen fails, and it has
       * to keep working on its own (§8.3.2).
       */
      mode: z.enum(["fullscreen", "classic"]).default("fullscreen"),
      /**
       * Mouse reporting takes the terminal's own selection away, and no
       * protocol offers the wheel without it — so the switch exists from the
       * first day rather than after the first person over ssh cannot copy
       * anything (§8.3.3).
       */
      mouse: z.boolean().default(true),
      /** Lines per wheel notch. No terminal says, and it cannot be detected. */
      scrollSpeed: z.number().int().positive().max(20).default(3),
      /**
       * Whether opening the transcript in `$EDITOR` takes the screen away.
       *
       * `auto` guesses from the editor's name, because nothing can be asked:
       * a terminal editor needs the screen and a window editor does not. The
       * guess is a list, so it is wrong for somebody — hence the override,
       * from the first day rather than after the first complaint (§8.3.2).
       */
      suspendOnEdit: z.enum(["auto", "always", "never"]).default("auto"),
      /**
       * Whether releasing a drag copies what it selected (§8.3.5). On, because
       * `Ctrl+Shift+C` never reaches us in Windows Terminal; switchable, because
       * inside tmux or Zellij two layers copying on select race each other.
       */
      copyOnSelect: z.boolean().default(true),
    })
    .prefault({}),
  logLevel: logLevelSchema.default("info"),
});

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
export type ModelPricingConfig = z.infer<typeof modelPricingSchema>;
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
