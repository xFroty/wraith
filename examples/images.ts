/**
 * Images, both ways: one the user hands the model, and one a tool hands it.
 *
 * Getting the image is the host's whole job — from a clipboard, a file or an
 * upload. Checking it, keeping it in the session, putting it in each vendor's
 * format and leaving it out for a model that takes none is the library's
 * (rules 83 to 86 in USING-WRAITH.md).
 *
 * Run it with:  bun run examples/images.ts screenshot.png "what is wrong in this layout?"
 */

import { readFile } from "node:fs/promises";
import { z } from "zod";
import {
  builtinToolSource,
  createAgent,
  createConversation,
  createPermissionPolicy,
  createToolRegistry,
  defineTool,
  imageFromBytes,
  imagesNote,
  loadConfig,
  registryFromConfig,
  type ToolSource,
} from "@wraith-ai/core";

/**
 * A tool that shows the model a picture. The image goes through
 * `context.attach`, beside `output`, which stays the text the model reads.
 * `read_file` already does this for image files; this is the same seam for
 * a tool of your own.
 */
const showLogo = defineTool({
  name: "show_logo",
  description: "Show the project's logo, logo.png, so you can describe it.",
  danger: "read",
  inputSchema: z.object({}),
  resources: () => ({ paths: ["logo.png"] }),
  execute: async (_input, context) => {
    context.attach(imageFromBytes(await readFile("logo.png")));
    return "logo.png is attached.";
  },
});

const myTools: ToolSource = { id: "example", list: async () => [showLogo] };

export async function main(imagePath: string, question: string): Promise<void> {
  const cwd = process.cwd();
  const { config } = loadConfig({ cwd, project: "trusted" });
  const providers = registryFromConfig(config, { env: (variable) => process.env[variable] });
  const model = await providers.resolve(config.defaultModel);

  const tools = await createToolRegistry({
    sources: [builtinToolSource(), myTools],
    cwd,
    policy: createPermissionPolicy(config.permissions, { cwd }),
    approval: async (request) => (request.danger === "read" ? "approved" : "denied"),
  });
  const chat = createConversation({ agent: createAgent({ model, tools }) });
  chat.subscribe((event) => {
    if (event.type === "text-delta") process.stdout.write(event.text);
    if (event.type === "turn-error") process.stderr.write(`\n${event.error.code}: ${event.error.message}\n`);
  });

  // Bytes in, a checked attachment out; a file that is not an image throws here.
  const image = imageFromBytes(await readFile(imagePath));

  // What the catalog says about this model and images, when there is anything to say.
  const note = imagesNote(model);
  if (note !== undefined) process.stderr.write(`${note}\n`);

  try {
    await chat.send({ text: `${question} [Image #1]`, attachments: [image] });
  } finally {
    await chat.close();
    await tools.close();
  }
}

if (import.meta.main) {
  const [imagePath, ...words] = process.argv.slice(2);
  if (imagePath === undefined) {
    process.stderr.write("usage: bun run examples/images.ts <image> [question]\n");
    process.exit(2);
  }
  await main(imagePath, words.join(" ") || "What is in this image?");
}
