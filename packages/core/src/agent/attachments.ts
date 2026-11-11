import { Buffer } from "node:buffer";
import { AgentError } from "../errors";
import { formatBytes } from "../units";

/**
 * Images handed to the model, by the user or by a tool. One form from entry to
 * log: base64 text, because the log is JSON and every vendor takes base64.
 */

export interface Attachment {
  /** Base64, without a `data:` prefix. */
  data: string;
  /** One of `IMAGE_MEDIA_TYPES`. */
  mediaType: string;
}

/** What a host sends: text, or text with attachments. No attachments is plain text. */
export type Prompt = string | { text: string; attachments?: readonly Attachment[] };

/** A prompt as the core hands it back: queued, recalled, starting a turn. */
export interface UserInput {
  text: string;
  attachments: readonly Attachment[];
}

export interface ImageInfo {
  mediaType: string;
  width: number;
  height: number;
  /** Of the image itself, not of its base64. */
  bytes: number;
}

export const IMAGE_MEDIA_TYPES = ["image/png", "image/jpeg", "image/gif", "image/webp"] as const;

/** Anthropic's, the strictest of the vendors; it counts the base64 text. */
export const MAX_IMAGE_BASE64 = 5 * 1024 * 1024;

/** Anthropic refuses an image with a longer side. */
export const MAX_IMAGE_SIDE = 8_000;

const BASE64 = /^[A-Za-z0-9+/]*={0,2}$/;

/** Plain text and an object with no attachments become the same thing. */
export function toUserInput(prompt: Prompt): UserInput {
  if (typeof prompt === "string") return { text: prompt, attachments: [] };
  const attachments = prompt.attachments ?? [];
  for (const attachment of attachments) imageInfo(attachment);
  return { text: prompt.text, attachments };
}

/** Throws `attachment/too-large` for an image of this many bytes, before anybody reads them. */
export function checkImageSize(bytes: number): void {
  const encoded = 4 * Math.ceil(bytes / 3);
  if (encoded > MAX_IMAGE_BASE64) throw tooLarge(encoded);
}

/** Whether a file's first bytes are those of an image `imageFromBytes` takes. */
export function looksLikeImage(start: Uint8Array): boolean {
  const b = Buffer.from(start.buffer, start.byteOffset, start.byteLength);
  if (b.length >= 8 && b.readUInt32BE(0) === 0x89504e47 && b.readUInt32BE(4) === 0x0d0a1a0a) return true;
  if (b.length >= 6 && (b.toString("latin1", 0, 6) === "GIF87a" || b.toString("latin1", 0, 6) === "GIF89a")) return true;
  if (b.length >= 3 && b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff) return true;
  return b.length >= 12 && b.toString("latin1", 0, 4) === "RIFF" && b.toString("latin1", 8, 12) === "WEBP";
}

/** Bytes from a clipboard or a file, checked and turned into an attachment. */
export function imageFromBytes(bytes: Uint8Array): Attachment {
  checkImageSize(bytes.length);
  const image = sniff(bytes);
  if (image === undefined) throw unsupported();
  checkSides(image);
  return { data: Buffer.from(bytes).toString("base64"), mediaType: image.mediaType };
}

/**
 * What an attachment holds, read from its bytes. Throws when it is not an image
 * the vendors take, or when `mediaType` says something else than the bytes do.
 */
export function imageInfo(attachment: Attachment): ImageInfo {
  if (attachment.data.length > MAX_IMAGE_BASE64) throw tooLarge(attachment.data.length);
  if (attachment.data.startsWith("data:")) {
    throw new AgentError("attachment/invalid", "Attachment data must be base64 without a `data:` prefix.");
  }
  if (attachment.data.length % 4 !== 0 || !BASE64.test(attachment.data)) {
    throw new AgentError("attachment/invalid", "Attachment data is not base64.");
  }

  const bytes = Buffer.from(attachment.data, "base64");
  const image = sniff(bytes);
  if (image === undefined) throw unsupported();
  const said = attachment.mediaType.toLowerCase() === "image/jpg" ? "image/jpeg" : attachment.mediaType.toLowerCase();
  if (said !== image.mediaType) {
    throw new AgentError(
      "attachment/invalid",
      `The attachment says ${attachment.mediaType}, but its data is ${image.mediaType}.`,
      { details: { mediaType: attachment.mediaType, actual: image.mediaType } },
    );
  }
  checkSides(image);
  return { ...image, bytes: bytes.length };
}

