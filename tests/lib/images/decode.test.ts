import { readFileSync } from "node:fs";
import path from "node:path";

import sharp from "sharp";
import { describe, expect, it } from "vitest";

import { decodeUpload } from "../../../src/lib/images/decode";
import { MAX_INPUT_PIXELS } from "../../../src/lib/images/open";

const FIXTURES_DIR = path.join(__dirname, "../../fixtures");

function fixture(name: string): Buffer {
  return readFileSync(path.join(FIXTURES_DIR, name));
}

// A deliberately separate, minimal ISOBMFF walk, so the HEIC bomb below is
// located by parsing rather than by hardcoded offsets (which would silently
// stop patching anything if the fixture were ever replaced) — and so it does
// not lean on the production walker it is meant to be testing. It only has
// to cope with one real fixture, so it handles neither 64-bit largesize nor
// size-0 boxes.
function* boxesIn(buf: Buffer, start: number, end: number) {
  let offset = start;
  while (offset + 8 <= end) {
    const size = buf.readUInt32BE(offset);
    const type = buf.toString("ascii", offset + 4, offset + 8);
    if (size < 8 || offset + size > end) {
      return;
    }
    yield { type, payloadStart: offset + 8, end: offset + size };
    offset += size;
  }
}

/**
 * Offsets of the `image_width` field of every `ispe` box in a HEIF container
 * (`image_height` is the next four bytes). `ispe` lives at meta > iprp > ipco
 * and is a FullBox, hence the 4-byte skips.
 */
function ispeExtentOffsets(buf: Buffer): number[] {
  const found: number[] = [];
  for (const meta of boxesIn(buf, 0, buf.length)) {
    if (meta.type !== "meta") continue;
    for (const iprp of boxesIn(buf, meta.payloadStart + 4, meta.end)) {
      if (iprp.type !== "iprp") continue;
      for (const ipco of boxesIn(buf, iprp.payloadStart, iprp.end)) {
        if (ipco.type !== "ipco") continue;
        for (const ispe of boxesIn(buf, ipco.payloadStart, ipco.end)) {
          if (ispe.type === "ispe") found.push(ispe.payloadStart + 4);
        }
      }
    }
  }
  return found;
}

