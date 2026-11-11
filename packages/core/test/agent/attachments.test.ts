import { describe, expect, test } from "bun:test";
import { jpegBytes, pngAttachment, pngBytes } from "@wraith-ai/testing";
import {
  MAX_IMAGE_BASE64,
  describeImage,
  imageFromBytes,
  imageInfo,
  looksLikeImage,
  toUserInput,
} from "../../src/agent/attachments";
import { AgentError } from "../../src/errors";

function codeOf(run: () => unknown): string | undefined {
  try {
    run();
  } catch (error) {
    return error instanceof AgentError ? error.code : "not an AgentError";
  }
  return undefined;
}

describe("imageFromBytes", () => {
  test("names the type from the bytes and keeps them as base64", () => {
    const image = imageFromBytes(pngBytes(1280, 720));
    expect(image.mediaType).toBe("image/png");
    expect(Buffer.from(image.data, "base64")).toEqual(Buffer.from(pngBytes(1280, 720)));
  });

  test("reads a JPEG's size past its metadata", () => {
    expect(imageInfo(imageFromBytes(jpegBytes(800, 600)))).toEqual({
      mediaType: "image/jpeg",
      width: 800,
      height: 600,
      bytes: jpegBytes().length,
    });
  });

  test("refuses what is not an image the vendors take", () => {
    expect(codeOf(() => imageFromBytes(new TextEncoder().encode("hello")))).toBe("attachment/unsupported-type");
  });

  test("refuses an image over the limit before encoding it", () => {
    const big = new Uint8Array(MAX_IMAGE_BASE64);
    big.set(pngBytes(), 0);
    expect(codeOf(() => imageFromBytes(big))).toBe("attachment/too-large");
  });

  test("refuses a side longer than any vendor takes", () => {
    expect(codeOf(() => imageFromBytes(pngBytes(9_000, 100)))).toBe("attachment/too-large");
  });
});

describe("imageInfo", () => {
  test("says what the attachment holds", () => {
    expect(describeImage(imageInfo(pngAttachment(1280, 720)))).toBe("image/png, 1280×720, 33 B");
  });

  test("a label that disagrees with the bytes is an error, not a guess", () => {
    expect(codeOf(() => imageInfo({ ...pngAttachment(), mediaType: "image/jpeg" }))).toBe("attachment/invalid");
  });

  test("takes image/jpg for image/jpeg", () => {
    const jpeg = imageFromBytes(jpegBytes());
    expect(imageInfo({ ...jpeg, mediaType: "image/jpg" }).mediaType).toBe("image/jpeg");
  });

  test("a data URL is refused with what to send instead", () => {
    const error = (() => {
      try {
        imageInfo({ data: `data:image/png;base64,${pngAttachment().data}`, mediaType: "image/png" });
      } catch (thrown) {
        return thrown as AgentError;
      }
      return undefined;
    })();
    expect(error?.code).toBe("attachment/invalid");
    expect(error?.message).toContain("without a `data:` prefix");
  });

  test("text that is not base64 is refused", () => {
    expect(codeOf(() => imageInfo({ data: "not base64!", mediaType: "image/png" }))).toBe("attachment/invalid");
  });
});

describe("toUserInput", () => {
  test("plain text and an object without attachments are the same prompt", () => {
    expect(toUserInput("hi")).toEqual({ text: "hi", attachments: [] });
    expect(toUserInput({ text: "hi" })).toEqual({ text: "hi", attachments: [] });
  });

  test("checks every attachment", () => {
    expect(codeOf(() => toUserInput({ text: "hi", attachments: [{ data: "AAAA", mediaType: "image/png" }] }))).toBe(
      "attachment/unsupported-type",
    );
  });
});

test("looksLikeImage knows the four types by their first bytes", () => {
  expect(looksLikeImage(pngBytes())).toBe(true);
  expect(looksLikeImage(jpegBytes())).toBe(true);
  expect(looksLikeImage(new TextEncoder().encode("GIF89a"))).toBe(true);
  expect(looksLikeImage(new TextEncoder().encode("RIFF\0\0\0\0WEBP"))).toBe(true);
  expect(looksLikeImage(new TextEncoder().encode("plain text"))).toBe(false);
});
