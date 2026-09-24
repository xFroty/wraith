import { APICallError } from "ai";
import { AgentError } from "../errors";

/**
 * Turns a vendor failure into an AgentError a person can act on.
 *
 * This is the backstop that makes a capability catalogue optional: when a
 * provider rejects a parameter, the user should read "openrouter rejected
 * temperature for anthropic/claude-opus-5", not a raw 400 with a JSON body.
 * It works for every provider, including ones no catalogue has heard of.
 */

/** Parameters worth naming back to the user when one is rejected. */
const KNOWN_PARAMETERS = [
  "reasoning_effort",
  "reasoning",
  "max_completion_tokens",
  "max_output_tokens",
  "max_tokens",
  "temperature",
  "top_p",
  "top_k",
  "seed",
  "stop",
  "tool_choice",
  "tools",
  "response_format",
  "verbosity",
] as const;

export interface ProviderErrorContext {
  providerName: string;
  modelId: string;
}

/** Finds the first known parameter named anywhere in the provider's reply. */
export function findRejectedParameter(body: string): string | undefined {
  const haystack = body.toLowerCase();
  return KNOWN_PARAMETERS.find((parameter) => haystack.includes(parameter));
}

function bodyOf(error: APICallError): string {
  if (typeof error.responseBody === "string") return error.responseBody;
  return error.message;
}

export function mapProviderError(error: unknown, context: ProviderErrorContext): unknown {
  if (!APICallError.isInstance(error)) {
    // Some providers emit stream errors as plain objects.
    if (
      typeof error === "object" &&
      error !== null &&
      "code" in error &&
      error.code === 429 &&
      "message" in error &&
      typeof error.message === "string"
    ) {
      return new AgentError("provider/rate-limited", error.message, {
        cause: error,
        details: {
          provider: context.providerName,
          model: context.modelId,
          status: 429,
        },
      });
    }

    return error;
  }

  const details: Record<string, unknown> = {
    provider: context.providerName,
    model: context.modelId,
    status: error.statusCode,
  };

  if (error.statusCode === 401 || error.statusCode === 403) {
    return new AgentError(
      "provider/unauthorized",
      `Provider "${context.providerName}" rejected the API key (${error.statusCode}).`,
      { cause: error, details },
    );
  }

  if (error.statusCode === 429) {
    return new AgentError(
      "provider/rate-limited",
      `Provider "${context.providerName}" is rate limiting requests for ${context.modelId}.`,
      { cause: error, details },
    );
  }

  if (error.statusCode === 400) {
    const parameter = findRejectedParameter(bodyOf(error));
    if (parameter !== undefined) {
      return new AgentError(
        "provider/unsupported-parameter",
        `Model ${context.modelId} on "${context.providerName}" rejected the "${parameter}" setting. Remove it from the model profile, or move it under providerOptions if the vendor spells it differently.`,
        { cause: error, details: { ...details, parameter } },
      );
    }
  }

  return new AgentError(
    "provider/request-failed",
    `Provider "${context.providerName}" failed for ${context.modelId}: ${error.message}`,
    { cause: error, details },
  );
}
