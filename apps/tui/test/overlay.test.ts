import { describe, expect, test } from "bun:test";
import { createMemorySessionStore, userMessage, type Session } from "@wraith-ai/core";
import { plainTheme } from "@wraith-ai/ui-kit";
import { createController, type Controller } from "../src/controller";
import { fakeDeps } from "./fake-deps";

/**
 * The picker and the two menus: one list, three sets of rows. What is worth
 * holding is who the keys belong to and what a chosen row does to the session.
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

/** A store holding one older conversation besides the one the chat opens in. */
async function storeWithHistory(): Promise<{
  store: ReturnType<typeof createMemorySessionStore>;
  older: Session;
}> {
  let counter = 0;
  const store = createMemorySessionStore({ newId: () => `session-${String((counter += 1))}` });
  const older = await store.create({ meta: { source: "chat" } });
  await store.append(older.id, [
    { type: "message", message: userMessage("what did I ask last week") },
    { type: "title", title: "last week's question", source: "model" },
  ]);
  return { store, older };
}

describe("the session picker", () => {
  test("/resume lists the other sessions and not this one", async () => {
    const { store, older } = await storeWithHistory();
    const workspace = await fakeDeps({ store });
    const controller = await createController(workspace.deps, OPTIONS);

    controller.submit("/resume");
    await until(() => overlay(controller) !== undefined, "the picker to open");

    const open = overlay(controller);
    expect(open?.kind).toBe("sessions");
    expect(open?.modal).toBe(true);
    expect(open?.rows.map((row) => row.value)).toEqual([older.id]);
    await controller.close();
  });

  test("taking a row switches session, history and all", async () => {
    const { store, older } = await storeWithHistory();
    const seen: string[] = [];
    const workspace = await fakeDeps({ store });
    const controller = await createController(
      { ...workspace.deps, onSession: (session) => void seen.push(session.id) },
      OPTIONS,
    );

    controller.submit("/resume");
    await until(() => overlay(controller) !== undefined, "the picker to open");
    controller.acceptOverlay();
    await until(() => controller.session.id === older.id, "the session to change");

    // The conversation comes back on screen, and `↑` walks its prompts rather
    // than the ones typed before the switch.
    expect(transcript(controller)).toContain("what did I ask last week");
    expect(controller.store.get().history).toEqual([{ text: "what did I ask last week", attachments: [] }]);
    // The host has to follow, or the id printed on exit names a session nobody
    // was in.
    expect(seen).toEqual([older.id]);
    expect(overlay(controller)).toBeUndefined();
    await controller.close();
  });

  test("an id prefix skips the picker, an ambiguous one refuses", async () => {
    const { store, older } = await storeWithHistory();
    const workspace = await fakeDeps({ store });
    const controller = await createController(workspace.deps, OPTIONS);

    controller.submit("/resume session-");
    await until(() => transcript(controller).includes("matches"), "the ambiguity to be reported");
    expect(controller.session.id).not.toBe(older.id);

    controller.submit(`/resume ${older.id}`);
    await until(() => controller.session.id === older.id, "the session to change");
    await controller.close();
  });
});

describe("naming a session", () => {
  test("/rename writes a title the model may not overrule", async () => {
    const workspace = await fakeDeps();
    const controller = await createController(workspace.deps, OPTIONS);

    controller.submit("/rename the parser bug");
    await until(
      () => controller.store.get().title === "the parser bug",
      "the title to be recorded",
    );

    const records = await workspace.store.records(workspace.deps.session.id);
    const title = records?.find((record) => record.type === "title");
    // `source` is the assertion, not the text: a title written as the model's
    // would be replaced by the next one it suggests.
    expect(title).toMatchObject({ title: "the parser bug", source: "user" });
    await controller.close();
  });

  test("/rename with nothing to say answers instead of clearing the name", async () => {
    const workspace = await fakeDeps();
    const controller = await createController(workspace.deps, OPTIONS);

    controller.submit("/rename");
    await until(() => transcript(controller).includes("/rename <text>"), "the usage line");
    expect(controller.store.get().title).toBeUndefined();
    await controller.close();
  });
});

describe("the completion menus", () => {
  test("typing a slash offers commands, best match first", async () => {
    const workspace = await fakeDeps();
    const controller = await createController(workspace.deps, OPTIONS);

    controller.edit({ draft: "/mo", cursor: 3 });
    await until(() => overlay(controller) !== undefined, "the menu to open");

    const open = overlay(controller);
    expect(open?.kind).toBe("commands");
    expect(open?.modal).toBe(false);
    expect(open?.rows[0]?.value).toBe("/model");
    // `Ctrl+S` is the model search's; here it goes on to whatever else wants it.
    expect(controller.overlayKey("s")).toBe(false);
    await controller.close();
  });

  test("taking a row finishes the word and closes the menu", async () => {
    const workspace = await fakeDeps();
    const controller = await createController(workspace.deps, OPTIONS);

    controller.edit({ draft: "/ren", cursor: 4 });
    await until(() => overlay(controller) !== undefined, "the menu to open");
    controller.acceptOverlay();

    expect(controller.store.get().draft).toBe("/rename ");
    expect(overlay(controller)).toBeUndefined();
    await controller.close();
  });

  test("a command whose argument has a menu opens it as it is taken", async () => {
    const workspace = await fakeDeps();
    const controller = await createController(workspace.deps, OPTIONS);

    controller.edit({ draft: "/mo", cursor: 3 });
    await until(() => overlay(controller) !== undefined, "the menu to open");
    controller.acceptOverlay();

    expect(controller.store.get().draft).toBe("/model ");
    expect(overlay(controller)?.kind).toBe("models");
    await controller.close();
  });

  test("Enter sends the line when the completion would add nothing", async () => {
    const workspace = await fakeDeps();
    const controller = await createController(workspace.deps, OPTIONS);

    controller.edit({ draft: "/help", cursor: 5 });
    await until(() => overlay(controller) !== undefined, "the menu to open");
    controller.acceptOverlay(undefined, "enter");

    await until(() => transcript(controller).includes("commands"), "the help to be printed");
    expect(controller.store.get().draft).toBe("");
    await controller.close();
  });

  test("@ asks the host for paths and closes when the token goes away", async () => {
    const workspace = await fakeDeps({ paths: ["apps/", "apps/cli/"] });
    const controller = await createController(workspace.deps, OPTIONS);

    controller.edit({ draft: "read @app", cursor: 9 });
    await until(() => overlay(controller)?.kind === "paths", "the path menu to open");
    expect(overlay(controller)?.rows[0]?.value).toBe("@apps/");

    controller.acceptOverlay();
    expect(controller.store.get().draft).toBe("read @apps/");

    controller.edit({ draft: "read something", cursor: 14 });
    await until(() => overlay(controller) === undefined, "the menu to close");
    await controller.close();
  });

  test("a host with no path completion never opens that menu", async () => {
    const workspace = await fakeDeps();
    const controller = await createController(workspace.deps, OPTIONS);

    controller.edit({ draft: "read @app", cursor: 9 });
    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(overlay(controller)).toBeUndefined();
    await controller.close();
  });
});
