import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { isAgentError } from "@wraith-ai/core";
import { openWorkspace, type Workspace } from "../src/assemble";
import { storeKey } from "../src/credentials";
import { fileCredentialStore } from "../src/oauth-store";
import { providerStatus } from "../src/provider-status";

/**
 * Which providers can answer, and that a key stored while the process runs
 * counts (§5.9.1).
 *
 * The provider needing a key is called `router`, not `openrouter`, on purpose:
 * its variable is then `ROUTER_API_KEY`, which nobody's shell or `.env` sets.
 * Named `openrouter`, these would pass or fail by what the person running them
 * has exported.
 */

let dir: string;
let home: string;
const previousHome = process.env.WRAITH_HOME;

function configure(providers: Record<string, unknown>): void {
  writeFileSync(
    join(dir, ".wraith", "config.json"),
    JSON.stringify({ providers, capabilities: { source: "off" } }),
    "utf8",
  );
}

const open = (): Promise<Workspace> => openWorkspace({ cwd: dir, project: "trusted" });

const status = (workspace: Workspace) =>
  providerStatus(workspace.config, workspace.registry, fileCredentialStore(workspace.paths.userOAuthDir));

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "wraith-status-"));
  home = mkdtempSync(join(tmpdir(), "wraith-status-home-"));
  mkdirSync(join(dir, ".wraith"), { recursive: true });
  process.env.WRAITH_HOME = home;
});

afterEach(() => {
  if (previousHome === undefined) delete process.env.WRAITH_HOME;
  else process.env.WRAITH_HOME = previousHome;
  rmSync(dir, { recursive: true, force: true });
  rmSync(home, { recursive: true, force: true });
});

describe("provider status", () => {
  test("a provider that needs a key and has none is not ready; a local endpoint is", async () => {
    configure({
      router: { type: "openrouter" },
      local: { type: "openai-compatible", baseURL: "http://127.0.0.1:1/v1" },
    });
    const providers = await status(await open());

    expect(providers.find((provider) => provider.name === "router")).toMatchObject({
      ready: false,
      signsIn: false,
      configured: true,
    });
    // Nothing here lists types: the factory was asked, and this one needs no key.
    expect(providers.find((provider) => provider.name === "local")?.ready).toBe(true);
  });

  test("a sign-in is ready once its token is on disk", async () => {
    configure({ codex: { type: "openai-codex" } });
    const workspace = await open();

    expect((await status(workspace))[0]).toMatchObject({ name: "codex", signsIn: true, ready: false });

    await fileCredentialStore(workspace.paths.userOAuthDir).modify("codex", async () => ({
      access: "access-token",
      refresh: "refresh-token",
      expires: Date.now() + 3_600_000,
    }));

    expect((await status(workspace))[0]?.ready).toBe(true);
  });

  test("a sign-in nobody added yet is offered, once", async () => {
    configure({ router: { type: "openrouter" } });
    expect((await status(await open())).at(-1)).toEqual({
      name: "codex",
      type: "openai-codex",
      signsIn: true,
      ready: false,
      configured: false,
    });

    // Already there under another name: offering it again would add a twin.
    configure({ work: { type: "openai-codex" } });
    expect((await status(await open())).map((provider) => provider.name)).toEqual(["work"]);
  });

  /** What a start asks: the model's own provider, and nothing that loads the others. */
  test("asked about one provider, it answers for that one and offers nothing", async () => {
    configure({ router: { type: "openrouter" }, work: { type: "openai-codex" } });
    const workspace = await open();

    const answer = await providerStatus(
      workspace.config,
      workspace.registry,
      fileCredentialStore(workspace.paths.userOAuthDir),
      "work",
    );

    expect(answer).toEqual([
      { name: "work", type: "openai-codex", signsIn: true, ready: false, configured: true },
    ]);
  });
});

/**
 * The registry reads its keys when it is made, so a key stored afterwards used
 * to reach nothing until the process was started again — which is what
 * "takes effect the next time wraith starts" was admitting.
 */
describe("a key stored while the process runs", () => {
  test("reaches the registry on reload, and not before", async () => {
    configure({ router: { type: "openrouter" } });
    const workspace = await open();
    const before = workspace.registry;

    await storeKey(workspace.paths.userCredentials, "router", "sk-stored-later");

    // The registry made at start still has none: this is the old behaviour.
    const refusal = await before.resolve("router:any").catch((error: unknown) => error);
    expect(isAgentError(refusal) && refusal.code).toBe("config/missing-api-key");

    workspace.reload();

    expect(workspace.registry).not.toBe(before);
    expect(workspace.registry.keyOrigin("router").source).toBe("config");
    expect((await workspace.registry.resolve("router:any")).providerName).toBe("router");
    expect((await status(workspace))[0]?.ready).toBe(true);
  });
});
