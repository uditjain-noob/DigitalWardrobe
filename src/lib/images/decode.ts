import sharp from "sharp";
import convert from "heic-convert";

import { err, ok, type Result } from "../../shared/result";

/**
 * A decoded upload, normalised to one of the three formats the rest of the
 * app renders from. HEIC/HEIF input is converted to JPEG here, so by the
 * time a caller has a `DecodedImage` the original container format no
 * longer matters.
 */
export type DecodedImage = {
  buffer: Buffer;
  format: "jpeg" | "png" | "webp";
  width: number;
  height: number;
};

type DecodeError = "unsupported_format" | "corrupt_image";

type SniffedFormat = "jpeg" | "png" | "webp" | "heic";

// ISOBMFF (MP4/HEIF/HEIC/AVIF) containers all start with a `ftyp` box: a
// 4-byte size, the literal "ftyp", then a 4-byte major brand. The brands
// below are the ones libheif/HEIC encoders actually emit; avif/avis are
// deliberately excluded because sharp decodes AVIF natively and that path
// is untested here.
const HEIC_BRANDS = new Set([
  "heic",
  "heix",
  "hevc",
  "hevx",
  "heim",
  "heis",
  "hevm",
  "hevs",
  "mif1",
  "msf1",
]);

/**
 * Determines the real format of `buf` from its magic bytes, never from a
 * declared content type or filename extension — NFR-4.9. `decodeUpload`
 * only ever sees a `Buffer`, so there is no declared type to be tempted by;
 * this function is what makes that true rather than incidental.
 */
function sniffFormat(buf: Buffer): SniffedFormat | null {
  if (buf.length < 12) {
    return null;
  }

  if (buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) {
    return "jpeg";
  }

  if (
    buf[0] === 0x89 &&
    buf[1] === 0x50 &&
    buf[2] === 0x4e &&
    buf[3] === 0x47 &&
    buf[4] === 0x0d &&
    buf[5] === 0x0a &&
    buf[6] === 0x1a &&
    buf[7] === 0x0a
  ) {
    return "png";
  }

  if (
    buf.toString("ascii", 0, 4) === "RIFF" &&
    buf.toString("ascii", 8, 12) === "WEBP"
  ) {
    return "webp";
  }

  if (buf.toString("ascii", 4, 8) === "ftyp") {
    const brand = buf.toString("ascii", 8, 12);
    if (HEIC_BRANDS.has(brand)) {
      return "heic";
    }
  }

  return null;
}

/**
 * Validates that `buf` is actually decodable, not merely that it has a
 * parseable header. `sharp(...).metadata()` only reads the header and
 * succeeds even on a JPEG truncated mid-scan (the dimensions live in an
 * early marker) — forcing a full raw decode is what makes a truncated or
 * otherwise corrupt image genuinely fail here instead of passing through
 * only to blow up later, on the actual rendition render.
 */
async function decodeAndMeasure(
  buf: Buffer,
): Promise<{ width: number; height: number } | null> {
  try {
    const image = sharp(buf);
    const [metadata] = await Promise.all([
      image.metadata(),
      sharp(buf).raw().toBuffer(),
    ]);
    if (!metadata.width || !metadata.height) {
      return null;
    }
    return { width: metadata.width, height: metadata.height };
  } catch {
    return null;
  }
}

/**
 * Decodes an uploaded file into a normalised, known-good image: the real
 * format is detected from content rather than trusted from the caller, and
 * HEIC/HEIF — the format an iPhone uploads by default — is converted to
 * JPEG via `heic-convert` rather than sharp, because sharp's prebuilt
 * binaries do not reliably carry libheif (works on one machine, fails on
 * another).
 */
export async function decodeUpload(
  input: Buffer,
): Promise<Result<DecodedImage, DecodeError>> {
  const sniffed = sniffFormat(input);
  if (sniffed === null) {
    return err("unsupported_format");
  }

  if (sniffed === "heic") {
    let jpegBuffer: Buffer;
    try {
      const converted = await convert({ buffer: input, format: "JPEG" });
      jpegBuffer = Buffer.from(converted);
    } catch {
      return err("corrupt_image");
    }

    const measured = await decodeAndMeasure(jpegBuffer);
    if (measured === null) {
      return err("corrupt_image");
    }
    return ok({
      buffer: jpegBuffer,
      format: "jpeg",
      width: measured.width,
      height: measured.height,
    });
  }

  const measured = await decodeAndMeasure(input);
  if (measured === null) {
    return err("corrupt_image");
  }
  return ok({
    buffer: input,
    format: sniffed,
    width: measured.width,
    height: measured.height,
  });
}
