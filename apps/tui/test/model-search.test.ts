import { describe, expect, test } from "bun:test";
import { AgentError } from "@wraith-ai/core";
import { plainTheme } from "@wraith-ai/ui-kit";
import { createController, type Controller } from "../src/controller";
import type { ModelOption } from "../src/deps";
import { effortLevels, effortRows, modelRows } from "../src/model-choices";
import { modelCaption } from "../src/state";
import { fakeDeps } from "./fake-deps";

/**
 * `/model` as a search and `/effort`. What is worth holding: what the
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
      "Claude Opus 5 · 1M · $5/$25 · low/medium/high/xhigh/max",
    );
  });

  test("the levels offered are the catalog's that can be sent, or all of them", () => {
    expect(effortLevels(["low", "high", "max", "ultra"])).toEqual(["low", "high", "max"]);
    expect(effortLevels(undefined)).toEqual(["none", "minimal", "low", "medium", "high", "xhigh", "max"]);
    expect(effortLevels(["ultra"])).toHaveLength(7);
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

  /**
   * One press, not two: the list's own title says "Enter saves as default", and
   * a first press that only completed the line would make that a lie. And the
   * layer is asserted, because a default written into one project is the bug
   * this replaced — every other directory started with no model at all.
   */
  test("Enter takes the row, switches, and keeps it as the user's default", async () => {
    const workspace = await fakeDeps({ models: catalog });
    const controller = await createController(workspace.deps, OPTIONS);

    controller.edit({ draft: "/model opus", cursor: 11 });
    await until(() => controller.store.get().overlay !== undefined, "the search to open");
    expect(controller.store.get().overlay?.title).toContain("Enter saves as default");
    controller.acceptOverlay(undefined, "enter");

    await until(() => workspace.saved.length === 1, "the default to be written");
    expect(workspace.builds[1]?.model).toBe("openrouter:anthropic/claude-opus-5");
    expect(workspace.saved).toEqual([
      { path: "defaultModel", value: "openrouter:anthropic/claude-opus-5", layer: "user" },
    ]);
    expect(controller.store.get().draft).toBe("");
    expect(transcript(controller)).toContain("saved as your default — /fake/user.json");
    expect(transcript(controller)).not.toContain("this session only");
    await controller.close();
  });

  test("a sent /model <ref> is the same pick", async () => {
    const workspace = await fakeDeps();
    const controller = await createController(workspace.deps, OPTIONS);

    controller.submit("/model fast");
    await until(() => workspace.saved.length === 1, "the default to be written");

    expect(workspace.builds[1]?.model).toBe("fast");
    expect(workspace.saved[0]).toEqual({ path: "defaultModel", value: "fast", layer: "user" });
    await controller.close();
  });

  test("Ctrl+S switches for this session and writes nothing", async () => {
    const workspace = await fakeDeps({ models: catalog });
    const controller = await createController(workspace.deps, OPTIONS);

    controller.edit({ draft: "/model opus", cursor: 11 });
    await until(() => controller.store.get().overlay !== undefined, "the search to open");
    expect(controller.overlayKey("s")).toBe(true);

    await until(() => transcript(controller).includes("this session only"), "the switch");
    expect(workspace.builds[1]?.model).toBe("openrouter:anthropic/claude-opus-5");
    expect(workspace.saved).toEqual([]);
    expect(controller.store.get().draft).toBe("");
    await controller.close();
  });

  /** A save that changes nothing here is the one worth a line. */
  test("a project that pins its own model is said, not hidden", async () => {
    const workspace = await fakeDeps({ settingsAbove: { defaultModel: "local:pinned" } });
    const controller = await createController(workspace.deps, OPTIONS);

    controller.submit("/model fast");
    await until(() => transcript(controller).includes("new sessions here"), "the notice");

    expect(workspace.saved[0]).toEqual({ path: "defaultModel", value: "fast", layer: "user" });
    expect(transcript(controller)).toContain("says local:pinned");
    await controller.close();
  });

  test("a model that cannot be built never becomes the default", async () => {
    const workspace = await fakeDeps({ unusable: ["gone:model"] });
    const controller = await createController(workspace.deps, OPTIONS);

    controller.submit("/model gone:model");
    await until(() => transcript(controller).includes("Unknown provider"), "the refusal");

    expect(workspace.saved).toEqual([]);
    expect(workspace.builds).toHaveLength(1);
    await controller.close();
  });

  test("with nowhere to write, the pick still holds for the session, and says so", async () => {
    const workspace = await fakeDeps({ settings: false });
    const controller = await createController(workspace.deps, OPTIONS);

    controller.submit("/model fast");
    await until(() => transcript(controller).includes("this session only"), "the switch");

    expect(workspace.builds[1]?.model).toBe("fast");
    expect(transcript(controller)).toContain("nothing here can write settings");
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

    expect(workspace.builds[2]?.effort).toBe("provider-default");
    expect(controller.store.get().model.effort).toBeUndefined();
    await controller.close();
  });

  /** One press, as in `/model`: the list's title says "Enter saves as default". */
  test("Enter takes the row, switches, and keeps it as the user's default", async () => {
    const workspace = await fakeDeps({ efforts: ["low", "high"] });
    const controller = await createController(workspace.deps, OPTIONS);

    controller.edit({ draft: "/effort hi", cursor: 10 });
    await until(() => controller.store.get().overlay !== undefined, "the menu to open");
    expect(controller.store.get().overlay?.title).toContain("Enter saves as default");
    controller.acceptOverlay(undefined, "enter");

    await until(() => workspace.saved.length === 1, "the default to be written");
    expect(workspace.builds[1]?.effort).toBe("high");
    expect(workspace.saved).toEqual([{ path: "defaultEffort", value: "high", layer: "user" }]);
    expect(controller.store.get().draft).toBe("");
    expect(transcript(controller)).toContain("saved as your default — /fake/user.json");
    await controller.close();
  });

  test("Ctrl+S switches for this session and writes nothing", async () => {
    const workspace = await fakeDeps({ efforts: ["low", "high"] });
    const controller = await createController(workspace.deps, OPTIONS);

    controller.edit({ draft: "/effort hi", cursor: 10 });
    await until(() => controller.store.get().overlay !== undefined, "the menu to open");
    expect(controller.overlayKey("s")).toBe(true);

    await until(() => transcript(controller).includes("this session only"), "the switch");
    expect(workspace.builds[1]?.effort).toBe("high");
    expect(workspace.saved).toEqual([]);
    expect(controller.store.get().draft).toBe("");
    await controller.close();
  });

  /** The key goes, rather than a value meaning "none": the file is as it was before the first pick. */
  test("default takes the saved one back out of the file", async () => {
    const workspace = await fakeDeps();
    const controller = await createController(workspace.deps, OPTIONS);

    controller.submit("/effort high");
    await until(() => workspace.saved.length === 1, "the default to be written");
    controller.submit("/effort default");
    await until(() => transcript(controller).includes("default cleared"), "the line saying so");

    expect(workspace.saved[1]).toMatchObject({ path: "defaultEffort", layer: "user" });
    expect(workspace.saved[1]?.value).toBeUndefined();
    await controller.close();
  });

  /** The profile's own effort wins over the default, so the save alone would mislead. */
  test("a profile with its own effort is said when the default is saved", async () => {
    const workspace = await fakeDeps({
      model: "fast",
      settingValues: { models: { fast: { model: "stub:m", reasoning: "low" } } },
    });
    const controller = await createController(workspace.deps, OPTIONS);

    controller.submit("/effort high");
    await until(() => transcript(controller).includes("sets its own effort"), "the notice");

    expect(transcript(controller)).toContain("sets its own effort (low)");
    await controller.close();
  });

  test("an unknown level is refused before anything is rebuilt or saved", async () => {
    const workspace = await fakeDeps();
    const controller = await createController(workspace.deps, OPTIONS);

    controller.submit("/effort ultra");
    await until(() => transcript(controller).includes("unknown effort"), "the refusal");
    // A save, if one followed the refusal, would land a tick after it.
    await new Promise((resolve) => setTimeout(resolve, 20));

    expect(workspace.builds).toHaveLength(1);
    expect(workspace.saved).toEqual([]);
    await controller.close();
  });

  test("its argument offers the levels the catalog lists", async () => {
    const workspace = await fakeDeps({ efforts: ["low", "high", "max", "ultra"] });
    const controller = await createController(workspace.deps, OPTIONS);

    controller.edit({ draft: "/effort ", cursor: 8 });
    await until(() => controller.store.get().overlay !== undefined, "the menu to open");

    expect(controller.store.get().overlay?.rows.map((row) => row.value)).toEqual([
      "default",
      "low",
      "high",
      "max",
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

  test("--model wins over what the session ran on, and is not written down", async () => {
    const workspace = await fakeDeps({
      model: "fast",
      resumeModel: () => ({ model: "slow", effort: "low" }),
    });
    const controller = await createController(workspace.deps, OPTIONS);

    expect(workspace.builds[0]?.model).toBe("fast");
    expect(workspace.builds[0]?.effort).toBeUndefined();
    expect(workspace.saved).toEqual([]);
    await controller.close();
  });
});

/**
 * No model is a state of the front end, not a failed start: the search that
 * fixes it is on this side of the door, and exiting with "No model selected"
 * meant nobody ever reached it.
 */
describe("starting without a model", () => {
  const unconfigured = new AgentError("model/not-configured", "No model selected.");

  test("the front end starts and opens the search", async () => {
    const workspace = await fakeDeps({ defaultFails: unconfigured, models: catalog });
    const controller = await createController(workspace.deps, OPTIONS);

    expect(transcript(controller)).toContain("no model selected yet");
    expect(controller.store.get().draft).toBe("/model ");
    expect(controller.store.get().overlay?.kind).toBe("models");

    // The first pick goes the ordinary road: switched, then kept.
    controller.acceptOverlay(undefined, "enter");
    await until(() => workspace.saved.length === 1, "the default to be written");
    expect(workspace.builds[0]?.model).toBe("fast");
    expect(workspace.saved[0]).toEqual({ path: "defaultModel", value: "fast", layer: "user" });
    await controller.close();
  });

  test("a prompt sent before a model is picked is answered, not swallowed", async () => {
    const workspace = await fakeDeps({ defaultFails: unconfigured });
    const controller = await createController(workspace.deps, OPTIONS);

    controller.submit("hello");
    await until(() => transcript(controller).includes("type /model"), "the answer");

    expect(workspace.builds).toHaveLength(0);
    expect(controller.store.get().status).toBe("idle");
    await controller.close();
  });

  test("a default that names nothing here opens the search too, and says what was wrong", async () => {
    const workspace = await fakeDeps({
      defaultFails: new AgentError("model/unknown-alias", 'Ambiguous model "quick".'),
      models: catalog,
    });
    const controller = await createController(workspace.deps, OPTIONS);

    expect(transcript(controller)).toContain('Ambiguous model "quick".');
    expect(controller.store.get().overlay?.kind).toBe("models");
    await controller.close();
  });

  test("with nothing to list, the line says how to finish it", async () => {
    const workspace = await fakeDeps({ defaultFails: unconfigured, modelProfiles: [] });
    const controller = await createController(workspace.deps, OPTIONS);

    expect(controller.store.get().overlay).toBeUndefined();
    expect(transcript(controller)).toContain("provider:model");
    await controller.close();
  });

  /** A flag is somebody's answer, so a wrong one is theirs to correct. */
  test("a --model that cannot be built is still a failed start", async () => {
    const workspace = await fakeDeps({ model: "gone:model", unusable: ["gone:model"] });

    expect(createController(workspace.deps, OPTIONS)).rejects.toThrow("Unknown provider");
  });

  test("a failure nothing here can fix still ends the start with its own message", async () => {
    const workspace = await fakeDeps({
      defaultFails: new AgentError("provider/unknown", 'Unknown provider "gone".'),
    });

    expect(createController(workspace.deps, OPTIONS)).rejects.toThrow("Unknown provider");
  });
});
