import { describe, expect, test } from "bun:test";
import { plainTheme } from "@wraith-ai/ui-kit";
import { createController, type Controller } from "../src/controller";
import { fakeDeps } from "./fake-deps";

/**
 * `/provider` — the one screen that handles a secret (§5.14).
 *
 * Half of these assert where the key did *not* go. A key typed into the
 * composer would be in `draft`, in the prompt history `↑` walks, and in the
 * transcript that `[` prints to the terminal's scrollback and `e` hands to
 * `$EDITOR` — four places written without a secret in mind, and none of them
 * would look wrong while holding one.
 */

const OPTIONS = { theme: plainTheme };

async function until(predicate: () => boolean, what: string): Promise<void> {
  for (let attempt = 0; attempt < 500; attempt += 1) {
    if (predicate()) return;
    await new Promise((resolve) => setTimeout(resolve, 2));
  }
  throw new Error(`timed out waiting for ${what}`);
}

function overlay(controller: Controller) {
  return controller.store.get().overlay;
}

function transcript(controller: Controller): string {
  return controller.store
    .get()
    .transcript.map((line) => line.text)
    .join("\n");
}

function take(controller: Controller, label: string): void {
  const rows = overlay(controller)?.rows ?? [];
  const index = rows.findIndex((row) => row.label === label);
  expect(index).toBeGreaterThanOrEqual(0);
  controller.acceptOverlay(index);
}

/** Types a value into the open field and accepts it. */
function fill(controller: Controller, value: string): void {
  controller.typeEntry(value);
  controller.acceptEntry();
}

const SECRET = "sk-test-0123456789";

describe("the provider screen", () => {
  test("lists what the config names, plus a way to add one", async () => {
    const workspace = await fakeDeps({
      settingValues: { providers: { local: { type: "openai-compatible" } } },
    });
    const controller = await createController(workspace.deps, OPTIONS);

    controller.submit("/provider");
    await until(() => overlay(controller)?.kind === "providers", "the provider list");

    const labels = (overlay(controller)?.rows ?? []).map((row) => row.label);
    expect(labels).toEqual(["local", "add a provider…"]);

    await controller.close();
  });

  test("adding one writes the entry and the key to two different files", async () => {
    const workspace = await fakeDeps({ settingValues: { providers: {} } });
    const controller = await createController(workspace.deps, OPTIONS);

    controller.submit("/provider");
    await until(() => overlay(controller)?.kind === "providers", "the provider list");
    take(controller, "add a provider…");
    take(controller, "openai-compatible");

    await until(() => controller.store.get().entry !== undefined, "the name field");
    fill(controller, "lab");
    fill(controller, "http://127.0.0.1:11434/v1");
    fill(controller, SECRET);

    await until(() => workspace.keys.length === 1, "the key to be stored");

    // The entry is a setting; the key is not, and never travels as one.
    expect(workspace.saved).toEqual([
      { path: "providers.lab.type", value: "openai-compatible", layer: "user" },
      { path: "providers.lab.baseURL", value: "http://127.0.0.1:11434/v1", layer: "user" },
    ]);
    expect(workspace.keys).toEqual([{ provider: "lab", key: SECRET }]);

    await controller.close();
  });

  test("the key never reaches the draft, the history or the transcript", async () => {
    const workspace = await fakeDeps({ settingValues: { providers: {} } });
    const controller = await createController(workspace.deps, OPTIONS);

    controller.submit("/provider");
    await until(() => overlay(controller)?.kind === "providers", "the provider list");
    take(controller, "add a provider…");
    take(controller, "openrouter");

    await until(() => controller.store.get().entry !== undefined, "the name field");
    fill(controller, "or");

    // Mid-typing, before it is accepted: the field holds it, nothing else does.
    controller.typeEntry(SECRET);
    const typing = controller.store.get();
    expect(typing.entry?.secret).toBe(true);
    expect(typing.draft).toBe("");
    expect(typing.history).not.toContain(SECRET);

    controller.acceptEntry();
    await until(() => workspace.keys.length === 1, "the key to be stored");

    const after = controller.store.get();
    expect(after.entry).toBeUndefined();
    // The line is now the search for the new provider's models, and still no key.
    expect(after.draft).not.toContain(SECRET);
    expect(after.history).not.toContain(SECRET);
    expect(transcript(controller)).not.toContain(SECRET);

    await controller.close();
  });

  test("openrouter is not asked for a base URL", async () => {
    const workspace = await fakeDeps({ settingValues: { providers: {} } });
    const controller = await createController(workspace.deps, OPTIONS);

    controller.submit("/provider");
    await until(() => overlay(controller)?.kind === "providers", "the provider list");
    take(controller, "add a provider…");
    take(controller, "openrouter");

    await until(() => controller.store.get().entry !== undefined, "the name field");
    fill(controller, "or");

    expect(controller.store.get().entry?.secret).toBe(true);

    await controller.close();
  });

  test("the key may be skipped, and then nothing is stored for it", async () => {
    const workspace = await fakeDeps({ settingValues: { providers: {} } });
    const controller = await createController(workspace.deps, OPTIONS);

    controller.submit("/provider");
    await until(() => overlay(controller)?.kind === "providers", "the provider list");
    take(controller, "add a provider…");
    take(controller, "openrouter");

    await until(() => controller.store.get().entry !== undefined, "the name field");
    fill(controller, "or");
    fill(controller, "");

    await until(() => workspace.saved.length === 1, "the entry to be written");
    expect(workspace.keys).toEqual([]);
    // Written and in force: the next thing on screen is that provider's models,
    // not a line about the next start (§5.9.1).
    await until(() => controller.store.get().draft === "/model or:", "the model search");
    expect(transcript(controller)).not.toContain("next time");

    await controller.close();
  });

  test("a required field refuses to advance while it is empty", async () => {
    const workspace = await fakeDeps({ settingValues: { providers: {} } });
    const controller = await createController(workspace.deps, OPTIONS);

    controller.submit("/provider");
    await until(() => overlay(controller)?.kind === "providers", "the provider list");
    take(controller, "add a provider…");
    take(controller, "openrouter");

    await until(() => controller.store.get().entry !== undefined, "the name field");
    fill(controller, "   ");

    // Still on the name, because a provider with no name is not a provider.
    expect(controller.store.get().entry?.label).toBe("call it:");

    await controller.close();
  });

  test("Esc leaves without writing anything", async () => {
    const workspace = await fakeDeps({
      settingValues: { providers: { local: { type: "openai-compatible" } } },
    });
    const controller = await createController(workspace.deps, OPTIONS);

    controller.submit("/provider");
    await until(() => overlay(controller)?.kind === "providers", "the provider list");
    take(controller, "local");

    await until(() => controller.store.get().entry !== undefined, "the key field");
    controller.typeEntry(SECRET);
    controller.cancelEntry();

    expect(controller.store.get().entry).toBeUndefined();
    expect(workspace.keys).toEqual([]);
    expect(transcript(controller)).toContain("nothing was written");
    expect(transcript(controller)).not.toContain(SECRET);

    await controller.close();
  });
});
