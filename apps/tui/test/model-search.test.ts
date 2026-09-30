import { describe, expect, test } from "bun:test";
import { plainTheme } from "@wraith-ai/ui-kit";
import { createController, type Controller } from "../src/controller";
import type { ModelOption } from "../src/deps";
import { effortLevels, effortRows, modelRows } from "../src/model-choices";
import { modelCaption } from "../src/state";
import { fakeDeps } from "./fake-deps";

/**
 * `/model` as a search and `/effort` (§5.9.1). What is worth holding: what the
 * rows offer, what a chosen row does to the next build, and that a resumed
 * session carries on with what it ran on.
 */

const OPTIONS = { theme: plainTheme };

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

const catalog: readonly ModelOption[] = [
  { ref: "fast", profile: true },
  {
    ref: "openrouter:vendor/old",
    name: "Old One",
    releaseDate: "2025-01-01",
    contextLimit: 128_000,
  },
  {
    ref: "openrouter:anthropic/claude-opus-5",
    name: "Claude Opus 5",
    releaseDate: "2026-07-01",
    contextLimit: 1_000_000,
    inputPrice: 5,
    outputPrice: 25,
    efforts: ["low", "medium", "high", "xhigh", "max"],
  },
];

describe("the rows", () => {
  test("profiles first, then the catalog newest first, while nothing is typed", () => {
    expect(modelRows(catalog, "").map((row) => row.value)).toEqual([
      "fast",
      "openrouter:anthropic/claude-opus-5",
      "openrouter:vendor/old",
    ]);
  });

  test("typed, the name counts as much as the id", () => {
    expect(modelRows(catalog, "opus")[0]?.value).toBe("openrouter:anthropic/claude-opus-5");
    expect(modelRows(catalog, "Old One")[0]?.value).toBe("openrouter:vendor/old");
  });

  test("a row says what the model is: name, window, price, levels", () => {
    expect(modelRows(catalog, "opus")[0]?.hint).toBe(
      "Claude Opus 5 · 1M · $5/$25 · low/medium/high/xhigh",
    );
  });

  test("the levels offered are the catalog's that can be sent, or all of them", () => {
    expect(effortLevels(["low", "high", "max"])).toEqual(["low", "high"]);
    expect(effortLevels(undefined)).toEqual(["none", "minimal", "low", "medium", "high", "xhigh"]);
    expect(effortLevels(["max"])).toHaveLength(6);
    expect(effortRows(["low", "high"], "high", "").map((row) => row.value)).toEqual([
      "default",
      "low",
      "high",
    ]);
  });

  test("the chrome shows the effort beside the model", () => {
    expect(modelCaption({ ref: "x", id: "m", provider: "p" })).toBe("p:m");
    expect(modelCaption({ ref: "x", id: "m", provider: "p", effort: "high" })).toBe("p:m · high");
  });
});

describe("/model", () => {
  test("its argument is searched as it is typed", async () => {
    const workspace = await fakeDeps({ models: catalog });
    const controller = await createController(workspace.deps, OPTIONS);

    controller.edit({ draft: "/model opus", cursor: 11 });
    await until(() => controller.store.get().overlay !== undefined, "the search to open");

    expect(controller.store.get().overlay?.kind).toBe("models");
    expect(controller.store.get().overlay?.rows[0]?.value).toBe("openrouter:anthropic/claude-opus-5");
    await controller.close();
  });

  test("Enter takes the row, and the next Enter switches to it", async () => {
    const workspace = await fakeDeps({ models: catalog });
    const controller = await createController(workspace.deps, OPTIONS);

    controller.edit({ draft: "/model opus", cursor: 11 });
    await until(() => controller.store.get().overlay !== undefined, "the search to open");
    controller.acceptOrSubmit();
    expect(controller.store.get().draft).toBe("/model openrouter:anthropic/claude-opus-5 ");

    controller.acceptOrSubmit();
    await until(() => workspace.builds.length === 2, "the second build");
    expect(workspace.builds[1]?.model).toBe("openrouter:anthropic/claude-opus-5");
    await controller.close();
  });

  test("Ctrl+S writes the default where `config set` would, and switches", async () => {
    const workspace = await fakeDeps({ models: catalog });
    const controller = await createController(workspace.deps, OPTIONS);

    controller.edit({ draft: "/model opus", cursor: 11 });
    await until(() => controller.store.get().overlay !== undefined, "the search to open");
    controller.saveDefaultModel();

    await until(() => workspace.builds.length === 2, "the switch");
    expect(workspace.saved).toEqual([
      { path: "defaultModel", value: "openrouter:anthropic/claude-opus-5", layer: "project" },
    ]);
    expect(controller.store.get().draft).toBe("");
    expect(transcript(controller)).toContain("defaultModel → openrouter:anthropic/claude-opus-5");
    expect(transcript(controller)).not.toContain("this session only");
    await controller.close();
  });

  test("Ctrl+G writes the default to the user's file, and the search says a project's own wins", async () => {
    const workspace = await fakeDeps({ models: catalog });
    const controller = await createController(workspace.deps, OPTIONS);

    controller.edit({ draft: "/model opus", cursor: 11 });
    await until(() => controller.store.get().overlay !== undefined, "the search to open");
    // Nothing detects a project that sets its own default; the search says so instead.
    expect(controller.store.get().overlay?.title).toContain("a project's own wins");
    controller.saveDefaultModel("user");

    await until(() => workspace.builds.length === 2, "the switch");
    expect(workspace.saved).toEqual([
      { path: "defaultModel", value: "openrouter:anthropic/claude-opus-5", layer: "user" },
    ]);
    await controller.close();
  });

  test("with no catalog the search offers the profiles", async () => {
    const workspace = await fakeDeps({ modelProfiles: ["fast", "careful"] });
    const controller = await createController(workspace.deps, OPTIONS);

    controller.edit({ draft: "/model ", cursor: 7 });
    await until(() => controller.store.get().overlay !== undefined, "the search to open");

    expect(controller.store.get().overlay?.rows.map((row) => row.value)).toEqual(["fast", "careful"]);
    await controller.close();
  });
});

