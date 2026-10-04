import { spawn } from "node:child_process";
import { createServer } from "node:http";
import {
  AgentError,
  APP_NAME,
  builtinOAuthMethods,
  createProviderRegistry,
  loadConfig,
  type LoginAttempt,
  type OAuthMethodLoader,
  setConfigValue,
} from "@wraith-ai/core";
import { type CliIO, writeLine } from "../io";
import { fileCredentialStore } from "../oauth-store";
import { providerEnv, type Scope } from "../trust";

/**
 * Signing in with a subscription (§5.17).
 *
 * Not `key set`: here something really is authenticated, and the answer is a
 * token that rotates, not a key somebody already has. The protocol lives in the
 * core; this file owns the browser, the port and the paste.
 */

const WAIT_MS = 10 * 60_000;

/** Short names that stand for a sign-in type, so `login codex` works on a fresh install. */
const SIGN_IN_ALIASES: Record<string, string> = { codex: "openai-codex" };

const DONE_PAGE = `<!doctype html><meta charset="utf-8"><title>${APP_NAME}</title>
<body style="font-family:system-ui;margin:4rem auto;max-width:32rem">
<h1>Signed in</h1><p>You can close this tab and go back to the terminal.</p></body>`;

export interface LoginOptions {
  /** Replaced in tests, which have no browser to open. */
  openBrowser?: (url: string) => void;
  /** Replaced in tests, which must not talk to a real sign-in server. */
  oauthMethods?: Record<string, OAuthMethodLoader>;
}

const never = new Promise<never>(() => undefined);

/** Without a shell, so the `&` in the URL reaches the browser instead of cmd.exe. */
function openBrowser(url: string): void {
  const [command, args] =
    process.platform === "win32"
      ? ["rundll32", ["url.dll,FileProtocolHandler", url]]
      : process.platform === "darwin"
        ? ["open", [url]]
        : ["xdg-open", [url]];
  try {
    const child = spawn(command, args, { stdio: "ignore", detached: true });
    // The URL is printed either way; a missing opener is not a failure.
    child.on("error", () => undefined);
    child.unref();
  } catch {
    // Same as above.
  }
}

interface Callback {
  url: Promise<string>;
  close(): void;
}

/** Listens where the browser comes back to; undefined when that port is taken. */
function listen(redirect: LoginAttempt["redirect"]): Promise<Callback | undefined> {
  let answer: (url: string) => void = () => undefined;
  const url = new Promise<string>((resolve) => {
    answer = resolve;
  });

  const server = createServer((request, response) => {
    const address = new URL(request.url ?? "/", `http://localhost:${String(redirect.port)}`);
    if (address.pathname !== redirect.path || !(address.searchParams.has("code") || address.searchParams.has("error"))) {
      response.writeHead(404).end();
      return;
    }
    response.writeHead(200, { "Content-Type": "text/html; charset=utf-8" }).end(DONE_PAGE);
    answer(address.toString());
  });

  return new Promise((resolve) => {
    server.once("error", () => resolve(undefined));
    // 127.0.0.1 rather than localhost, as pi does: localhost may resolve to ::1 here
    // and to 127.0.0.1 in the browser, and then nothing ever arrives.
    server.listen(redirect.port, "127.0.0.1", () => resolve({ url, close: () => server.close() }));
  });
}

async function awaitRedirect(attempt: LoginAttempt, io: CliIO, options: LoginOptions): Promise<string> {
  const callback = await listen(attempt.redirect);
  if (callback === undefined && !io.interactive) {
    throw new AgentError(
      "config/not-signed-in",
      `Port ${String(attempt.redirect.port)} is taken and there is no terminal to paste the answer into.`,
    );
  }

  try {
    writeLine(io.err, `Open this page to sign in:\n\n  ${attempt.url}\n`);
    (options.openBrowser ?? openBrowser)(attempt.url);

    // Over SSH, or with the port taken, the browser lands on an error page whose
    // address still carries the code — pasting it finishes the same way.
    const question =
      callback === undefined
        ? `Port ${String(attempt.redirect.port)} is taken. Paste the address the browser ended up on: `
        : "Waiting for the browser… or paste the address it ended up on: ";
    const pasted = io.interactive
      ? io.readLine(question).then((line) => (line === undefined || line.trim() === "" ? never : line))
      : never;

    let timer: ReturnType<typeof setTimeout> | undefined;
    const timeout = new Promise<never>((_, reject) => {
      timer = setTimeout(
        () => reject(new AgentError("config/not-signed-in", "Timed out waiting for the browser.")),
        WAIT_MS,
      );
    });

    try {
      return await Promise.race([callback?.url ?? never, pasted, timeout]);
    } finally {
      clearTimeout(timer);
    }
  } finally {
    callback?.close();
  }
}

export async function login(
  provider: string | undefined,
  io: CliIO,
  scope: Scope,
  options: LoginOptions = {},
): Promise<string> {
  let loaded = loadConfig(scope);
  const notes: string[] = [];

  if (provider !== undefined && provider !== "" && loaded.config.providers[provider] === undefined) {
    const methods = { ...builtinOAuthMethods, ...options.oauthMethods };
    const type = methods[provider] !== undefined ? provider : SIGN_IN_ALIASES[provider];
    if (type !== undefined) {
      // The user's own file: a sign-in is personal and global, like the token it leads to.
      const file = await setConfigValue(loaded.paths, { layer: "user", path: `providers.${provider}.type`, value: type });
      notes.push(`Added the provider "${provider}" (${type}) to ${file}.`);
      loaded = loadConfig(scope);
    }
  }

  const { config, paths } = loaded;
  const registry = createProviderRegistry(
    config,
    providerEnv(loaded),
    options.oauthMethods === undefined ? {} : { oauthMethods: options.oauthMethods },
  );
  const signIns = registry.providerNames().filter((name) => registry.keyOrigin(name).source === "sign-in");

  if (provider === undefined || provider === "") {
    return signIns.length === 0
      ? `No configured provider signs in. Add one under "providers", for example "codex": { "type": "openai-codex" }.`
      : `Usage: ${APP_NAME} login <provider>\nProviders that sign in: ${signIns.join(", ")}`;
  }

  const method = await registry.oauthMethod(provider);
  if (method === undefined) {
    return `"${provider}" takes an API key, not a sign-in. Run "${APP_NAME} key set ${provider}".`;
  }

  const attempt = await method.begin();
  const credential = await attempt.complete(await awaitRedirect(attempt, io, options));
  await fileCredentialStore(paths.userOAuthDir).modify(provider, async () => credential);

  notes.push(`Signed in to ${provider}. The sign-in is kept in ${paths.userOAuthDir}.`);
  // A hint rather than a change: which model to run by default is not this command's call.
  if (config.defaultModel === undefined) {
    // `--user`: without it, run inside a repository, the default would be that
    // repository's alone (§5.9.1).
    notes.push(
      `Pick a model: "${APP_NAME} chat" opens a list, or keep one with "${APP_NAME} config set --user defaultModel ${provider}:<model>".`,
    );
  }
  return notes.join("\n");
}

export async function logout(provider: string | undefined, scope: Scope): Promise<string> {
  if (provider === undefined || provider === "") return `Usage: ${APP_NAME} logout <provider>`;

  const { paths } = loadConfig(scope);
  const store = fileCredentialStore(paths.userOAuthDir);
  if ((await store.read(provider)) === undefined) return `${provider} is not signed in.`;

  await store.delete(provider);
  return `Signed out of ${provider}.`;
}