describe("decodeUpload", () => {
  // The asserted `format` matters: for PNG and WebP it comes from
  // `sniffFormat`'s magic-byte inspection rather than from sharp, so without
  // it a sniffer that labelled every upload `jpeg` would keep this green.
  it.each([
    ["upright.jpg", "jpeg"],
    ["photo.png", "png"],
    ["photo.webp", "webp"],
  ])("accepts %s", async (name, expected) => {
    const result = await decodeUpload(fixture(name));
    expect(result.ok).toBe(true);
    expect(result.ok && result.value.format).toBe(expected);
  });

  // Review Focus 1: a real HEIC from an iPhone must come out as a jpeg,
  // since nothing downstream renders HEIC. See the report for how this
  // fixture — a genuine HEVC-coded HEIC container, not a re-wrapped
  // JPEG — was obtained and verified.
  it("converts HEIC to jpeg", async () => {
    const result = await decodeUpload(fixture("iphone.heic"));
    expect(result.ok).toBe(true);
    expect(result.ok && result.value.format).toBe("jpeg");
    expect(result.ok && result.value.width).toBeGreaterThan(0);
    expect(result.ok && result.value.height).toBeGreaterThan(0);
  });

  // NFR-3.4's 15MB cap is enforced by Task 10 before this is ever called;
  // decodeUpload's own job is just to not choke on a file at that size.
  it("accepts a 15MB jpeg", async () => {
    const result = await decodeUpload(fixture("large-15mb.jpg"));
    expect(result.ok).toBe(true);
  });

  // Review Focus 2 / NFR-4.9: the format comes from content inspection,
  // never from the filename or a declared content type — decodeUpload
  // only ever receives bytes, so there is nothing else it could trust.
  it("refuses a pdf renamed as .jpg", async () => {
    const result = await decodeUpload(fixture("not-an-image.pdf"));
    expect(result.ok).toBe(false);
    expect(!result.ok && result.error).toBe("unsupported_format");
  });

  // Review Focus 2: content inspection must catch a file that is genuinely
  // the right format but cut off partway through — not just a different
  // format entirely. See the report for how this fixture was produced and
  // verified to genuinely fail to decode.
  it("refuses a truncated jpeg", async () => {
    const result = await decodeUpload(fixture("truncated.jpg"));
    expect(result.ok).toBe(false);
    expect(!result.ok && result.error).toBe("corrupt_image");
  });

  it("refuses an empty buffer", async () => {
    const result = await decodeUpload(Buffer.alloc(0));
    expect(result.ok).toBe(false);
    expect(!result.ok && result.error).toBe("unsupported_format");
  });

  // AVIF is not an accepted format (NFR-3.4), so it is refused either way —
  // what this pins down is the *code*, which Task 16 turns into prose. AVIF
  // and HEIC share the ISOBMFF `ftyp` container, and `mif1` is the generic
  // MIAF brand both are allowed to declare as their major brand: the HEIC
  // fixture declares `mif1` and some AVIF encoders do too. Treating `mif1`
  // as HEIC on its own sends an AVIF into libheif, which fails for lack of
  // an AV1 decoder and reads as a damaged file — telling the user to re-take
  // a photo that was never damaged.
  it("refuses avif as an unsupported format whatever its major brand", async () => {
    const avif = await sharp({
      create: {
        width: 200,
        height: 150,
        channels: 3,
        background: "#808080",
      },
    })
      .avif()
      .toBuffer();
    expect(avif.toString("ascii", 8, 12)).toBe("avif");

    // Same file, major brand rewritten to the generic MIAF brand. Its
    // compatible-brands list still names avif/miaf and never heic/hevc,
    // which is what the sniffer must notice.
    const genericBrand = Buffer.from(avif);
    genericBrand.write("mif1", 8, "ascii");

    for (const buf of [avif, genericBrand]) {
      const result = await decodeUpload(buf);
      expect(result.ok).toBe(false);
      expect(!result.ok && result.error).toBe("unsupported_format");
    }
  });

  // A small file may declare an enormous raster; the decoded raster is what
  // costs memory, and decoding happens in the web process on the upload
  // request path (NFR-1.5). 8000x7000 = 56,000,000 px is over this app's
  // 50 MP ceiling but well under sharp's own 268,402,689 default, so a green
  // assertion here proves it is *this* app's bound that fired. The error
  // must not be `corrupt_image`: the file is perfectly valid.
  it("refuses an image with more pixels than the ceiling", async () => {
    const tooManyPixels = await sharp({
      create: {
        width: 8000,
        height: 7000,
        channels: 3,
        background: "#808080",
      },
    })
      .png()
      .toBuffer();
    expect(8000 * 7000).toBeGreaterThan(MAX_INPUT_PIXELS);

    const result = await decodeUpload(tooManyPixels);
    expect(result.ok).toBe(false);
    expect(!result.ok && result.error).toBe("image_too_large");
  });

  // The ceiling above is sharp's, and sharp never sees a HEIC: heic-convert
  // decodes the container itself, so the commonest upload format in the app
  // bypassed the bound entirely. Worse, the allocation is driven straight off
  // the declared canvas — heic-decode builds a width*height*4 typed array
  // before libheif decodes anything — so rewriting the extents in the `ispe`
  // box turns this 200,538-byte fixture into a 1,526 MiB allocation on the
  // upload request path (NFR-1.5). The container's declared size must
  // therefore be refused before libheif is handed the bytes.
  it("refuses a heic whose declared canvas exceeds the ceiling", async () => {
    const real = fixture("iphone.heic");

    // Control, in the same test as the bomb: patching only the declared
    // extents must not change how the genuine fixture decodes.
    const control = await decodeUpload(real);
    expect(control.ok && control.value.width).toBe(1440);
    expect(control.ok && control.value.height).toBe(960);

    const edge = 20_000;
    expect(edge * edge).toBeGreaterThan(MAX_INPUT_PIXELS);

    const bomb = Buffer.from(real);
    const extents = ispeExtentOffsets(bomb);
    expect(extents.length).toBeGreaterThan(0);
    for (const at of extents) {
      bomb.writeUInt32BE(edge, at);
      bomb.writeUInt32BE(edge, at + 4);
    }
    // Nothing but those extents changed: still a valid HEVC-branded
    // container, still the same number of bytes.
    expect(bomb.length).toBe(real.length);

    const externalBefore = process.memoryUsage().external;
    const result = await decodeUpload(bomb);
    const allocated = process.memoryUsage().external - externalBefore;

    expect(result.ok).toBe(false);
    expect(!result.ok && result.error).toBe("image_too_large");

    // This is the assertion that proves the refusal happened in the right
    // place. The error code alone would not: heic-convert *also* rejects
    // this file, but only after allocating the full 1,526 MiB, so a guard
    // that merely relabelled its failure would leave the memory cost
    // untouched and keep the code assertion green. Measured, the delta here
    // is ~0 MiB with the guard and 1,520 MiB without it.
    expect(allocated).toBeLessThan(64 * 1024 * 1024);

    // And the worst case needs a single byte, and is not survivable at all.
    // Raising the top byte of `image_width` alone declares a 671,090,080
    // x 960 canvas, so heic-decode asks for a 2.6 TB typed array and V8
    // *fatally aborts* the process — "Check failed: change_in_bytes <
    // kMaxReasonableBytes", exit 133. Not a throw: measured, the `catch`
    // around `convert()` never runs and the process dies, taking every
    // in-flight request with it. This assertion is deliberately last, so a
    // regression trips the cheaper checks above and fails red rather than
    // killing the test worker.
    const oneByte = Buffer.from(real);
    oneByte[extents[0]] = 0x28;
    expect(
      oneByte.readUInt32BE(extents[0]) * oneByte.readUInt32BE(extents[0] + 4),
    ).toBeGreaterThan(MAX_INPUT_PIXELS);
    const fromOneByte = await decodeUpload(oneByte);
    expect(fromOneByte.ok).toBe(false);
    expect(!fromOneByte.ok && fromOneByte.error).toBe("image_too_large");
  });
});