/** "image/png, 1280×720, 96 KB": how a person or a model is told about one. */
export function describeImage(info: ImageInfo): string {
  return `${info.mediaType}, ${String(info.width)}×${String(info.height)}, ${formatBytes(info.bytes)}`;
}

function tooLarge(encoded: number): AgentError {
  return new AgentError(
    "attachment/too-large",
    `The image is ${formatBytes(encoded)} as base64; the limit is ${formatBytes(MAX_IMAGE_BASE64)}.`,
    { details: { bytes: encoded, limit: MAX_IMAGE_BASE64 } },
  );
}

function unsupported(): AgentError {
  return new AgentError("attachment/unsupported-type", "Only PNG, JPEG, GIF and WebP images can be attached.");
}

function checkSides(image: { width: number; height: number }): void {
  if (image.width <= MAX_IMAGE_SIDE && image.height <= MAX_IMAGE_SIDE) return;
  throw new AgentError(
    "attachment/too-large",
    `The image is ${String(image.width)}×${String(image.height)}; neither side may exceed ${String(MAX_IMAGE_SIDE)} pixels.`,
    { details: { width: image.width, height: image.height, limit: MAX_IMAGE_SIDE } },
  );
}

type Sniffed = Omit<ImageInfo, "bytes">;

/** The type and size from the header, so a renamed file or a wrong label is caught. */
function sniff(bytes: Uint8Array): Sniffed | undefined {
  const b = Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  if (b.length >= 24 && b.readUInt32BE(0) === 0x89504e47 && b.readUInt32BE(4) === 0x0d0a1a0a) {
    return { mediaType: "image/png", width: b.readUInt32BE(16), height: b.readUInt32BE(20) };
  }
  if (b.length >= 10 && (b.toString("latin1", 0, 6) === "GIF87a" || b.toString("latin1", 0, 6) === "GIF89a")) {
    return { mediaType: "image/gif", width: b.readUInt16LE(6), height: b.readUInt16LE(8) };
  }
  if (b.length >= 3 && b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff) return jpeg(b);
  if (b.length >= 30 && b.toString("latin1", 0, 4) === "RIFF" && b.toString("latin1", 8, 12) === "WEBP") {
    return webp(b);
  }
  return undefined;
}

/** The size lives in the first start-of-frame segment, after any metadata. */
function jpeg(b: Buffer): Sniffed | undefined {
  let at = 2;
  while (at + 9 < b.length) {
    if (b[at] !== 0xff) {
      at += 1;
      continue;
    }
    const marker = b[at + 1] as number;
    // Fill bytes, and markers that carry no length.
    if (marker === 0xff) {
      at += 1;
      continue;
    }
    if (marker === 0x01 || (marker >= 0xd0 && marker <= 0xd8)) {
      at += 2;
      continue;
    }
    const isFrame = marker >= 0xc0 && marker <= 0xcf && marker !== 0xc4 && marker !== 0xc8 && marker !== 0xcc;
    if (isFrame) {
      return { mediaType: "image/jpeg", width: b.readUInt16BE(at + 7), height: b.readUInt16BE(at + 5) };
    }
    at += 2 + b.readUInt16BE(at + 2);
  }
  return undefined;
}

function webp(b: Buffer): Sniffed | undefined {
  const chunk = b.toString("latin1", 12, 16);
  if (chunk === "VP8 ") {
    return { mediaType: "image/webp", width: b.readUInt16LE(26) & 0x3fff, height: b.readUInt16LE(28) & 0x3fff };
  }
  if (chunk === "VP8L") {
    const b1 = b[21] as number;
    const b2 = b[22] as number;
    const b3 = b[23] as number;
    const b4 = b[24] as number;
    return {
      mediaType: "image/webp",
      width: 1 + (((b2 & 0x3f) << 8) | b1),
      height: 1 + (((b4 & 0x0f) << 10) | (b3 << 2) | ((b2 & 0xc0) >> 6)),
    };
  }
  if (chunk === "VP8X") {
    return { mediaType: "image/webp", width: 1 + b.readUIntLE(24, 3), height: 1 + b.readUIntLE(27, 3) };
  }
  return undefined;
}
