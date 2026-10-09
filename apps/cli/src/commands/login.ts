import { spawn } from "node:child_process";
import { createServer } from "node:http";
import {
  AgentError,
  APP_NAME,
  builtinOAuthMethods,
  createProviderRegistry,
  type LoginAttempt,
  type OAuthMethod,
  type OAuthMethodLoader,
} from "@wraith-ai/core";
import { loadHostConfig, setHostConfigValue } from "../host-config";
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
export const SIGN_IN_ALIASES: Record<string, string> = { codex: "openai-codex" };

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
export function openBrowser(url: string): void {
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

/**
 * One sign-in under way: the page, and the two ways its answer can arrive.
 *
 * Shared by `wraith login` and the chat's provider screen, which differ only in
 * where the address is shown and where a pasted one is typed (§5.9.1).
 */
export interface SignIn {
  url: string;
  /** Where the browser comes back to, and whether anything could listen there. */
  port: number;
  listening: boolean;
  /** Settles once the sign-in is stored; fails with why it was not. */
  done: Promise<void>;
  /**
   * The address the browser ended up on. Over SSH, or with the port taken, it
   * lands on an error page whose address still carries the code.
   */
  paste(address: string): void;
  cancel(): void;
}

export async function startSignIn(provider: string, method: OAuthMethod, oauthDir: string): Promise<SignIn> {
  const attempt: LoginAttempt = await method.begin();
  const callback = await listen(attempt.redirect);

  let paste: (address: string) => void = () => undefined;
  const pasted = new Promise<string>((resolve) => {
    paste = resolve;
  });

  let cancel: () => void = () => undefined;
  const cancelled = new Promise<never>((_, reject) => {
    cancel = () => reject(new AgentError("config/not-signed-in", "Signing in was cancelled."));
  });

  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(
      () => reject(new AgentError("config/not-signed-in", "Timed out waiting for the browser.")),
      WAIT_MS,
    );
  });

  const done = Promise.race([callback?.url ?? never, pasted, timeout, cancelled])
    .then((redirected) => attempt.complete(redirected))
    .then(async (credential) => {
      await fileCredentialStore(oauthDir).modify(provider, async () => credential);
    })
    .finally(() => {
      clearTimeout(timer);
      callback?.close();
    });
  // Whoever awaits `done` still sees the failure; this only keeps a cancel
  // nobody is awaiting yet from counting as unhandled.
  done.catch(() => undefined);

  return {
    url: attempt.url,
    port: attempt.redirect.port,
    listening: callback !== undefined,
    done,
    paste,
    cancel,
  };
}

/**
 * Adds a sign-in provider the config does not name yet, so `login codex` — and
 * the chat's "codex" row — work on a fresh install. Answers with what it wrote.
 */
export async function addSignInProvider(
  scope: Scope,
  provider: string,
  options: LoginOptions = {},
): Promise<{ type: string; file: string } | undefined> {
  const loaded = loadHostConfig(scope);
  if (loaded.config.providers[provider] !== undefined) return undefined;

  const methods = { ...builtinOAuthMethods, ...options.oauthMethods };
  const type = methods[provider] !== undefined ? provider : SIGN_IN_ALIASES[provider];
  if (type === undefined) return undefined;

  // The user's own file: a sign-in is personal and global, like the token it leads to.
  const file = await setHostConfigValue(loaded.paths, { layer: "user", path: `providers.${provider}.type`, value: type });
  return { type, file };
}

export async function login(
  provider: string | undefined,
  io: CliIO,
  scope: Scope,
  options: LoginOptions = {},
): Promise<string> {
  const notes: string[] = [];

  if (provider !== undefined && provider !== "") {
    const added = await addSignInProvider(scope, provider, options);
    if (added !== undefined) notes.push(`Added the provider "${provider}" (${added.type}) to ${added.file}.`);
  }

  const loaded = loadHostConfig(scope);
  const { config, paths } = loaded;
  const registry = createProviderRegistry(config, {
    env: providerEnv(loaded),
    ...(options.oauthMethods === undefined ? {} : { oauthMethods: options.oauthMethods }),
  });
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

  const signIn = await startSignIn(provider, method, paths.userOAuthDir);
  if (!signIn.listening && !io.interactive) {
    signIn.cancel();
    throw new AgentError(
      "config/not-signed-in",
      `Port ${String(signIn.port)} is taken and there is no terminal to paste the answer into.`,
    );
  }

  writeLine(io.err, `Open this page to sign in:\n\n  ${signIn.url}\n`);
  (options.openBrowser ?? openBrowser)(signIn.url);

  if (io.interactive) {
    const question = signIn.listening
      ? "Waiting for the browser… or paste the address it ended up on: "
      : `Port ${String(signIn.port)} is taken. Paste the address the browser ended up on: `;
    void io
      .readLine(question)
      .then((line) => {
        if (line !== undefined && line.trim() !== "") signIn.paste(line);
      })
      .catch(() => undefined);
  }
  await signIn.done;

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

  const { paths } = loadHostConfig(scope);
  const store = fileCredentialStore(paths.userOAuthDir);
  if ((await store.read(provider)) === undefined) return `${provider} is not signed in.`;

  await store.delete(provider);
  return `Signed out of ${provider}.`;
}
