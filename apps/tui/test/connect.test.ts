import { describe, expect, test } from "bun:test";
import { AgentError } from "@wraith-ai/core";
import { plainTheme } from "@wraith-ai/ui-kit";
import { createController, type Controller } from "../src/controller";
import type { ModelOption, ProviderStatus, SignInHandle } from "../src/deps";
import { fakeDeps } from "./fake-deps";

/**
 * Getting from "nothing is connected" to a conversation without leaving the
 * front end (§5.9.1).
 *
 * What these hold is the *road*, end to end: each step used to exist and stop —
 * a model picked and an error about a key, a key stored and a line about the
 * next start. So every test here ends on what comes after the step, not on the
 * step having happened.
 */

const OPTIONS = { theme: plainTheme };
const SECRET = "sk-test-0123456789";

async function until(predicate: () => boolean, what: string): Promise<void> {
  for (let attempt = 0; attempt < 500; attempt += 1) {
    if (predicate()) return;
    await new Promise((resolve) => setTimeout(resolve, 2));
  }
  throw new Error(`timed out waiting for ${what}`);
}

const transcript = (controller: Controller): string =>
  controller.store
    .get()
    .transcript.map((line) => line.text)
    .join("\n");

const overlay = (controller: Controller) => controller.store.get().overlay;

function take(controller: Controller, label: string): void {
  const rows = overlay(controller)?.rows ?? [];
  const index = rows.findIndex((row) => row.label === label);
  expect(index).toBeGreaterThanOrEqual(0);
  controller.acceptOverlay(index);
}

function fill(controller: Controller, value: string): void {
  controller.typeEntry(value);
  controller.acceptEntry();
}

const unconfigured = new AgentError("model/not-configured", "No model selected.");

const openrouter: ProviderStatus = {
  name: "openrouter",
  type: "openrouter",
  signsIn: false,
  ready: false,
  configured: true,
};
/** Offered, not configured: what a fresh install has for a sign-in nobody added. */
const codex: ProviderStatus = {
  name: "codex",
  type: "openai-codex",
  signsIn: true,
  ready: false,
  configured: false,
};

const catalog: readonly ModelOption[] = [
  { ref: "openrouter:vendor/one", name: "One" },
  { ref: "codex:gpt-test", name: "Test" },
];

/** A sign-in the test finishes, pastes into, or fails by hand. */
function fakeSignIn() {
  let finish: () => void = () => undefined;
  let fail: (error: unknown) => void = () => undefined;
  const done = new Promise<void>((resolve, reject) => {
    finish = resolve;
    fail = reject;
  });
  done.catch(() => undefined);

  const pasted: string[] = [];
  const asked: string[] = [];
  let cancelled = false;

  const handle: SignInHandle = {
    url: "https://auth.example.test/authorize?state=s",
    listening: true,
    done,
    paste: (address) => {
      pasted.push(address);
      finish();
    },
    cancel: () => {
      cancelled = true;
      fail(new AgentError("config/not-signed-in", "Signing in was cancelled."));
    },
  };

  return {
    signIn: async (provider: string) => {
      asked.push(provider);
      return handle;
    },
    finish: () => finish(),
    fail: (error: unknown) => fail(error),
    pasted,
    asked,
    wasCancelled: () => cancelled,
  };
}

describe("a start with no model", () => {
  test("with nothing connected it opens the provider list, not the model list", async () => {
    const browser = fakeSignIn();
    const workspace = await fakeDeps({
      defaultFails: unconfigured,
      providers: [openrouter, codex],
      signIn: browser.signIn,
      models: catalog,
    });
    const controller = await createController(workspace.deps, OPTIONS);

    expect(overlay(controller)?.kind).toBe("providers");
    expect(overlay(controller)?.title).toContain("connect a provider");
    expect(overlay(controller)?.rows.map((row) => row.label)).toEqual([
      "openrouter",
      "codex",
      "add a provider…",
    ]);
    // Each row says how it connects, so the list answers "what do I need".
    expect(overlay(controller)?.rows[0]?.hint).toContain("needs an API key");
    expect(overlay(controller)?.rows[1]?.hint).toContain("sign in with the browser");
    expect(transcript(controller)).toContain("no provider is connected yet");
    await controller.close();
  });

  test("with one provider connected it goes straight to the models", async () => {
    const workspace = await fakeDeps({
      defaultFails: unconfigured,
      providers: [openrouter, { ...codex, ready: true, configured: true }],
      models: catalog,
    });
    const controller = await createController(workspace.deps, OPTIONS);

    expect(overlay(controller)?.kind).toBe("models");
    expect(controller.store.get().draft).toBe("/model ");
    await controller.close();
  });
});

