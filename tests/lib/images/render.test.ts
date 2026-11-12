import { readFileSync } from "node:fs";
import path from "node:path";

import sharp from "sharp";
import { describe, expect, it } from "vitest";

import {
  measureUpright,
  renderDisplay,
  renderMaster,
  renderThumbnail,
} from "../../../src/lib/images/render";

const FIXTURES_DIR = path.join(__dirname, "../../fixtures");

function fixture(name: string): Buffer {
  return readFileSync(path.join(FIXTURES_DIR, name));
}

describe("renderMaster", () => {
  // NFR-3.2: the stored master is downscaled on ingest. Asserted as an
  // interval, not a ceiling, because both directions are mistakes: above
  // 2560 px it is no longer downscaled, and at or below the 1600 px display
  // edge it stops being a useful master for re-running normalisation.
  it("caps the master long edge at 2560px, above the display edge", async () => {
    const master = await renderMaster(fixture("large-15mb.jpg"));

    expect(Math.max(master.width, master.height)).toBe(2560);
    const display = await renderDisplay(fixture("large-15mb.jpg"));
    expect(Math.max(master.width, master.height)).toBeGreaterThan(
      Math.max(display.width, display.height),
    );
  });

  // The whole point of the downscale, stated as a number. The fixture is
  // 4032x3024 (12.2 MP) and 15,591,647 bytes — its content is synthetic
  // high-entropy noise, so this is a pessimistic case for compression, and
  // the margin is still large.
  it("shrinks a 12 MP upload by several times", async () => {
    const uploaded = fixture("large-15mb.jpg");
    const master = await renderMaster(uploaded);

    expect(master.bytes).toBeLessThan(uploaded.length / 4);
    // And not by discarding the photo: 2560x1920 at JPEG q82 cannot be a
    // handful of bytes.
    expect(master.bytes).toBeGreaterThan(500_000);
  });

  it("does not upscale an upload smaller than the master edge", async () => {
    const master = await renderMaster(fixture("upright.jpg"));

    expect(master.width).toBe(800);
    expect(master.height).toBe(600);
  });

  // The master is what Task 11's worker and plan 3's matting provider read,
  // so it has to be upright and metadata-free in its own right — a later
  // rendition cannot recover orientation from EXIF the master no longer has,
  // and GPS in the master would be GPS in object storage.
  it("stores the master upright and without EXIF", async () => {
    const master = await renderMaster(fixture("rotated-90.jpg"));
    const metadata = await sharp(master.buffer).metadata();

    const input = await sharp(fixture("rotated-90.jpg")).metadata();
    expect(input.orientation).toBe(6);
    expect(input.exif).toBeDefined();

    // Orientation 6 on 600x800 raw pixels means the upright photo is 800x600.
    expect(metadata.width).toBe(800);
    expect(metadata.height).toBe(600);
    expect(metadata.orientation).toBeUndefined();
    expect(metadata.exif).toBeUndefined();
  });

  it("always reports JPEG", async () => {
    const master = await renderMaster(fixture("photo.png"));

    expect(master.contentType).toBe("image/jpeg");
    expect(master.bytes).toBe(master.buffer.length);
    const metadata = await sharp(master.buffer).metadata();
    expect(metadata.format).toBe("jpeg");
  });
});

