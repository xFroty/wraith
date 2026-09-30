import { describe, expect, test } from "bun:test";
import { plainTheme } from "@wraith-ai/ui-kit";
import { createController, type Controller } from "../src/controller";
import { fakeDeps } from "./fake-deps";

/**
 * `/config` and `/classifier` — two entry points into one list (§8.3.4).
 *
 * What is worth holding is not that a file was written. It is which file, and
 * what the screen then says about *this* session: most of these settings do
 * nothing until something is rebuilt, and a screen that stays quiet about that
 * is how a knob comes to look broken.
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

/** Walks to the row with this label and takes it. */
function take(controller: Controller, label: string): void {
  const rows = overlay(controller)?.rows ?? [];
  const index = rows.findIndex((row) => row.label === label);
  expect(index).toBeGreaterThanOrEqual(0);
  controller.acceptOverlay(index);
}

describe("the settings screen", () => {
  test("lists the settings with what they are currently worth", async () => {
    const workspace = await fakeDeps({
      settingValues: { "permissions.workspaceWrites": "allow", "tui.mouse": false },
    });
    const controller = await createController(workspace.deps, OPTIONS);

    controller.submit("/config");
    await until(() => overlay(controller)?.kind === "settings", "the settings list");

    const rows = overlay(controller)?.rows ?? [];
    expect(rows.some((row) => row.value === "permissions.workspaceWrites")).toBe(true);
    expect(rows.find((row) => row.value === "permissions.workspaceWrites")?.hint).toContain(
      "allow",
    );
    expect(rows.find((row) => row.value === "tui.mouse")?.hint).toContain("off");

    await controller.close();
  });

  test("/classifier is the same list, filtered", async () => {
    const workspace = await fakeDeps();
    const controller = await createController(workspace.deps, OPTIONS);

    controller.submit("/classifier");
    await until(() => overlay(controller)?.kind === "settings", "the settings list");

    const paths = (overlay(controller)?.rows ?? []).map((row) => row.value);
    expect(paths.every((path) => path.startsWith("permissions.classifier."))).toBe(true);
    expect(paths.length).toBeGreaterThan(0);

    await controller.close();
  });

  test("a permission goes to the project's file and holds for this session at once", async () => {
    const workspace = await fakeDeps();
    const controller = await createController(workspace.deps, OPTIONS);

    controller.submit("/config");
    await until(() => overlay(controller)?.kind === "settings", "the settings list");
    take(controller, "writes inside the workspace");

    expect(overlay(controller)?.kind).toBe("values");
    take(controller, "allow");

    await until(() => workspace.saved.length === 1, "the write");
    expect(workspace.saved[0]).toEqual({
      path: "permissions.workspaceWrites",
      value: "allow",
      layer: "project",
    });

    // The half a rebuild would have missed: the live build's own question.
    expect(workspace.builds[0]?.permissions().workspaceWrites).toBe("allow");
    expect(transcript(controller)).toContain("written to");

    await controller.close();
  });

  test("a preference goes to the user's file, not the project's", async () => {
    const workspace = await fakeDeps();
    const controller = await createController(workspace.deps, OPTIONS);

    controller.submit("/config");
    await until(() => overlay(controller)?.kind === "settings", "the settings list");
    take(controller, "mouse");
    take(controller, "off");

    await until(() => workspace.saved.length === 1, "the write");
    expect(workspace.saved[0]?.layer).toBe("user");

    await controller.close();
  });

  test("a setting that needs a rebuild says so, and gets one", async () => {
    const workspace = await fakeDeps();
    const controller = await createController(workspace.deps, OPTIONS);

    controller.submit("/config");
    await until(() => overlay(controller)?.kind === "settings", "the settings list");
    take(controller, "compact history when it fills");
    take(controller, "off");

    await until(() => workspace.builds.length === 2, "the rebuild");
    expect(transcript(controller)).toContain("in force now");

    await controller.close();
  });

  test("a setting that only the next launch reads says that instead", async () => {
    const workspace = await fakeDeps();
    const controller = await createController(workspace.deps, OPTIONS);

    controller.submit("/config");
    await until(() => overlay(controller)?.kind === "settings", "the settings list");
    take(controller, "frame at startup");
    take(controller, "classic");

    await until(() => workspace.saved.length === 1, "the write");
    expect(transcript(controller)).toContain("next time");
    // Nothing was rebuilt for it, because a rebuild would not have helped.
    expect(workspace.builds).toHaveLength(1);

    await controller.close();
  });

  test("Esc from a value list goes back to the list it came from", async () => {
    const workspace = await fakeDeps();
    const controller = await createController(workspace.deps, OPTIONS);

    controller.submit("/classifier");
    await until(() => overlay(controller)?.kind === "settings", "the settings list");
    take(controller, "when the classifier cannot answer");
    expect(overlay(controller)?.kind).toBe("values");

    controller.closeOverlay();
    await until(() => overlay(controller)?.kind === "settings", "the list again");

    // Back to the *filtered* list, not the whole thing.
    const paths = (overlay(controller)?.rows ?? []).map((row) => row.value);
    expect(paths.every((path) => path.startsWith("permissions.classifier."))).toBe(true);

    await controller.close();
  });

  test("the default model shows its value and opens the model search, not a value list", async () => {
    const workspace = await fakeDeps({
      models: [{ ref: "openrouter:vendor/pick", name: "Pick" }],
      settingValues: { defaultModel: "openrouter:vendor/now" },
    });
    const controller = await createController(workspace.deps, OPTIONS);

    controller.submit("/config");
    await until(() => overlay(controller)?.kind === "settings", "the settings list");
    expect(overlay(controller)?.rows.find((row) => row.value === "defaultModel")?.hint).toContain(
      "openrouter:vendor/now",
    );

    take(controller, "default model");

    // The catalog is searched, not listed, so the row leads to the one search there is.
    expect(overlay(controller)?.kind).toBe("models");
    expect(overlay(controller)?.rows.map((row) => row.value)).toContain("openrouter:vendor/pick");
    expect(controller.store.get().draft).toBe("/model ");

    await controller.close();
  });

  test("with nowhere to write, the screen says so instead of opening empty", async () => {
    const workspace = await fakeDeps({ settings: false });
    const controller = await createController(workspace.deps, OPTIONS);

    controller.submit("/config");
    await until(() => transcript(controller).includes("no config file"), "the refusal");
    expect(overlay(controller)).toBeUndefined();

    await controller.close();
  });
});
