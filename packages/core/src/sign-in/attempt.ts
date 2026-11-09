import type { AgentError } from "../errors";
import { listenOnLoopback, type Loopback } from "./loopback";

/** Long enough for a password manager and a second factor, short enough that a forgotten one ends. */
export const SIGN_IN_TIMEOUT_MS = 10 * 60_000;

/**
 * One browser sign-in under way, the same for every kind of server.
 *
 * The answer reaches it two ways: the browser comes back to a port on this
 * machine, or the host passes on an address — one a person pasted, or one its
 * own callback route received. Both go through the same checks.
 */
export interface SignIn<T> {
  /** The page to open in a browser. Opening it is the host's: only it knows where the person is. */
  url: string;
  /** The `state` the answer carries, for a host that routes several sign-ins through one address. */
  state: string;
  /** False when nothing listens for the browser: only `complete` can finish it. */
  listening: boolean;
  /** Settles once the sign-in is stored and usable; fails with why it was not. */
  done: Promise<T>;
  /**
   * The address the browser ended up on, whole or as the path a route received.
   * A wrong address fails this call and the sign-in keeps waiting; a refusal
   * from the server ends the sign-in.
   */
  complete(address: string): Promise<void>;
  cancel(): void;
}

export interface SignInOptions<T> {
  /** A port to listen on (0 for any), and whether any port will do when it is taken; or the host's own address. */
  redirect: { port: number; anyPortIfTaken: boolean; path: string } | { url: string };
  /** Builds the authorization page for this redirect URI. */
  prepare(redirectUrl: string): Promise<{ url: string; state: string }>;
  /** Exchanges the code; a failure ends the sign-in. */
  finish(code: string, iss: string | undefined): Promise<T>;
  /** Every error this sign-in reports, so each kind of server keeps its own code. */
  failure(message: string, cause?: unknown): AgentError;
  timeoutMs: number;
  /** What the page the browser lands on calls the application. */
  appName: string;
  /** Takes a pasted query string or a bare code too, for a server whose page shows only that. */
  acceptsBareCode?: boolean;
}

const LOOPBACK = new Set(["localhost", "127.0.0.1", "[::1]"]);

/** A browser told `localhost` and a listener on 127.0.0.1 are the same place. */
function sameHost(a: string, b: string): boolean {
  return a === b || (LOOPBACK.has(a) && LOOPBACK.has(b));
}

export async function openSignIn<T>(options: SignInOptions<T>): Promise<SignIn<T>> {
  const { redirect, failure } = options;
  let loopback: Loopback | undefined;
  let redirectUrl: string;

  if ("url" in redirect) {
    redirectUrl = redirect.url;
  } else {
    loopback = await listenOnLoopback(redirect.port, redirect.path, options.appName);
    if (loopback === undefined && redirect.anyPortIfTaken && redirect.port !== 0) {
      loopback = await listenOnLoopback(0, redirect.path, options.appName);
    }
    if (loopback === undefined && redirect.port === 0) {
      throw failure("Could not listen on 127.0.0.1 for the browser to come back.");
    }
    redirectUrl = loopback?.redirectUrl ?? `http://127.0.0.1:${String(redirect.port)}${redirect.path}`;
  }

  let prepared: { url: string; state: string };
  try {
    prepared = await options.prepare(redirectUrl);
  } catch (error) {
    loopback?.close();
    throw error;
  }

  let resolveDone: (value: T) => void = () => undefined;
  let rejectDone: (error: AgentError) => void = () => undefined;
  const done = new Promise<T>((resolve, reject) => {
    resolveDone = resolve;
    rejectDone = reject;
  });
  // Whoever awaits `done` still sees the failure; this only keeps one nobody awaits from counting as unhandled.
  done.catch(() => undefined);

  let finished = false;
  let exchanging = false;
  const end = (): void => {
    finished = true;
    clearTimeout(timer);
    loopback?.close();
  };
  const fail = (error: AgentError): AgentError => {
    if (!finished) {
      end();
      rejectDone(error);
    }
    return error;
  };
  // The server held as long as the sign-in is open; the timer must not hold a process by itself.
  const timer = setTimeout(() => fail(failure("Timed out waiting for the browser.")), options.timeoutMs);
  timer.unref?.();

  const expected = new URL(redirectUrl);
  const answerIn = (text: string): URLSearchParams => {
    if (text.startsWith("/") || URL.canParse(text)) {
      const url = new URL(text, expected);
      if (
        url.protocol !== expected.protocol ||
        url.port !== expected.port ||
        url.pathname !== expected.pathname ||
        !sameHost(url.hostname, expected.hostname)
      ) {
        throw failure(`This address is not where the sign-in returns to (${expected.origin}${expected.pathname}).`);
      }
      return url.searchParams;
    }
    if (options.acceptsBareCode === true && text.includes("=")) return new URLSearchParams(text.replace(/^\?/, ""));
    if (options.acceptsBareCode === true && text !== "") return new URLSearchParams({ code: text });
    throw failure("Paste the whole address from the browser's address bar.");
  };

  const complete = async (address: string): Promise<void> => {
    if (finished) throw failure("This sign-in has already ended.");
    const answer = answerIn(address.trim());
    const refused = answer.get("error_description") ?? answer.get("error");
    if (refused !== null) throw fail(failure(`The server refused the sign-in: ${refused}`));
    const state = answer.get("state");
    // A bare code carries no state; where one is taken, that is all somebody has.
    if (state === null ? options.acceptsBareCode !== true : state !== prepared.state) {
      throw failure("This address belongs to another sign-in.");
    }
    const code = answer.get("code");
    if (code === null || code === "") throw failure("The address has no authorization code.");
    if (exchanging) throw failure("The browser already came back.");

    exchanging = true;
    let value: T;
    try {
      value = await options.finish(code, answer.get("iss") ?? undefined);
    } catch (error) {
      throw fail(failure(error instanceof Error ? error.message : String(error), error));
    }
    if (!finished) {
      end();
      resolveDone(value);
    }
  };
  loopback?.onRedirect(complete);

  return {
    url: prepared.url,
    state: prepared.state,
    listening: loopback !== undefined,
    done,
    complete,
    cancel: () => {
      // An exchange already sent finishes: a code the server spent cannot be asked for again.
      if (!exchanging) fail(failure("Signing in was cancelled."));
    },
  };
}