describe("/effort", () => {
  test("sets the level for the next build and shows it", async () => {
    const workspace = await fakeDeps();
    const controller = await createController(workspace.deps, OPTIONS);

    controller.submit("/effort high");
    await until(() => transcript(controller).includes("effort → high"), "the rebuild");

    expect(workspace.builds[1]?.effort).toBe("high");
    expect(controller.store.get().model.effort).toBe("high");
    await controller.close();
  });

  test("default clears it", async () => {
    const workspace = await fakeDeps();
    const controller = await createController(workspace.deps, OPTIONS);

    controller.submit("/effort high");
    await until(() => transcript(controller).includes("effort → high"), "the first rebuild");
    controller.submit("/effort default");
    await until(() => transcript(controller).includes("effort → default"), "the second rebuild");

    expect(workspace.builds[2]?.effort).toBeUndefined();
    expect(controller.store.get().model.effort).toBeUndefined();
    await controller.close();
  });

  test("an unknown level is refused before anything is rebuilt", async () => {
    const workspace = await fakeDeps();
    const controller = await createController(workspace.deps, OPTIONS);

    controller.submit("/effort max");
    await until(() => transcript(controller).includes("unknown effort"), "the refusal");

    expect(workspace.builds).toHaveLength(1);
    await controller.close();
  });

  test("its argument offers the levels the catalog lists", async () => {
    const workspace = await fakeDeps({ efforts: ["low", "high", "max"] });
    const controller = await createController(workspace.deps, OPTIONS);

    controller.edit({ draft: "/effort ", cursor: 8 });
    await until(() => controller.store.get().overlay !== undefined, "the menu to open");

    expect(controller.store.get().overlay?.rows.map((row) => row.value)).toEqual([
      "default",
      "low",
      "high",
    ]);
    await controller.close();
  });

  test("survives /model, and says so when the new model does not list it", async () => {
    const workspace = await fakeDeps({ efforts: ["low", "medium"] });
    const controller = await createController(workspace.deps, OPTIONS);

    controller.submit("/effort high");
    await until(() => transcript(controller).includes("effort → high"), "the effort");
    controller.submit("/model fast");
    await until(() => transcript(controller).includes("model → "), "the switch");

    expect(workspace.builds[2]).toMatchObject({ model: "fast", effort: "high" });
    expect(transcript(controller)).toContain("does not list high");
    await controller.close();
  });

  test("a model the catalog says does not reason is told, not refused", async () => {
    const workspace = await fakeDeps({ reasons: false });
    const controller = await createController(workspace.deps, OPTIONS);

    controller.submit("/effort low");
    await until(() => transcript(controller).includes("effort → low"), "the rebuild");

    expect(workspace.builds[1]?.effort).toBe("low");
    expect(transcript(controller)).toContain("does not reason");
    await controller.close();
  });
});

describe("a resumed session", () => {
  test("carries on with the model and effort it ran on", async () => {
    const workspace = await fakeDeps({ resumeModel: () => ({ model: "fast", effort: "low" }) });
    const controller = await createController(workspace.deps, OPTIONS);

    expect(workspace.builds[0]).toMatchObject({ model: "fast", effort: "low" });
    expect(controller.store.get().model).toMatchObject({ ref: "fast", effort: "low" });
    await controller.close();
  });

  test("a model that cannot be used any more falls back, and the start says why", async () => {
    const workspace = await fakeDeps({
      resumeModel: () => ({ model: "gone:model", effort: "low" }),
      unusable: ["gone:model"],
    });
    const controller = await createController(workspace.deps, OPTIONS);

    expect(workspace.builds[0]?.model).toBeUndefined();
    expect(workspace.builds[0]?.effort).toBeUndefined();
    expect(transcript(controller)).toContain("this session ran on gone:model");
    await controller.close();
  });
});
