import { createOpenAI } from "@ai-sdk/openai";
import { type LanguageModelMiddleware, wrapLanguageModel } from "ai";
import { WRAITH, type AppIdentity } from "../../app";
import { AgentError } from "../../errors";
import type { CacheOptions, RequestFields } from "../cache";
import { type Provider, type ProviderOptions, providerFromFactory } from "../model";
import {
  type CredentialStore,
  credentialSource,
  type OAuthCredential,
  type OAuthMethod,
  type OAuthMethodLoader,
  startProviderSignIn,
} from "../oauth";
import type { SignIn } from "../../sign-in/attempt";
import { builtinOAuthMethods } from "../oauth/methods";
import { codexAccountId } from "../oauth/openai-codex";
import { type ExplicitEffort, explicitEffort, planTurnEfforts, TURN_EFFORT_MODELS } from "../turn-effort";
import type { ProviderFactory, ProviderInstance } from "../types";

/**
 * Codex on a ChatGPT subscription.
 *
 * Everything the backend wants differently lives in one middleware, so the
 * loop, the classifier, compaction and titles never learn which provider they
 * are talking to.
 */

const DEFAULT_BASE_URL = "https://chatgpt.com/backend-api/codex";

/** A placeholder: without one the SDK reads OPENAI_API_KEY itself. */
const PLACEHOLDER_KEY = "chatgpt-sign-in";

/** The backend wants instructions even when a caller has none. */
const FALLBACK_INSTRUCTIONS = "You are a helpful assistant.";

type CallParams = Parameters<NonNullable<LanguageModelMiddleware["transformParams"]>>[0]["params"];
type WrapGenerate = NonNullable<LanguageModelMiddleware["wrapGenerate"]>;
type GenerateResult = Awaited<ReturnType<WrapGenerate>>;
type StreamResult = Awaited<ReturnType<Parameters<WrapGenerate>[0]["doStream"]>>;
type StreamPart = StreamResult["stream"] extends ReadableStream<infer Part> ? Part : never;
type Content = GenerateResult["content"][number];
type ProviderMetadata = NonNullable<GenerateResult["providerMetadata"]>;
type PromptMessage = CallParams["prompt"][number];

export function codexRequestFields(cache: CacheOptions): RequestFields {
  if (cache.key === undefined) return {};
  return {
    // The backend groups a conversation by this header, caching or not.
    headers: { "session-id": cache.key },
    ...(cache.enabled ? { providerOptions: { openai: { promptCacheKey: cache.key } } } : {}),
  };
}

/**
 * Item ids point at server-side copies, and with `store: false` there are
 * none. Without the id, the SDK sends reasoning as its encrypted content, which
 * a stateless turn needs.
 *
 * Reasoning with no encrypted content is dropped too. One item arrives as a
 * part per summary, and only the last carries the content. The SDK joins parts
 * by id, so without the id it skips the rest, warning on every request.
 */
function withoutItemIds(message: PromptMessage): PromptMessage {
  if (message.role === "system") return message;
  const parts = message.content as Array<{ type?: string; providerOptions?: ProviderMetadata }>;
  const content = parts.flatMap((part) => {
    const openai = part.providerOptions?.["openai"];
    if (part.type === "reasoning" && openai?.["reasoningEncryptedContent"] == null) return [];
    if (openai === undefined || !("itemId" in openai)) return [part];
    const { itemId: _, ...rest } = openai;
    return [{ ...part, providerOptions: { ...part.providerOptions, openai: rest } }];
  });
  return { ...message, content } as PromptMessage;
}

function mergeMetadata(left: ProviderMetadata | undefined, right: ProviderMetadata | undefined) {
  if (left === undefined) return right;
  if (right === undefined) return left;
  const merged: ProviderMetadata = { ...left };
  for (const [provider, fields] of Object.entries(right)) merged[provider] = { ...left[provider], ...fields };
  return merged;
}

/**
 * A generate result assembled from a stream, because the backend only streams
 * and the classifier, compaction and titles call `generateText`.
 */
