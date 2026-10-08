import { APP_NAME, PROVIDER_SEPARATOR } from "@wraith-ai/core";

/**
 * What to do about an error, in this application's commands (§5.15). The core
 * names none — another host has other ones — so the advice is added here, by
 * code, from what the error carries in `details`.
 */
export function hintFor(error: {
  code: string;
  details: Record<string, unknown>;
}): string | undefined {
  const named = (key: string): string | undefined => {
    const value = error.details[key];
    return typeof value === "string" && value !== "" ? value : undefined;
  };

  switch (error.code) {
    case "model/not-configured": {
      const providers = error.details["providers"];
      const first: unknown = Array.isArray(providers) ? providers[0] : undefined;
      const provider = typeof first === "string" ? first : "<provider>";
      const example = `${provider}${PROVIDER_SEPARATOR}<model>`;
      // `--user`, or the default lands in one project's layer and every other
      // directory is still without a model (§5.9.1).
      return `Pass --model ${example}, or keep one for every project: "${APP_NAME} config set --user defaultModel ${example}". "${APP_NAME} chat" opens a list to pick from, and "${APP_NAME} models remote ${provider}" prints what that provider offers.`;
    }
    case "config/not-signed-in": {
      const provider = named("provider");
      return provider === undefined ? undefined : `Run "${APP_NAME} login ${provider}".`;
    }
    case "config/invalid": {
      // Only the one refusal that has a command to offer: a key written as a setting.
      const provider = named("keyFor");
      return provider === undefined
        ? undefined
        : `Run "${APP_NAME} key set ${provider}" instead, which stores it outside the workspace.`;
    }
    default:
      return undefined;
  }
}
