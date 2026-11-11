import type { Model } from "../providers/model";
import { attachmentOf, filePart, type ModelMessage } from "./messages";

/**
 * The history as one model can take its images. The log keeps a single form,
 * images where they arrived; this rewrites only what one request sends.
 */

/** What the catalog says about images; `undefined` when it says nothing. */
export function takesImages(model: Pick<Model, "info">): boolean | undefined {
  const input = model.info?.input;
  return input === undefined ? undefined : input.includes("image");
}

/**
 * What a host tells the user before images go out, when there is anything to
 * tell: the catalog's "no", or that it does not know. Nothing on its "yes".
 */
export function imagesNote(model: Pick<Model, "info" | "modelId">): string | undefined {
  const takes = takesImages(model);
  if (takes === true) return undefined;
  return takes === false
    ? `${model.modelId} does not take images, by the catalog; it will be told where each one was left out.`
    : `The catalog does not say whether ${model.modelId} takes images; some servers drop them without a word.`;
}

/** Said in place of an image, so the model knows one was there and was not seen. */
export function imageLeftOut(modelId: string): string {
  return `[An image was left out here: ${modelId} does not take images.]`;
}

const MOVED = "(The image follows in the next message.)";
const MOVED_HEADER = "Images from the tool results above:";

export function imagesForModel(messages: ModelMessage[], model: Model): ModelMessage[] {
  if (!messages.some(hasImage)) return messages;
  // Only on the catalog's word: a model it does not know may well see them.
  if (takesImages(model) === false) return messages.map((message) => withoutImages(message, imageLeftOut(model.modelId)));
  if (model.imagesInToolResults === false) return movedOutOfToolResults(messages);
  return messages;
}

function hasImage(message: ModelMessage): boolean {
  if (typeof message.content === "string") return false;
  return (message.content as readonly unknown[]).some(
    (part) => attachmentOf(part) !== undefined || resultParts(part).some((item) => attachmentOf(item) !== undefined),
  );
}

/** The parts of a tool result that carries images; empty for any other part. */
function resultParts(part: unknown): readonly unknown[] {
  const record = part as { type?: unknown; output?: { type?: unknown; value?: unknown } };
  if (record.type !== "tool-result" || record.output?.type !== "content") return [];
  return Array.isArray(record.output.value) ? record.output.value : [];
}

function withoutImages(message: ModelMessage, note: string): ModelMessage {
  if (typeof message.content === "string") return message;
  const content = (message.content as readonly unknown[]).map((part) =>
    attachmentOf(part) === undefined ? withResultText(part, note) : { type: "text", text: note },
  );
  return { ...message, content } as ModelMessage;
}

/** A result's images replaced by `note`, and the result made plain text again. */
function withResultText(part: unknown, note: string): unknown {
  const items = resultParts(part);
  if (!items.some((item) => attachmentOf(item) !== undefined)) return part;
  const text = items
    .map((item) => (attachmentOf(item) === undefined ? String((item as { text?: unknown }).text ?? "") : note))
    .join("\n");
  return { ...(part as object), output: { type: "text", value: text } };
}

/**
 * For an API whose tool message is text only: the images go into a user
 * message right after the results, where that API does take them.
 */
function movedOutOfToolResults(messages: readonly ModelMessage[]): ModelMessage[] {
  return messages.flatMap((message) => {
    if (message.role !== "tool") return [message];
    const images = message.content.flatMap((part) => resultParts(part).filter((item) => attachmentOf(item) !== undefined));
    if (images.length === 0) return [message];
    const results = withoutImages(message, MOVED);
    const carrier: ModelMessage = {
      role: "user",
      content: [
        { type: "text", text: MOVED_HEADER },
        ...images.map((item) => filePart(attachmentOf(item) as NonNullable<ReturnType<typeof attachmentOf>>)),
      ],
    };
    return [results, carrier];
  });
}
