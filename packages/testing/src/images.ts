/**
 * Image files small enough to write inline. Only the header is real: the core
 * reads the type and size from it and never decodes the pixels.
 */

/** A PNG of the given size: the signature and an IHDR chunk. */
export function pngBytes(width = 1, height = 1): Uint8Array {
  const bytes = new Uint8Array(33);
  const view = new DataView(bytes.buffer);
  bytes.set([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a], 0);
  view.setUint32(8, 13);
  bytes.set([0x49, 0x48, 0x44, 0x52], 12);
  view.setUint32(16, width);
  view.setUint32(20, height);
  bytes.set([8, 6, 0, 0, 0], 24);
  return bytes;
}

/** A JPEG of the given size: start of image, one metadata segment, a start of frame. */
export function jpegBytes(width = 1, height = 1): Uint8Array {
  const bytes = new Uint8Array([
    0xff, 0xd8, 0xff, 0xe0, 0x00, 0x06, 0x4a, 0x46, 0x49, 0x46, 0xff, 0xc0, 0x00, 0x11, 0x08, 0, 0, 0, 0, 0x03,
  ]);
  const view = new DataView(bytes.buffer);
  view.setUint16(15, height);
  view.setUint16(17, width);
  return bytes;
}

/** The same image as an attachment, base64 as the core keeps it. */
export function pngAttachment(width = 1, height = 1): { data: string; mediaType: string } {
  return { data: Buffer.from(pngBytes(width, height)).toString("base64"), mediaType: "image/png" };
}
