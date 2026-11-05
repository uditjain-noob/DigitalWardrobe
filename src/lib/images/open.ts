import sharp, { type Sharp } from "sharp";

/**
 * The hard ceiling on how many pixels any image in this app is allowed to
 * have. Every sharp instance in `src/lib/images/` is constructed through
 * `openImage` so that this bound cannot be forgotten at a call site.
 *
 * Why a bound is needed at all: compressed image formats let a tiny file
 * declare an enormous raster, and the decoded raster is what costs memory.
 * Measured on this machine: a 1,045,136-byte PNG at 16383x16383 decodes to
 * a 1,073,610,756-byte (1024 MB) RGBA buffer — ~1000x amplification. Sharp's
 * own default `limitInputPixels` is 0x3FFF^2 = 268,402,689, which is exactly
 * that image's pixel count, so the default never fires on it. Decoding runs
 * in the web process on the upload request path under open signup, on a
 * 2-4 GB host with Postgres co-resident, so an unbounded decode takes the
 * database down with the app (NFR-1.5, "no unusual memory").
 *
 * Why 50 MP: the largest real photo this app expects is the 4032x3024
 * (12.2 MP) `large-15mb.jpg` fixture, so 50 MP is ~4x the biggest phone
 * camera output and leaves plenty of headroom, while a 50 MP RGBA decode is
 * ~200 MB rather than ~1 GB.
 */
export const MAX_INPUT_PIXELS = 50_000_000;

/**
 * The only way images are opened in this app. Keeping the `sharp()`
 * construction in one place is what makes `MAX_INPUT_PIXELS` an invariant
 * rather than a convention — `decode.ts` and `render.ts` both decode pixels,
 * so both need the bound.
 *
 * Sharp enforces the limit while parsing the header, before allocating any
 * pixel buffer (measured: rejecting the 16383x16383 PNG above costs 2 ms and
 * 0 MB of external memory), so an over-limit image is refused rather than
 * survived.
 */
export function openImage(buf: Buffer): Sharp {
  return sharp(buf, { limitInputPixels: MAX_INPUT_PIXELS });
}

// Sharp/libvips raises this for `limitInputPixels` specifically — measured
// verbatim against sharp 0.35.5 / libvips 8.18.7. `decode.ts` has a test
// asserting that an over-limit image reports `image_too_large`, so if a
// future sharp renames this message the test goes red rather than the error
// code quietly degrading back to "your image is damaged".
const PIXEL_LIMIT_MESSAGE = "Input image exceeds pixel limit";

/**
 * Tells "this image has too many pixels" apart from "this image is corrupt".
 * Both arrive as a thrown error from the same sharp call, and conflating
 * them would tell a user that a perfectly valid photo is damaged — which
 * sends them off to re-take a photo that was never the problem.
 */
export function isPixelLimitError(error: unknown): boolean {
  return error instanceof Error && error.message.includes(PIXEL_LIMIT_MESSAGE);
}
