import { openImage } from "./open";

/**
 * A rendered image ready to store: always JPEG, always already measured,
 * so a caller never has to re-open the buffer to learn its own size.
 */
export type Rendition = {
  buffer: Buffer;
  width: number;
  height: number;
  bytes: number;
  contentType: string;
};

/**
 * NFR-3.2's stored-master resolution. The spec's own clarification: uploaded
 * photos are "not kept at full original camera resolution", and "the
 * original" in NFR-3.7 means the un-normalised variant rather than the raw
 * camera file. 2560 px sits above `DISPLAY_LONG_EDGE` — so the master can
 * still drive a re-run of normalisation at full display quality without
 * asking the user to re-photograph the garment — and far below what a phone
 * emits.
 *
 * Measured on this machine, for the 12.2 MP `large-15mb.jpg` fixture:
 * 15,591,647 uploaded bytes become a 2,169,105-byte 2560x1920 master (7.2x
 * smaller), and for real photographic content at 12.4 MP, 4,428,797 bytes
 * become 1,228,776. The old behaviour — storing the upload verbatim — put a
 * single 12 MP photo at 6.5x the infrastructure doc's entire 2.3 MB
 * per-piece budget for all five stored versions.
 */
const MASTER_LONG_EDGE = 2560;
const DISPLAY_LONG_EDGE = 1600;
const THUMBNAIL_LONG_EDGE = 400;
const JPEG_QUALITY = 82;
const JPEG_CONTENT_TYPE = "image/jpeg";

/**
 * Renders `input` to a JPEG whose longer edge is capped at `longEdge`.
 *
 * `.rotate()` with no argument reads the EXIF orientation tag and
 * physically rotates the pixels to match it — passing an angle instead
 * would rotate by that fixed amount regardless of the photo's own
 * orientation, which is not what an upload that might arrive sideways
 * needs. `withoutEnlargement: true` keeps a source image smaller than the
 * cap at its own size rather than upscaling it.
 *
 * Sharp does not copy input metadata (EXIF, ICC, GPS) to its output unless
 * `.withMetadata()` is called, so simply never calling it is what strips
 * EXIF/GPS from every rendition — photos of someone's wardrobe carry
 * location data that has no business leaving this function.
 *
 * The input is opened through `openImage` so the pixel ceiling applies here
 * too. This function decodes as much as `decodeUpload` does, and from Task 11
 * onward the worker feeds it the stored original, so a bound only on the
 * upload path would leave the same decompression bomb reachable here.
 */
async function render(input: Buffer, longEdge: number): Promise<Rendition> {
  const { data, info } = await openImage(input)
    .rotate()
    .resize({
      width: longEdge,
      height: longEdge,
      fit: "inside",
      withoutEnlargement: true,
    })
    .jpeg({ quality: JPEG_QUALITY })
    .toBuffer({ resolveWithObject: true });

  return {
    buffer: data,
    width: info.width,
    height: info.height,
    bytes: data.length,
    contentType: JPEG_CONTENT_TYPE,
  };
}

/**
 * The stored master (NFR-3.2): the `original` version in object storage, and
 * the only one written on the upload request path. Everything `render` does
 * is wanted here too — `.rotate()` bakes the EXIF orientation into the pixels
 * so the stored master is upright (NFR-3.5) and every later rendition
 * inherits that, and not calling `.withMetadata()` means the master carries
 * none of the upload's EXIF, including GPS. Storing the upload verbatim, as
 * this used to, kept both the full camera resolution and the location data.
 *
 * Takes the *decoded* buffer, never the uploaded bytes: for a HEIC upload the
 * decoded buffer is `heic-convert`'s JPEG, and sharp's prebuilt binaries do
 * not reliably carry libheif — which is why `decodeUpload` exists.
 */
export async function renderMaster(input: Buffer): Promise<Rendition> {
  return render(input, MASTER_LONG_EDGE);
}

/** The main display rendition shown in item/outfit views. */
export async function renderDisplay(input: Buffer): Promise<Rendition> {
  return render(input, DISPLAY_LONG_EDGE);
}

/** The small rendition used in grids and lists. */
export async function renderThumbnail(input: Buffer): Promise<Rendition> {
  return render(input, THUMBNAIL_LONG_EDGE);
}
