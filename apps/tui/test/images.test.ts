import { describe, expect, test } from "bun:test";
import { jpegBytes, pngBytes } from "@wraith-ai/testing";
import { plainTheme, stripAnsi } from "@wraith-ai/ui-kit";
import { createController, type Controller } from "../src/controller";
import { fakeDeps } from "./fake-deps";

/**
 * L4 — an image from the clipboard or a dragged file, through the real
 * controller and turn loop to the model's prompt.
 */

const OPTIONS = { theme: plainTheme, width: 80 };
const png = pngBytes(640, 480);
const base64 = Buffer.from(png).toString("base64");

async function until(predicate: () => boolean, what: string): Promise<void> {
  for (let attempt = 0; attempt < 500; attempt += 1) {
    if (predicate()) return;
    await new Promise((resolve) => setTimeout(resolve, 2));
  }
  throw new Error(`timed out waiting for ${what}`);
}

const idle = (controller: Controller) => until(() => controller.store.get().status === "idle", "the turn to finish");

function transcript(controller: Controller): string {
  return stripAnsi(controller.store.get().transcript.map((line) => line.text).join("\n"));
}

describe("an image in the composer", () => {
  test("a paste leaves [Image #1] in the draft and the picture reaches the model", async () => {
    const workspace = await fakeDeps({ clipboardImage: { kind: "image", bytes: png } });
    const controller = await createController(workspace.deps, OPTIONS);

    await controller.pasteImage();
    const state = controller.store.get();
    expect(state.draft).toBe("[Image #1] ");
    expect(state.attachments).toHaveLength(1);

    controller.submit(`${state.draft}what is this?`);
    await idle(controller);

    expect(JSON.stringify(workspace.modelCalls[0])).toContain(base64);
    expect(transcript(controller)).toContain("[Image #1] what is this?");
    expect(transcript(controller)).toContain("image 1: image/png, 640×480, 33 B");
    expect(controller.store.get().attachments).toEqual([]);
    await controller.close();
  });

  test("the user hears once that the catalog cannot say whether the model sees images", async () => {
    const workspace = await fakeDeps({ clipboardImage: { kind: "image", bytes: png } });
    const controller = await createController(workspace.deps, OPTIONS);

    await controller.pasteImage();
    await controller.pasteImage();

    expect(transcript(controller).match(/does not say whether/g)).toHaveLength(1);
    expect(controller.store.get().draft).toBe("[Image #1] [Image #2] ");
    await controller.close();
  });

  test("deleting the marker leaves the image behind", async () => {
    const workspace = await fakeDeps({ clipboardImage: { kind: "image", bytes: png } });
    const controller = await createController(workspace.deps, OPTIONS);

    await controller.pasteImage();
    controller.submit("never mind");
    await idle(controller);

    expect(JSON.stringify(workspace.modelCalls[0])).not.toContain(base64);
    await controller.close();
  });

  test("a clipboard nothing can read says what would", async () => {
    const workspace = await fakeDeps({
      clipboardImage: { kind: "unavailable", reason: "install xclip to paste images" },
    });
    const controller = await createController(workspace.deps, OPTIONS);

    await controller.pasteImage();

    expect(transcript(controller)).toContain("cannot paste an image: install xclip to paste images");
    expect(controller.store.get().attachments).toEqual([]);
    await controller.close();
  });

  test("a clipboard without an image says so under the composer", async () => {
    const workspace = await fakeDeps();
    const controller = await createController(workspace.deps, OPTIONS);

    await controller.pasteImage();

    expect(controller.store.get().hint).toBe("no image on the clipboard");
    await controller.close();
  });

  test("a dragged image file becomes an image, never its path", async () => {
    const workspace = await fakeDeps({ files: { "C:\\shots\\chart.jpg": jpegBytes(800, 600) } });
    const controller = await createController(workspace.deps, OPTIONS);

    expect(await controller.pastePath('"C:\\shots\\chart.jpg"')).toBe(true);
    expect(controller.store.get().draft).toBe("[Image #1] ");
    expect(controller.store.get().attachments[0]?.mediaType).toBe("image/jpeg");

    // A path to nothing, or to something that is not an image, stays text for the caller.
    expect(await controller.pastePath("C:\\shots\\missing.png")).toBe(false);
    await controller.close();
  });
});
