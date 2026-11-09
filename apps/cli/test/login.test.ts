import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { configSchema, fileCredentialStore, isAgentError, registryFromConfig, type OAuthMethod } from "@wraith-ai/core";
import { login as signIn, logout as signOut, noBrowserHere } from "../src/commands/login";
import { type CliIO, captureIO } from "../src/io";

/**
 * `login` owns the browser and the paste; the protocol and the port are the
 * core's and are covered there. A stub method stands in for auth.openai.com,
 * and a `fetch` to the callback port stands in for the browser coming back.
 */

let home: string;
const previousHome = process.env.WRAITH_HOME;

const scope = () => ({ cwd: home, project: "untrusted" as const });

async function freePort(): Promise<number> {
  const probe = Bun.serve({ port: 0, fetch: () => new Response() });
  const port = probe.port ?? 0;
  await probe.stop(true);
  return port;
}

function stubMethod(port: number): OAuthMethod & { answers: string[] } {
  const answers: string[] = [];
  return {
    answers,
    begin: async () => ({
      url: "https://auth.example.test/authorize?state=s",
      redirect: { port, path: "/auth/callback" },
      complete: async (redirected) => {
        answers.push(redirected);
        return { access: "access-token", refresh: "refresh-token", expires: Date.now() + 3_600_000 };
      },
    }),
    refresh: async (current) => current,
  };
}

// A display and no SSH, so the stub browser is asked to open the page wherever the test runs.
const login = (provider: string | undefined, io: CliIO, method: OAuthMethod, openBrowser: (url: string) => void) =>
  signIn(provider, io, scope(), { openBrowser, oauthMethods: { "openai-codex": async () => method }, env: { DISPLAY: ":0" } });

beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), "wraith-login-"));
  process.env.WRAITH_HOME = home;
  writeFileSync(
    join(home, "config.json"),
    JSON.stringify({ providers: { codex: { type: "openai-codex" }, openrouter: { type: "openrouter" } } }),
  );
});

afterEach(() => {
  rmSync(home, { recursive: true, force: true });
  if (previousHome === undefined) delete process.env.WRAITH_HOME;
  else process.env.WRAITH_HOME = previousHome;
});

