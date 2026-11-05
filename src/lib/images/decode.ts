import convert from "heic-convert";

import { err, ok, type Result } from "../../shared/result";
import { isPixelLimitError, MAX_INPUT_PIXELS, openImage } from "./open";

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

// Every ISOBMFF box is a 4-byte size (counting the header itself) followed by
// a 4-byte type. A size of 1 means the real size is a 64-bit value sitting
// after the type; a size of 0 means "runs to the end of the container".
const BOX_HEADER_BYTES = 8;
const LARGE_SIZE_HEADER_BYTES = 16;

// A FullBox prefixes its payload with a 1-byte version and 3 flag bytes.
const FULL_BOX_PREFIX_BYTES = 4;

// `ispe` is a FullBox whose payload is image_width then image_height, both
// unsigned 32-bit big-endian.
const ISPE_PAYLOAD_BYTES = FULL_BOX_PREFIX_BYTES + 8;

type BoxBounds = {
  type: string;
  /** First byte after the box header (and after a 64-bit largesize). */
  payloadStart: number;
  /** One past the box's last byte, clamped to its container. */
  end: number;
};

/**
 * Walks the ISOBMFF boxes directly inside `[start, end)`, yielding each one's
 * type and bounds.
 *
 * This is a real walk rather than a scan for a literal four-byte type, which
 * matters because these are hostile bytes: `mdat` holds arbitrary compressed
 * payload, so the bytes `ispe` can appear inside it by chance or by design,
 * and a scan would read a fabricated size out of image data.
 *
 * Every declared size is clamped to the container before it is used, so a
 * malformed or hostile size field can never drive a read past the end of the
 * upload. A box whose declared size cannot even cover its own header ends the
 * walk, which is also what guarantees `offset` advances and the loop
 * terminates.
 */
function* childBoxes(
  buf: Buffer,
  start: number,
  end: number,
): Generator<BoxBounds> {
  let offset = start;

  while (offset + BOX_HEADER_BYTES <= end) {
    const declared = buf.readUInt32BE(offset);
    const type = buf.toString("ascii", offset + 4, offset + BOX_HEADER_BYTES);

    let headerBytes = BOX_HEADER_BYTES;
    let size = declared;

    if (declared === 1) {
      if (offset + LARGE_SIZE_HEADER_BYTES > end) {
        return;
      }
      const largeSize = buf.readBigUInt64BE(offset + BOX_HEADER_BYTES);
      const available = BigInt(end - offset);
      size = Number(largeSize > available ? available : largeSize);
      headerBytes = LARGE_SIZE_HEADER_BYTES;
    } else if (declared === 0) {
      size = end - offset;
    }

    if (size < headerBytes) {
      return;
    }

    yield {
      type,
      payloadStart: offset + headerBytes,
      end: Math.min(offset + size, end),
    };

    offset += size;
  }
}

/**
 * The largest canvas, in pixels, that any `ispe` box in this HEIF container
 * declares — or `null` if none could be read.
 *
 * Why this is needed: `limitInputPixels` cannot reach the HEIC path, because
 * `heic-convert` decodes the container itself and sharp only ever sees the
 * JPEG that comes out. And the HEIF decode is driven straight off this
 * declared size: `heic-decode` allocates `new Uint8ClampedArray(width *
 * height * 4)` from it *before* libheif decodes anything, and libheif only
 * then notices that what it decoded is not the size the file signalled.
 *
 * Measured on the 200,538-byte `iphone.heic` with nothing but its declared
 * extents rewritten: 20000x20000 allocates 1,526 MiB, 65535x65535 allocates
 * 16 GiB, and a *single* byte — the top byte of `image_width`, declaring
 * 671,090,080x960 — asks for a 2.6 TB typed array and makes V8 abort the
 * process outright ("Check failed: change_in_bytes < kMaxReasonableBytes",
 * exit 133). That last one is not catchable: the `try/catch` around
 * `convert()` below never runs. So on the upload request path, under open
 * signup, on a 2-4 GB host with Postgres co-resident, one byte in one upload
 * kills the web process and every request in flight with it (NFR-1.5).
 * libheif's own ceiling is 2^30 pixels, 21x this app's, and the allocation
 * happens before even that fires, so it is no protection.
 *
 * The bound is the maximum over *all* `ispe` boxes, not the one belonging to
 * the primary item, for three measured reasons. `heic-decode` decodes
 * `data[0]` — libheif's enumeration order — not the item `pitm` names, so a
 * properly resolved primary is not guaranteed to be the item whose size
 * drives the allocation. A grid image's full canvas is itself an `ispe`
 * among the tiles', and that canvas is exactly what must be bounded.
 * And resolving the primary means parsing `pitm`, `iinf` and `ipma` as well
 * — three times the hostile-byte surface for a weaker bound. The cost of the
 * maximum is that it also refuses a file whose *secondary* image is over the
 * ceiling, but no valid HEIC has a thumbnail or auxiliary image larger than
 * its primary, so that cannot reject a real photo.
 *
 * Zero extents are skipped rather than treated as a size: libheif rejects
 * them itself, cleanly and without allocating (measured). `width * height`
 * cannot overflow into a small number — both are at most 2^32-1, and the
 * product is a double whose relative error is ~1e-16, so it stays far above
 * any plausible ceiling.
 */
function declaredHeifPixels(buf: Buffer): number | null {
  let largest: number | null = null;

  // meta > iprp > ipco > ispe, the only place HEIF puts item properties.
  // `meta` is a FullBox; the other three are plain containers. The depth is
  // fixed at four, so no amount of nesting in the input can drive recursion.
  for (const meta of childBoxes(buf, 0, buf.length)) {
    if (meta.type !== "meta") {
      continue;
    }
    const metaChildren = childBoxes(
      buf,
      meta.payloadStart + FULL_BOX_PREFIX_BYTES,
      meta.end,
    );
    for (const iprp of metaChildren) {
      if (iprp.type !== "iprp") {
        continue;
      }
      for (const ipco of childBoxes(buf, iprp.payloadStart, iprp.end)) {
        if (ipco.type !== "ipco") {
          continue;
        }
        for (const ispe of childBoxes(buf, ipco.payloadStart, ipco.end)) {
          if (
            ispe.type !== "ispe" ||
            ispe.payloadStart + ISPE_PAYLOAD_BYTES > ispe.end
          ) {
            continue;
          }
          const width = buf.readUInt32BE(
            ispe.payloadStart + FULL_BOX_PREFIX_BYTES,
          );
          const height = buf.readUInt32BE(
            ispe.payloadStart + FULL_BOX_PREFIX_BYTES + 4,
          );
          if (width === 0 || height === 0) {
            continue;
          }
          const pixels = width * height;
          if (largest === null || pixels > largest) {
            largest = pixels;
          }
        }
      }
    }
  }

  return largest;
}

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
    // `openImage`'s ceiling cannot reach this path — see `declaredHeifPixels`
    // — so the container's own declared canvas is checked before any byte is
    // handed to libheif. A container with no readable `ispe` is *not* refused
    // on that basis: it must still reach `heic-convert`, or valid files whose
    // properties this parser cannot follow would be rejected. Measured, that
    // pass-through is safe: with both `ispe` boxes renamed away, libheif
    // allocates nothing and produces a degenerate image that
    // `decodeAndMeasure` then rejects.
    const declaredPixels = declaredHeifPixels(input);
    if (declaredPixels !== null && declaredPixels > MAX_INPUT_PIXELS) {
      return err("image_too_large");
    }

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
