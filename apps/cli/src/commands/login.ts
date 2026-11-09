import { spawn } from "node:child_process";
import {
  AgentError,
  APP_NAME,
  builtinOAuthMethods,
  fileCredentialStore,
  registryFromConfig,
  type OAuthMethodLoader,
  type SignIn,
} from "@wraith-ai/core";
import { loadHostConfig, setHostConfigValue } from "../host-config";
import { type CliIO, writeLine } from "../io";
import { providerEnv, type Scope } from "../trust";

/**
 * Signs in with a subscription. The result is a token that rotates, not a key
 * the user already has.
 *
 * The protocol and the port are the core's; this file owns the browser and the
 * paste.
 */

/** Short names that stand for a sign-in type, so `login codex` works on a fresh install. */
export const SIGN_IN_ALIASES: Record<string, string> = { codex: "openai-codex" };

export interface LoginOptions {
  /** Replaced in tests, which have no browser to open. */
  openBrowser?: (url: string) => void;
  /** Replaced in tests, which must not talk to a real sign-in server. */
  oauthMethods?: Record<string, OAuthMethodLoader>;
  /** For telling an SSH session or a machine without a display; the process's own by default. */
  env?: Readonly<Record<string, string | undefined>>;
}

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
  }
}

/**
 * Why a browser started here would not reach the person, if it would not:
 * over SSH it opens on the remote machine, and Linux without a display has
 * nowhere to show it.
 */
export function noBrowserHere(env: Readonly<Record<string, string | undefined>>, platform: NodeJS.Platform): string | undefined {
  if ((env["SSH_CONNECTION"] ?? "") !== "" || (env["SSH_TTY"] ?? "") !== "") return "this is an SSH session";
  if (platform === "linux" && (env["DISPLAY"] ?? "") === "" && (env["WAYLAND_DISPLAY"] ?? "") === "") {
    return "there is no display";
  }
  return undefined;
}

/** "Port 1455", as the page's own address names where the browser comes back. */
function callbackPortOf(url: string): string {
  const redirect = new URL(url).searchParams.get("redirect_uri");
  const port = redirect !== null && URL.canParse(redirect) ? new URL(redirect).port : "";
  return port === "" ? "The callback port" : `Port ${port}`;
}

/**
 * Prints the page and opens it here unless nobody here could see it. Refuses
 * when nothing listens for the browser and there is nobody to paste.
 */
export function showSignIn(
  signIn: SignIn<unknown>,
  io: CliIO,
  options: { noBrowser?: string | undefined; openBrowser?: ((url: string) => void) | undefined },
): void {
  if (!signIn.listening && !io.interactive) {
    signIn.cancel();
    throw new AgentError(
      "config/not-signed-in",
      `${callbackPortOf(signIn.url)} is taken and there is no terminal to paste the answer into.`,
    );
  }
  writeLine(io.err, `Open this page to sign in:\n\n  ${signIn.url}\n`);
  if (options.noBrowser === undefined) (options.openBrowser ?? openBrowser)(signIn.url);
  else writeLine(io.err, `No browser was opened here: ${options.noBrowser}. Open the address on any machine.`);

  if (!io.interactive) return;
  const question =
    !signIn.listening
      ? `${callbackPortOf(signIn.url)} is taken. Paste the address the browser ended up on: `
      : options.noBrowser !== undefined
        ? "Paste the address the browser ended up on: "
        : "Waiting for the browser… or paste the address it ended up on: ";
  void pasteUntilDone(io, signIn, question);
}

/** Asks again after a wrong address: the sign-in keeps waiting for the right one. */
async function pasteUntilDone(io: CliIO, signIn: SignIn<unknown>, question: string): Promise<void> {
  let over = false;
  const ended = (): void => {
    over = true;
  };
  signIn.done.then(ended, ended);
  while (!over) {
    const line = await io.readLine(question).catch(() => undefined);
    // End of input: only the browser can finish it now.
    if (over || line === undefined) return;
    if (line.trim() === "") continue;
    try {
      await signIn.complete(line);
      return;
    } catch (error) {
      if (!over) writeLine(io.err, error instanceof Error ? error.message : String(error));
    }
  }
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
  const registry = registryFromConfig(config, {
    env: providerEnv(loaded),
    credentials: fileCredentialStore(paths.userOAuthDir),
    ...(options.oauthMethods === undefined ? {} : { oauthMethods: options.oauthMethods }),
  });
  const signIns = registry.providerNames().filter((name) => registry.keyOrigin(name).source === "sign-in");

  if (provider === undefined || provider === "") {
    return signIns.length === 0
      ? `No configured provider signs in. Add one under "providers", for example "codex": { "type": "openai-codex" }.`
      : `Usage: ${APP_NAME} login <provider>\nProviders that sign in: ${signIns.join(", ")}`;
  }

  if ((await registry.oauthMethod(provider)) === undefined) {
    return `"${provider}" takes an API key, not a sign-in. Run "${APP_NAME} key set ${provider}".`;
  }

  const signIn = await registry.signIn(provider);
  showSignIn(signIn, io, {
    noBrowser: noBrowserHere(options.env ?? process.env, process.platform),
    openBrowser: options.openBrowser,
  });
  await signIn.done;

  notes.push(`Signed in to ${provider}. The sign-in is kept in ${paths.userOAuthDir}.`);
  // A hint rather than a change: which model to run by default is not this command's call.
  if (config.defaultModel === undefined) {
    // `--user`: without it, run inside a repository, the default would be that
    // repository's alone.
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