describe("renderDisplay / renderThumbnail", () => {
  // Review Focus 1 / NFR-3.5: `rotated-90.jpg` genuinely carries EXIF
  // orientation 6 on raw pixels of 600x800 (verified at fixture-build
  // time via sharp's own metadata()). If `.rotate()` were a no-op, this
  // rendition would come out 600x800 (scaled), not matching upright.jpg's
  // 800x600 — so this proves the rotation is actually applied rather than
  // merely passing on a file that happened to need none.
  it("applies EXIF orientation so a rotated photo comes out upright", async () => {
    const upright = await renderDisplay(fixture("upright.jpg"));
    const rotated = await renderDisplay(fixture("rotated-90.jpg"));

    expect(rotated.width).toBe(upright.width);
    expect(rotated.height).toBe(upright.height);
  });

  it("caps the display long edge at 1600px", async () => {
    const result = await renderDisplay(fixture("large-15mb.jpg"));
    expect(Math.max(result.width, result.height)).toBeLessThanOrEqual(1600);
  });

  it("caps the thumbnail long edge at 400px", async () => {
    const result = await renderThumbnail(fixture("large-15mb.jpg"));
    expect(Math.max(result.width, result.height)).toBeLessThanOrEqual(400);
  });

  it("does not upscale an image smaller than the cap", async () => {
    const small = await sharp({
      create: {
        width: 100,
        height: 80,
        channels: 3,
        background: { r: 50, g: 50, b: 50 },
      },
    })
      .jpeg()
      .toBuffer();

    const result = await renderThumbnail(small);

    expect(result.width).toBe(100);
    expect(result.height).toBe(80);
  });

  it("reports bytes matching the buffer length", async () => {
    const result = await renderDisplay(fixture("upright.jpg"));
    expect(result.bytes).toBe(result.buffer.length);
  });

  // NFR-4.5-adjacent concern, generalised to every photo: EXIF can carry
  // GPS coordinates, so renditions must carry none of the input's EXIF at
  // all, not just no orientation tag. Built in-test (orientation 6 plus a
  // stand-in location-bearing tag) rather than as a static fixture, since
  // the thing under test is sharp's own metadata-stripping behaviour, not
  // a particular file.
  it("strips EXIF from renditions", async () => {
    const withExif = await sharp({
      create: {
        width: 300,
        height: 200,
        channels: 3,
        background: { r: 10, g: 20, b: 30 },
      },
    })
      .withExif({
        IFD0: { Make: "Apple", GPSLatitude: "37.7749 N" },
      })
      .withMetadata({ orientation: 6 })
      .jpeg()
      .toBuffer();

    // Confirm the input genuinely carries what we think it does, so the
    // assertion below proves stripping rather than an accident of input
    // that never had anything to strip.
    const inputMetadata = await sharp(withExif).metadata();
    expect(inputMetadata.orientation).toBe(6);
    expect(inputMetadata.exif).toBeDefined();

    const result = await renderDisplay(withExif);
    const outputMetadata = await sharp(result.buffer).metadata();

    expect(outputMetadata.exif).toBeUndefined();
    expect(outputMetadata.orientation).toBeUndefined();
  });
});

// Added by Task 11: the worker fills `photos.width`/`height` from this, and
// those columns sit beside `originalBytes` — so they have to describe the
// stored master, post-rotation, without decoding it again.
describe("measureUpright", () => {
  it("reports the dimensions a photo is displayed at, not the raw ones", async () => {
    // `rotated-90.jpg` is a 600x800 file with EXIF orientation 6, so its raw
    // header and its upright size disagree — which is the whole point.
    const sideways = fixture("rotated-90.jpg");
    const raw = await sharp(sideways).metadata();
    expect(raw.width).toBe(600);
    expect(raw.orientation).toBe(6);

    expect(await measureUpright(sideways)).toEqual({ width: 800, height: 600 });
  });

  it("agrees with what render actually produces", async () => {
    // The property that matters: the number recorded for a stored object is
    // the number that object's pixels have. Pinned against `render` itself,
    // for both an EXIF-bearing input and the EXIF-free master the worker
    // really sees, so neither branch can drift.
    for (const name of ["rotated-90.jpg", "upright.jpg", "photo.png"]) {
      const master = await renderMaster(fixture(name));
      expect(await measureUpright(master.buffer)).toEqual({
        width: master.width,
        height: master.height,
      });
      const rendered = await renderDisplay(fixture(name));
      const measured = await measureUpright(fixture(name));
      expect(measured.width / measured.height).toBeCloseTo(
        rendered.width / rendered.height,
        2,
      );
    }
  });

  it("rejects bytes that are not an image at all", async () => {
    await expect(measureUpright(fixture("not-an-image.pdf"))).rejects.toThrow();
  });

  it("is header-only, so a truncated image still measures", async () => {
    // Measured, and worth pinning rather than discovering later: `truncated`
    // ends mid-scan but its dimensions live in an early marker, so this
    // returns 400x300 while `renderDisplay` on the same bytes throws
    // `premature end of JPEG image`. So this function is not a validity
    // check, and the worker must not use it as one — it renders first and
    // only records what it measured once both renditions exist.
    expect(await measureUpright(fixture("truncated.jpg"))).toEqual({
      width: 400,
      height: 300,
    });
    await expect(renderDisplay(fixture("truncated.jpg"))).rejects.toThrow(
      /premature end of JPEG/,
    );
  });
});