export async function collectStream(result: StreamResult): Promise<GenerateResult> {
  type Open = { type: "text" | "reasoning"; text: string; providerMetadata?: ProviderMetadata };
  const content: Content[] = [];
  const open = new Map<string, Open>();
  let warnings: GenerateResult["warnings"] = [];
  let metadata: Omit<Extract<StreamPart, { type: "response-metadata" }>, "type"> = {};
  let finish: Extract<StreamPart, { type: "finish" }> | undefined;

  const start = (type: Open["type"], id: string, providerMetadata?: ProviderMetadata) => {
    const part: Open = { type, text: "", ...(providerMetadata === undefined ? {} : { providerMetadata }) };
    content.push(part);
    open.set(`${type}:${id}`, part);
  };
  const end = (key: string, providerMetadata?: ProviderMetadata) => {
    const part = open.get(key);
    open.delete(key);
    const merged = mergeMetadata(part?.providerMetadata, providerMetadata);
    if (part !== undefined && merged !== undefined) part.providerMetadata = merged;
  };

  const reader = result.stream.getReader();
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    switch (value.type) {
      case "stream-start":
        warnings = value.warnings;
        break;
      case "response-metadata": {
        const { type: _, ...rest } = value;
        metadata = rest;
        break;
      }
      case "text-start":
        start("text", value.id, value.providerMetadata);
        break;
      case "reasoning-start":
        start("reasoning", value.id, value.providerMetadata);
        break;
      case "text-delta":
      case "reasoning-delta": {
        const part = open.get(`${value.type === "text-delta" ? "text" : "reasoning"}:${value.id}`);
        if (part !== undefined) part.text += value.delta;
        break;
      }
      case "text-end":
        end(`text:${value.id}`, value.providerMetadata);
        break;
      case "reasoning-end":
        end(`reasoning:${value.id}`, value.providerMetadata);
        break;
      case "tool-input-start":
      case "tool-input-delta":
      case "tool-input-end":
      case "raw":
      case "ping":
        // The finished tool call arrives as its own part.
        break;
      case "finish":
        finish = value;
        break;
      case "error":
        throw value.error;
      default:
        content.push(value);
    }
  }

  if (finish === undefined) {
    throw new AgentError("provider/request-failed", "The Codex stream ended before it said it was finished.");
  }

  const headers = result.response?.headers;
  return {
    content,
    finishReason: finish.finishReason,
    usage: finish.usage,
    ...(finish.providerMetadata === undefined ? {} : { providerMetadata: finish.providerMetadata }),
    ...(result.request === undefined ? {} : { request: result.request }),
    response: { ...metadata, ...(headers === undefined ? {} : { headers }) },
    warnings,
  };
}

/** An empty system message the SDK sends as a `configuration_update` item. */
const updateFor = (level: ExplicitEffort): PromptMessage => ({
  role: "system",
  content: "",
  providerOptions: { openai: { reasoningEffortUpdate: level } },
});

const isUpdate = (message: PromptMessage): boolean =>
  message.role === "system" && message.providerOptions?.["openai"]?.["reasoningEffortUpdate"] !== undefined;

/**
 * The level goes as `reasoningEffort`, which the SDK sends as it is; the
 * portable `reasoning` it would first fit to its own model table. On a model
 * that takes an update mid-conversation, a change goes as one, as on OpenRouter.
 */
export function codexMiddleware(perTurn = false): LanguageModelMiddleware {
  return {
    specificationVersion: "v4",

    async transformParams({ params }) {
      const { maxOutputTokens: _, providerOptions, reasoning, ...rest } = params;
      const openai = providerOptions?.["openai"];
      const current = explicitEffort(reasoning);
      const plan = perTurn ? planTurnEfforts(params.prompt, current, updateFor) : undefined;
      const prompt = plan?.prompt ?? params.prompt;
      const effort = plan === undefined ? current : plan.base;

      const instructions = prompt
        .flatMap((message) => (message.role === "system" && !isUpdate(message) ? [message.content] : []))
        .join("\n\n");

      return {
        ...rest,
        prompt: prompt.filter((message) => message.role !== "system" || isUpdate(message)).map(withoutItemIds),
        // Schemas from anywhere must register, strict or not.
        ...(params.tools === undefined
          ? {}
          : { tools: params.tools.map((tool) => (tool.type === "function" ? { ...tool, strict: false } : tool)) }),
        providerOptions: {
          ...providerOptions,
          openai: {
            reasoningSummary: "auto",
            ...(effort === undefined ? {} : { reasoningEffort: effort }),
            ...openai,
            // The backend refuses anything else, whatever a profile says.
            instructions: instructions === "" ? FALLBACK_INSTRUCTIONS : instructions,
            store: false,
            include: ["reasoning.encrypted_content"],
          },
        },
      };
    },

    wrapGenerate: async ({ doStream }) => collectStream(await doStream()),
  };
}

function minutesUntil(resetsAt: unknown): number | undefined {
  if (typeof resetsAt !== "number") return undefined;
  return Math.max(0, Math.round((resetsAt * 1000 - Date.now()) / 60_000));
}

/**
 * Two answers turned into errors before the SDK sees them: a spent plan,
 * which it would retry as an ordinary 429, and a refused token, which it would
 * report as a rejected API key there never was.
 */