/**
 * Found by the owner of the repository, not by a test: with a default model in
 * place and its sign-in gone, the start drew an ordinary prompt and the first
 * message came back `config/not-signed-in`. A build proves nothing about a
 * sign-in — the token is read when a request is made — so "there is a model"
 * was never the same question as "something can answer". The fake's provider
 * is called `stub`, hence the name below.
 */
describe("a start with a model nobody is signed in behind", () => {
  const signedOut: ProviderStatus = {
    name: "stub",
    type: "openai-codex",
    signsIn: true,
    ready: false,
    configured: true,
  };

  test("opens the provider list instead of leaving it to the first prompt", async () => {
    const browser = fakeSignIn();
    const workspace = await fakeDeps({ providers: [openrouter, signedOut], signIn: browser.signIn });
    const controller = await createController(workspace.deps, OPTIONS);

    expect(workspace.builds).toHaveLength(1);
    expect(overlay(controller)?.kind).toBe("providers");
    expect(transcript(controller)).toContain("stub is not signed in");

    // Signed in, the model already in use is the answer: no second list to get through.
    take(controller, "stub");
    await until(() => controller.store.get().entry !== undefined, "the paste field");
    browser.finish();
    await until(() => transcript(controller).includes("stub is connected"), "the way back");

    expect(controller.store.get().entry).toBeUndefined();
    expect(controller.store.get().draft).toBe("");
    expect(overlay(controller)).toBeUndefined();
    await controller.close();
  });

  test("a provider that can answer opens nothing", async () => {
    const workspace = await fakeDeps({ providers: [{ ...signedOut, ready: true }] });
    const controller = await createController(workspace.deps, OPTIONS);

    expect(overlay(controller)).toBeUndefined();
    expect(transcript(controller)).not.toContain("not signed in");
    await controller.close();
  });

  /** The same thing later: a sign-in revoked mid-session is found by a request. */
  test("a turn refused for want of a sign-in says where to sign in", async () => {
    const browser = fakeSignIn();
    const workspace = await fakeDeps({
      signIn: browser.signIn,
      turnFails: new AgentError("config/not-signed-in", 'Provider "stub" is not signed in.'),
    });
    const controller = await createController(workspace.deps, OPTIONS);

    controller.submit("hello");
    await until(() => transcript(controller).includes("is not signed in"), "the refusal");
    await until(() => controller.store.get().status === "idle", "the turn to end");

    expect(transcript(controller)).toContain("/provider signs in from here");
    await controller.close();
  });

  /** Which command fixes an error is the host's to say; this side only shows it (§5.15). */
  test("an error is shown with the host's advice after it", async () => {
    const workspace = await fakeDeps({
      turnFails: new AgentError("config/not-signed-in", 'Provider "stub" is not signed in.', {
        details: { provider: "stub" },
      }),
      hint: (error) => `Run "app login ${String(error.details["provider"])}".`,
    });
    const controller = await createController(workspace.deps, OPTIONS);

    controller.submit("hello");
    await until(() => transcript(controller).includes("is not signed in"), "the refusal");
    await until(() => controller.store.get().status === "idle", "the turn to end");

    expect(transcript(controller)).toContain('is not signed in. Run "app login stub".');
    await controller.close();
  });
});

describe("connecting with a key", () => {
  test("the key leads to that provider's models, and a pick there is kept", async () => {
    const workspace = await fakeDeps({
      defaultFails: unconfigured,
      providers: [openrouter, codex],
      models: catalog,
    });
    const controller = await createController(workspace.deps, OPTIONS);

    take(controller, "openrouter");
    await until(() => controller.store.get().entry !== undefined, "the key field");
    expect(controller.store.get().entry?.secret).toBe(true);
    fill(controller, SECRET);

    await until(() => overlay(controller)?.kind === "models", "the model list");
    expect(workspace.keys).toEqual([{ provider: "openrouter", key: SECRET }]);
    expect(controller.store.get().draft).toBe("/model openrouter:");
    expect(overlay(controller)?.rows[0]?.value).toBe("openrouter:vendor/one");
    // No line about a restart: what was written is in force already.
    expect(transcript(controller)).not.toContain("next time");
    expect(transcript(controller)).not.toContain(SECRET);

    controller.acceptOrSubmit();
    await until(() => workspace.saved.length === 1, "the default to be written");
    expect(workspace.builds[0]?.model).toBe("openrouter:vendor/one");
    expect(workspace.saved[0]).toEqual({
      path: "defaultModel",
      value: "openrouter:vendor/one",
      layer: "user",
    });
    await controller.close();
  });

  /**
   * The list offers every configured provider's models, so one without a key
   * can be picked. That used to be an error and a second try; now the pick
   * waits on the key and finishes itself.
   */
  test("a model picked from a provider with no key asks for the key, then finishes the pick", async () => {
    const workspace = await fakeDeps({ keyless: ["openrouter"] });
    const controller = await createController(workspace.deps, OPTIONS);

    controller.submit("/model openrouter:vendor/one");
    await until(() => controller.store.get().entry !== undefined, "the key field");

    expect(controller.store.get().entry?.title).toBe("key for openrouter");
    expect(transcript(controller)).toContain("openrouter has no API key yet");
    expect(workspace.saved).toEqual([]);

    fill(controller, SECRET);
    await until(() => workspace.saved.length === 1, "the pick to finish");

    expect(workspace.builds.at(-1)?.model).toBe("openrouter:vendor/one");
    expect(workspace.saved[0]).toMatchObject({ path: "defaultModel", value: "openrouter:vendor/one" });
    await controller.close();
  });

  test("a default model whose provider has no key starts by asking for it", async () => {
    const workspace = await fakeDeps({
      defaultFails: new AgentError("config/missing-api-key", 'Provider "main" has no API key.', {
        details: { provider: "main" },
      }),
    });
    const controller = await createController(workspace.deps, OPTIONS);

    expect(controller.store.get().entry?.title).toBe("key for main");
    expect(workspace.builds).toHaveLength(0);

    fill(controller, SECRET);
    await until(() => transcript(controller).includes("model → "), "the first build");

    expect(workspace.builds).toHaveLength(1);
    expect(workspace.keys).toEqual([{ provider: "main", key: SECRET }]);
    await controller.close();
  });
});

