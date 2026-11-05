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

/** The main display rendition shown in item/outfit views. */
export async function renderDisplay(input: Buffer): Promise<Rendition> {
  return render(input, DISPLAY_LONG_EDGE);
}

/** The small rendition used in grids and lists. */
export async function renderThumbnail(input: Buffer): Promise<Rendition> {
  return render(input, THUMBNAIL_LONG_EDGE);
}
