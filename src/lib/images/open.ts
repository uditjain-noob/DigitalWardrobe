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
 * Why 80 MP, not the 50 MP fix round 1 chose: 50,000,000 sits *inside* the
 * output range of shipping phone cameras rather than above it, so a stock
 * full-resolution photo from a current flagship was refused as
 * `image_too_large`. Verified against devicespecifications.com and vendor
 * spec pages, 2026-11-05:
 *
 *   Pixel 9 Pro main camera   8160 x 6144 = 50,135,040 px  (50.1 MP) — was refused by 50 MP, accepted by 80 MP
 *   iPhone 48 MP sensor       8064 x 6048 = 48,771,072 px  (48.8 MP) — accepted by both
 *   64 MP sensor class        9248 x 6936 = 64,150,528 px  (64.2 MP) — accepted by 80 MP only
 *   108 MP sensor class      12032 x 9024 = 108,544,768 px (108.5 MP) — refused by 80 MP too
 *   200 MP sensor class      16320 x12240 = 199,756,800 px (199.8 MP) — refused by 80 MP too
 *
 * 80 MP clears every shipping phone sensor found with real headroom (the
 * 64 MP class has 25% to spare) while still refusing the 108 MP and 200 MP
 * classes — and NFR-3.4's 15 MB byte cap refuses those independently of
 * this ceiling anyway: a full-resolution 108 MP or 200 MP file routinely
 * exceeds 15 MB (they are usually shot through a pixel-binning mode that
 * emits a much smaller file instead), so the two bounds agree rather than
 * conflict. A PNG has no shrink-on-load path, so it is the worst case for
 * what this ceiling actually costs: measured (not just `80,000,000 * 3`
 * bytes of theoretical raw RGB, which would be ~229 MiB — V8's actual
 * `external` delta ran lower, ~191 MiB, repeatably), decoding a legitimate
 * 80 MP RGB PNG at the ceiling costs ~191 MiB / ~54ms wall, and refusing one
 * that exceeds it (a 10000x8100 = 81 MP PNG, same construction) still costs
 * ~0 MiB / ~1ms, unchanged in kind from the 50 MP ceiling's refusal cost.
 */
export const MAX_INPUT_PIXELS = 80_000_000;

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