describe("connecting with a sign-in", () => {
  const start = async (browser: ReturnType<typeof fakeSignIn>) => {
    const workspace = await fakeDeps({
      defaultFails: unconfigured,
      providers: [openrouter, codex],
      signIn: browser.signIn,
      models: catalog,
    });
    const controller = await createController(workspace.deps, OPTIONS);
    take(controller, "codex");
    await until(() => controller.store.get().entry !== undefined, "the paste field");
    return { workspace, controller };
  };

  test("the browser coming back opens that provider's models", async () => {
    const browser = fakeSignIn();
    const { controller } = await start(browser);

    expect(browser.asked).toEqual(["codex"]);
    // The address is on screen for a browser that did not open by itself.
    expect(transcript(controller)).toContain("https://auth.example.test/authorize?state=s");
    expect(controller.store.get().entry?.label).toContain("waiting for the browser");

    browser.finish();
    await until(() => transcript(controller).includes("signed in to codex"), "the sign-in");

    expect(controller.store.get().entry).toBeUndefined();
    expect(controller.store.get().draft).toBe("/model codex:");
    expect(overlay(controller)?.rows[0]?.value).toBe("codex:gpt-test");
    await controller.close();
  });

  test("an address pasted into the field finishes it the same way", async () => {
    const browser = fakeSignIn();
    const { controller } = await start(browser);

    fill(controller, "http://localhost:1455/auth/callback?code=abc&state=s");
    await until(() => transcript(controller).includes("signed in to codex"), "the sign-in");

    expect(browser.pasted).toEqual(["http://localhost:1455/auth/callback?code=abc&state=s"]);
    expect(controller.store.get().draft).toBe("/model codex:");
    await controller.close();
  });

  /** A listener left on the port would refuse the next attempt. */
  test("Esc stops the sign-in, not just the field", async () => {
    const browser = fakeSignIn();
    const { controller } = await start(browser);

    controller.cancelEntry();
    await until(() => browser.wasCancelled(), "the sign-in to be stopped");
    await new Promise((resolve) => setTimeout(resolve, 10));

    expect(controller.store.get().entry).toBeUndefined();
    expect(transcript(controller)).toContain("cancelled");
    // Somebody who pressed Esc does not need to be told it failed.
    expect(transcript(controller)).not.toContain("config/not-signed-in");
    expect(transcript(controller)).not.toContain("signed in to codex");
    await controller.close();
  });

  test("one that fails says why and takes the field away", async () => {
    const browser = fakeSignIn();
    const { controller } = await start(browser);

    browser.fail(new AgentError("config/not-signed-in", "Timed out waiting for the browser."));
    await until(() => transcript(controller).includes("Timed out"), "the failure");

    expect(controller.store.get().entry).toBeUndefined();
    expect(controller.store.get().draft).toBe("");
    await controller.close();
  });

  test("a host that cannot sign in here points at the terminal", async () => {
    const workspace = await fakeDeps({
      defaultFails: unconfigured,
      providers: [openrouter, codex],
    });
    const controller = await createController(workspace.deps, OPTIONS);

    expect(overlay(controller)?.rows[1]?.hint).toContain("login codex");
    take(controller, "codex");
    await until(() => transcript(controller).includes("login codex"), "the hint");

    expect(controller.store.get().entry).toBeUndefined();
    await controller.close();
  });
});