async function refusal(response: Response, provider: string): Promise<AgentError | undefined> {
  if (response.status === 401) {
    return new AgentError("config/not-signed-in", `ChatGPT rejected the sign-in for "${provider}".`, {
      details: { provider, status: 401 },
    });
  }
  if (response.status !== 429) return undefined;

  const body: unknown = await response
    .clone()
    .json()
    .catch(() => undefined);
  const error = (body as { error?: Record<string, unknown> } | undefined)?.error;
  const code = typeof error?.["code"] === "string" ? error["code"] : typeof error?.["type"] === "string" ? error["type"] : "";
  const details = { provider, status: 429, code };

  if (code === "usage_not_included") {
    return new AgentError(
      "provider/rate-limited",
      `This ChatGPT plan does not include Codex, so "${provider}" cannot be used with it.`,
      { details },
    );
  }
  if (code !== "usage_limit_reached") return undefined;

  const plan = typeof error?.["plan_type"] === "string" ? ` (${error["plan_type"].toLowerCase()} plan)` : "";
  const minutes = minutesUntil(error?.["resets_at"]);
  const when = minutes === undefined ? "" : ` Try again in about ${String(minutes)} min.`;
  return new AgentError("provider/rate-limited", `You have hit your ChatGPT usage limit${plan}.${when}`, {
    details: { ...details, ...(minutes === undefined ? {} : { resetsInMinutes: minutes }) },
  });
}

function signedInFetch(
  provider: string,
  credential: () => Promise<OAuthCredential>,
  app: AppIdentity,
): typeof globalThis.fetch {
  return Object.assign(
    async (input: Parameters<typeof globalThis.fetch>[0], init?: RequestInit) => {
      const { access } = await credential();
      const headers = new Headers(init?.headers);
      headers.set("authorization", `Bearer ${access}`);
      const accountId = codexAccountId(access);
      if (accountId !== undefined) headers.set("chatgpt-account-id", accountId);
      headers.set("originator", app.name);

      const response = await globalThis.fetch(input, { ...init, headers });
      const refused = await refusal(response, provider);
      if (refused !== undefined) throw refused;
      return response;
    },
    { preconnect: globalThis.fetch.preconnect },
  );
}

export const factory: ProviderFactory = (context): ProviderInstance => {
  const app = context.app ?? WRAITH;
  let client: ReturnType<typeof createOpenAI> | null = null;

  return {
    languageModel(modelId) {
      const credential = context.credential;
      if (credential === undefined) {
        throw new AgentError(
          "config/not-signed-in",
          `Provider "${context.name}" signs in with a ChatGPT subscription, and this host keeps no sign-ins. Pass a credential store to createProviderRegistry.`,
          { details: { provider: context.name } },
        );
      }
      // One client per provider: it knows how to reach the backend, not who is asking.
      client ??= createOpenAI({
        ...context.config.options,
        baseURL: context.config.baseURL ?? DEFAULT_BASE_URL,
        apiKey: PLACEHOLDER_KEY,
        headers: context.config.headers,
        fetch: signedInFetch(context.name, credential, app),
      });
      return wrapLanguageModel({
        model: client.responses(modelId),
        middleware: codexMiddleware(TURN_EFFORT_MODELS.has(`openai/${modelId}`)),
      });
    },
    cacheSupport: "automatic",
    requestFields: codexRequestFields,
  };
};

export interface OpenAICodexOptions extends ProviderOptions {
  /**
   * The name of the sign-in too: the token is kept under it. Defaults to
   * "codex", the name `login codex` gives, so both read the same sign-in.
   */
  name?: string;
  /** Where the ChatGPT sign-in is kept and refreshed; the CLI's `login` writes one. */
  credentials: CredentialStore;
  /** Replaces the built-in ChatGPT sign-in, for tests. */
  oauthMethod?: OAuthMethodLoader;
}

export interface CodexProvider extends Provider {
  /** Whether a sign-in is kept under this provider's name. An expired one still counts: it is refreshed. */
  signedIn(): Promise<boolean>;
  /**
   * The registry's browser sign-in, into `credentials` under this name. Opening
   * `url` is the host's; `done` settles once the token is stored.
   */
  signIn(): Promise<SignIn<void>>;
}

/** What `login codex` names the provider, and so the file its token is in. */
export const CODEX_PROVIDER_NAME = "codex";

/**
 * Codex on a ChatGPT subscription, from code. One person, their own account:
 * never back a server for many users with one subscription.
 */
export function openaiCodex(options: OpenAICodexOptions): CodexProvider {
  const name = options.name ?? CODEX_PROVIDER_NAME;
  const app = options.app ?? WRAITH;
  // Loaded on first use, so building the provider stays synchronous.
  let method: Promise<OAuthMethod> | undefined;
  const loadMethod = (): Promise<OAuthMethod> => {
    const loader = options.oauthMethod ?? builtinOAuthMethods["openai-codex"];
    if (loader === undefined) {
      return Promise.reject(new AgentError("provider/load-failed", "No ChatGPT sign-in method is built in."));
    }
    method ??= loader(app);
    return method;
  };

  let source: (() => Promise<OAuthCredential>) | undefined;
  const credential = async (): Promise<OAuthCredential> => {
    source ??= credentialSource(options.credentials, name, await loadMethod());
    return source();
  };

  return {
    ...providerFromFactory(factory, "openai-codex", { ...options, name, credential }),
    signedIn: async () => (await options.credentials.read(name)) !== undefined,
    signIn: async () => startProviderSignIn(name, await loadMethod(), options.credentials, app.name),
  };
}
