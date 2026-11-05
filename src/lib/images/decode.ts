import convert from "heic-convert";

import { err, ok, type Result } from "../../shared/result";
import { isPixelLimitError, openImage } from "./open";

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

export type DecodeError =
  | "unsupported_format"
  | "corrupt_image"
  | "image_too_large";

type SniffedFormat = "jpeg" | "png" | "webp" | "heic";

// ISOBMFF (MP4/HEIF/HEIC/AVIF) containers all start with a `ftyp` box: a
// 4-byte size, the literal "ftyp", a 4-byte major brand, a 4-byte minor
// version, and then a list of 4-byte compatible brands filling the rest of
// the box.
//
// These brands name HEVC-coded HEIF specifically, so seeing one is proof the
// payload is something `heic-convert` can decode.
const HEVC_BRANDS = new Set([
  "heic",
  "heix",
  "hevc",
  "hevx",
  "heim",
  "heis",
  "hevm",
  "hevs",
]);

// `mif1`/`msf1` are the *generic* MIAF image/sequence brands: they say "this
// is an ISOBMFF image container" and nothing about the codec inside. They
// cannot simply be treated as HEIC (a `mif1`-branded AVIF is legal under
// MIAF, and sending one to heic-convert fails inside libheif with "Support
// for this compression format has not been built in: AV1", which would be
// reported as a damaged file rather than an unsupported format). They also
// cannot simply be dropped: `iphone.heic`'s own major brand is `mif1`, with
// `heic` and `hevc` appearing only in its compatible-brands list. So a
// generic brand defers the decision to those compatible brands.
const GENERIC_ISOBMFF_BRANDS = new Set(["mif1", "msf1"]);

// 32px on the long edge: enough to make libjpeg/libpng/libwebp walk the
// entire entropy-coded payload (which is what detects truncation and bit
// rot) without materialising a full-size raster.
const VALIDATION_DECODE_EDGE = 32;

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
    const major = buf.toString("ascii", 8, 12);
    if (HEVC_BRANDS.has(major)) {
      return "heic";
    }
    if (GENERIC_ISOBMFF_BRANDS.has(major) && hasHevcCompatibleBrand(buf)) {
      return "heic";
    }
  }

  return null;
}

/**
 * Reads the `ftyp` box's compatible-brands list and reports whether any of
 * them names HEVC-coded HEIF. The declared box size is clamped to the buffer
 * length so a malformed or hostile size field cannot drive a read past the
 * end of the upload.
 */
function hasHevcCompatibleBrand(buf: Buffer): boolean {
  const declaredSize = buf.readUInt32BE(0);
  const end = Math.min(declaredSize, buf.length);

  for (let offset = 16; offset + 4 <= end; offset += 4) {
    if (HEVC_BRANDS.has(buf.toString("ascii", offset, offset + 4))) {
      return true;
    }
  }

  return false;
}

/**
 * Validates that `buf` is actually decodable, not merely that it has a
 * parseable header. `metadata()` only reads the header and succeeds even on
 * a JPEG truncated mid-scan (the dimensions live in an early marker), so
 * real pixel work is what makes a truncated or otherwise corrupt image fail
 * here instead of passing through only to blow up later, on the actual
 * rendition render.
 *
 * That pixel work is done at a small `resize` rather than at full size.
 * Measured: the decode still walks the whole entropy-coded payload, so
 * `truncated.jpg` still throws "premature end of JPEG image" and all five
 * single-flipped-bit variants of `upright.jpg` are still rejected with
 * exactly the same verdict as a full-size decode — while peak memory drops
 * by more than an order of magnitude. Together with `openImage`'s pixel
 * ceiling that is what keeps this safe to run on the request path.
 *
 * The two sharp instances are deliberate: the resized decode's own `info`
 * reports the *resized* dimensions, so the image's true size must still come
 * from `metadata()`. `metadata()` is header-only, so parsing the container
 * twice is cheap.
 */
async function decodeAndMeasure(
  buf: Buffer,
): Promise<
  Result<
    { width: number; height: number },
    "corrupt_image" | "image_too_large"
  >
> {
  try {
    const [metadata] = await Promise.all([
      openImage(buf).metadata(),
      openImage(buf)
        .resize(VALIDATION_DECODE_EDGE, VALIDATION_DECODE_EDGE, {
          fit: "inside",
        })
        .raw()
        .toBuffer(),
    ]);
    if (!metadata.width || !metadata.height) {
      return err("corrupt_image");
    }
    return ok({ width: metadata.width, height: metadata.height });
  } catch (error) {
    // A file refused for having too many pixels is a valid file, and saying
    // "damaged" about it would send the user to re-take a good photo.
    return err(isPixelLimitError(error) ? "image_too_large" : "corrupt_image");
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
    if (!measured.ok) {
      return measured;
    }
    return ok({
      buffer: jpegBuffer,
      format: "jpeg",
      width: measured.value.width,
      height: measured.value.height,
    });
  }

  const measured = await decodeAndMeasure(input);
  if (!measured.ok) {
    return measured;
  }
  return ok({
    buffer: input,
    format: sniffed,
    width: measured.value.width,
    height: measured.value.height,
  });
}