describe("login", () => {
  test("the browser coming back finishes the sign-in and stores it", async () => {
    const port = await freePort();
    const method = stubMethod(port);
    const io = captureIO();

    const output = await login("codex", io, method, () => {
      void fetch(`http://127.0.0.1:${String(port)}/auth/callback?code=abc&state=s`);
    });

    expect(output).toContain("Signed in to codex");
    expect(io.stderr()).toContain("https://auth.example.test/authorize?state=s");
    expect(method.answers).toEqual(["abc"]);
    expect(JSON.parse(readFileSync(join(home, "oauth", "codex.json"), "utf8"))).toMatchObject({
      access: "access-token",
    });
  });

  test("the tokens never appear in what the command prints", async () => {
    const port = await freePort();
    const io = captureIO();
    const output = await login("codex", io, stubMethod(port), () => {
      void fetch(`http://127.0.0.1:${String(port)}/auth/callback?code=abc&state=s`);
    });

    expect(`${output}${io.stderr()}`).not.toContain("access-token");
    expect(`${output}${io.stderr()}`).not.toContain("refresh-token");
  });

  test("with the port taken, a pasted address finishes it the same way", async () => {
    const port = await freePort();
    const squatter = Bun.serve({ port, hostname: "127.0.0.1", fetch: () => new Response() });
    try {
      const method = stubMethod(port);
      const io = captureIO({
        interactive: true,
        readLine: async () => `http://localhost:${String(port)}/auth/callback?code=pasted&state=s`,
      });

      const output = await login("codex", io, method, () => undefined);

      expect(output).toContain("Signed in to codex");
      expect(method.answers).toEqual(["pasted"]);
    } finally {
      await squatter.stop(true);
    }
  });

  test("a bare code is enough when that is all the page showed, and a wrong address is asked again", async () => {
    const port = await freePort();
    const squatter = Bun.serve({ port, hostname: "127.0.0.1", fetch: () => new Response() });
    try {
      const method = stubMethod(port);
      const pasted = [`http://localhost:${String(port)}/auth/callback?code=old&state=other`, "bare-code"];
      const io = captureIO({ interactive: true, readLine: async () => pasted.shift() });

      const output = await login("codex", io, method, () => undefined);

      expect(output).toContain("Signed in to codex");
      expect(io.stderr()).toContain("belongs to another sign-in");
      expect(method.answers).toEqual(["bare-code"]);
    } finally {
      await squatter.stop(true);
    }
  });

  test("with the port taken and nobody to paste, it says so instead of hanging", async () => {
    const port = await freePort();
    const squatter = Bun.serve({ port, hostname: "127.0.0.1", fetch: () => new Response() });
    try {
      const error = await login("codex", captureIO(), stubMethod(port), () => undefined).catch((e: unknown) => e);
      expect(isAgentError(error) && error.code).toBe("config/not-signed-in");
    } finally {
      await squatter.stop(true);
    }
  });

  test("a request that is not the answer is ignored, not taken as one", async () => {
    const port = await freePort();
    const method = stubMethod(port);

    await login("codex", captureIO(), method, () => {
      void (async () => {
        await fetch(`http://127.0.0.1:${String(port)}/favicon.ico`);
        await fetch(`http://127.0.0.1:${String(port)}/auth/callback?code=real&state=s`);
      })();
    });

    expect(method.answers).toEqual(["real"]);
  });

  /** The chat's provider screen cancels with `Esc`; a listener left behind would refuse the next try. */
  test("a cancelled sign-in stores nothing and frees the port", async () => {
    const port = await freePort();
    const oauthDir = join(home, "oauth");
    const registry = registryFromConfig(configSchema.parse({ providers: { codex: { type: "openai-codex" } } }), {
      credentials: fileCredentialStore(oauthDir),
      oauthMethods: { "openai-codex": async () => stubMethod(port) },
    });

    const first = await registry.signIn("codex");
    expect(first.listening).toBe(true);
    first.cancel();

    const error = await first.done.catch((e: unknown) => e);
    expect(isAgentError(error) && error.code).toBe("config/not-signed-in");
    expect(existsSync(join(oauthDir, "codex.json"))).toBe(false);

    const second = await registry.signIn("codex");
    expect(second.listening).toBe(true);
    second.cancel();
    await second.done.catch(() => undefined);
  });

  test("on a fresh install, login codex adds the provider and keeps the default one", async () => {
    rmSync(join(home, "config.json"));
    const port = await freePort();

    const output = await login("codex", captureIO(), stubMethod(port), () => {
      void fetch(`http://127.0.0.1:${String(port)}/auth/callback?code=abc&state=s`);
    });

    const written = JSON.parse(readFileSync(join(home, "config.json"), "utf8")) as { providers: Record<string, unknown> };
    expect(output).toContain('Added the provider "codex" (openai-codex)');
    expect(output).toContain("Signed in to codex");
    // `--user`: a default kept in one repository leaves every other without a model.
    expect(output).toContain("config set --user defaultModel codex:<model>");
    // Without this, the first provider written would make the schema's default vanish.
    expect(written.providers).toEqual({ openrouter: { type: "openrouter" }, codex: { type: "openai-codex" } });
  });

  test("a config that already names providers only gains the new one", async () => {
    writeFileSync(join(home, "config.json"), JSON.stringify({ providers: { local: { type: "openai-compatible", baseURL: "http://x" } } }));
    const port = await freePort();

    await login("codex", captureIO(), stubMethod(port), () => {
      void fetch(`http://127.0.0.1:${String(port)}/auth/callback?code=abc&state=s`);
    });

    const written = JSON.parse(readFileSync(join(home, "config.json"), "utf8")) as { providers: Record<string, unknown> };
    expect(Object.keys(written.providers).sort()).toEqual(["codex", "local"]);
  });

  test("an already configured provider is not written again", async () => {
    const port = await freePort();
    const output = await login("codex", captureIO(), stubMethod(port), () => {
      void fetch(`http://127.0.0.1:${String(port)}/auth/callback?code=abc&state=s`);
    });
    expect(output).not.toContain("Added the provider");
  });

  test("without a provider it names the ones that sign in", async () => {
    const output = await login(undefined, captureIO(), stubMethod(0), () => undefined);
    expect(output).toContain("Providers that sign in: codex");
    expect(output).not.toContain("openrouter");
  });

  test("a provider on an API key is pointed at key set", async () => {
    const output = await login("openrouter", captureIO(), stubMethod(0), () => undefined);
    expect(output).toContain("key set openrouter");
  });
});

describe("logout", () => {
  test("forgets the sign-in", async () => {
    const port = await freePort();
    await login("codex", captureIO(), stubMethod(port), () => {
      void fetch(`http://127.0.0.1:${String(port)}/auth/callback?code=abc&state=s`);
    });

    expect(await signOut("codex", scope())).toBe("Signed out of codex.");
    expect(existsSync(join(home, "oauth", "codex.json"))).toBe(false);
  });

  test("says so when there was nothing to forget", async () => {
    expect(await signOut("codex", scope())).toBe("codex is not signed in.");
  });
});

describe("whether a browser here would reach the person", () => {
  test.each([
    ["an SSH session", { SSH_CONNECTION: "10.0.0.1 50000 10.0.0.2 22" }, "darwin", "SSH"],
    ["an SSH terminal", { SSH_TTY: "/dev/pts/1" }, "linux", "SSH"],
    ["Linux without a display", {}, "linux", "no display"],
  ] as const)("not in %s", (_, env, platform, why) => {
    expect(noBrowserHere(env, platform)).toContain(why);
  });

  test.each([
    ["Linux with X", { DISPLAY: ":0" }, "linux"],
    ["Linux with Wayland", { WAYLAND_DISPLAY: "wayland-0" }, "linux"],
    ["Windows", {}, "win32"],
    ["macOS", {}, "darwin"],
  ] as const)("yes on %s", (_, env, platform) => {
    expect(noBrowserHere(env, platform)).toBeUndefined();
  });
});
