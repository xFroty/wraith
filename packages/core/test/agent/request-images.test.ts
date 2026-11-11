import { describe, expect, test } from "bun:test";
import { pngAttachment, scriptedModel, testModel } from "@wraith-ai/testing";
import { type ModelMessage, toolResultMessage, userMessage } from "../../src/agent/messages";
import { imageLeftOut, imagesForModel } from "../../src/agent/request-images";

const image = pngAttachment();
const filePart = { type: "file", mediaType: "image/png", data: { type: "data", data: image.data } };

function history(): ModelMessage[] {
  return [
    userMessage({ text: "what is on it?", attachments: [image] }),
    {
      role: "assistant",
      content: [{ type: "tool-call", toolCallId: "c1", toolName: "read_file", input: { path: "a.png" } }],
    },
    toolResultMessage([{ toolCallId: "c1", toolName: "read_file", output: "a.png", attachments: [image] }]),
  ];
}

const model = (fields: Parameters<typeof testModel>[1] = {}) => testModel(scriptedModel([]).model, fields);

describe("imagesForModel", () => {
  test("a history without images is passed on as it is", () => {
    const messages: ModelMessage[] = [userMessage("hi")];
    expect(imagesForModel(messages, model())).toBe(messages);
  });

  test("a model the catalog does not describe gets the images where they are", () => {
    const messages = history();
    expect(imagesForModel(messages, model())).toBe(messages);
  });

  test("a model the catalog says takes no images is told where each one was", () => {
    const note = imageLeftOut("vendor/model");
    const sent = imagesForModel(history(), model({ info: { input: ["text"] } }));

    expect(sent[0]?.content).toEqual([
      { type: "text", text: note },
      { type: "text", text: "what is on it?" },
    ]);
    expect(sent[2]?.content).toEqual([
      { type: "tool-result", toolCallId: "c1", toolName: "read_file", output: { type: "text", value: `a.png\n${note}` } },
    ]);
  });

  test("an API that takes no images in a tool result gets them in a user message after it", () => {
    const sent = imagesForModel(history(), model({ imagesInToolResults: false }));

    expect(sent).toHaveLength(4);
    // A prompt's images stay where they are: a user message takes them.
    expect(JSON.stringify(sent[0])).toBe(JSON.stringify(history()[0]));
    expect(sent[2]?.content).toEqual([
      {
        type: "tool-result",
        toolCallId: "c1",
        toolName: "read_file",
        output: { type: "text", value: "a.png\n(The image follows in the next message.)" },
      },
    ]);
    expect(sent[3]?.role).toBe("user");
    expect(JSON.stringify(sent[3]?.content)).toBe(
      JSON.stringify([{ type: "text", text: "Images from the tool results above:" }, filePart]),
    );
  });

  test("the history itself is never changed", () => {
    const messages = history();
    const before = JSON.stringify(messages);
    imagesForModel(messages, model({ imagesInToolResults: false }));
    imagesForModel(messages, model({ info: { input: ["text"] } }));
    expect(JSON.stringify(messages)).toBe(before);
  });
});
