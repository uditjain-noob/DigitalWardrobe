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
    yield { type, boxStart: offset, payloadStart: offset + 8, end: offset + size };
    offset += size;
  }
}

/** First direct child of `[start, end)` with the given type, or `null`. */
function findBox(buf: Buffer, start: number, end: number, type: string) {
  for (const box of boxesIn(buf, start, end)) {
    if (box.type === type) {
      return box;
    }
  }
  return null;
}

/**
 * Locates one item's single extent in a (version 0/1, this fixture's own
 * shape) `iloc` box: construction method, base offset, and the first
 * extent's offset/length. Used only to find where a *real* item's bytes
 * live in the fixture, so the grid/overlay bombs below reuse genuine
 * decodable HEVC tile data rather than needing an encoder.
 */
function locateIlocExtent(buf: Buffer, iloc: { payloadStart: number; end: number }, itemId: number) {
  const start = iloc.payloadStart;
  const version = buf[start];
  let p = start + 4;
  const sizesByte1 = buf[p];
  p += 1;
  const offsetSize = sizesByte1 >> 4;
  const lengthSize = sizesByte1 & 0xf;
  const sizesByte2 = buf[p];
  p += 1;
  const baseOffsetSize = sizesByte2 >> 4;
  const indexSize = sizesByte2 & 0xf;
  const readN = (n: number) => {
    if (n === 0) return 0;
    const v = buf.readUIntBE(p, n);
    p += n;
    return v;
  };
  let itemCount: number;
  if (version < 2) {
    itemCount = buf.readUInt16BE(p);
    p += 2;
  } else {
    itemCount = buf.readUInt32BE(p);
    p += 4;
  }
  for (let i = 0; i < itemCount; i++) {
    let id: number;
    if (version < 2) {
      id = buf.readUInt16BE(p);
      p += 2;
    } else {
      id = buf.readUInt32BE(p);
      p += 4;
    }
    let constructionMethod = 0;
    if (version === 1 || version === 2) {
      constructionMethod = buf.readUInt16BE(p) & 0xf;
      p += 2;
    }
    p += 2; // data_reference_index
    const base = readN(baseOffsetSize);
    const extentCount = buf.readUInt16BE(p);
    p += 2;
    let first: { offset: number; length: number } | null = null;
    for (let j = 0; j < extentCount; j++) {
      if ((version === 1 || version === 2) && indexSize > 0) p += indexSize;
      const offset = readN(offsetSize);
      const length = readN(lengthSize);
      if (j === 0) first = { offset, length };
    }
    if (id === itemId && first) {
      return { constructionMethod, base, offset: first.offset, length: first.length };
    }
  }
  return null;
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

// --- Minimal ISOBMFF box builders, for assembling a derived-image (`grid`/
// `iovl`) HEIF file out of `iphone.heic`'s own real bytes. Deliberately
// separate from `src/lib/images/decode.ts`'s own builders (it has none —
// it only ever reads) and kept small: just enough to construct the one
// shape each test below needs, not a general encoder.

function u16(n: number): Buffer {
  const b = Buffer.alloc(2);
  b.writeUInt16BE(n);
  return b;
}
function u32(n: number): Buffer {
  const b = Buffer.alloc(4);
  b.writeUInt32BE(n >>> 0);
  return b;
}
function asciiBuf(s: string): Buffer {
  return Buffer.from(s, "ascii");
}
function box(type: string, ...payload: Buffer[]): Buffer {
  const p = Buffer.concat(payload);
  return Buffer.concat([u32(p.length + 8), asciiBuf(type), p]);
}
function fullbox(type: string, version: number, flags: number, ...payload: Buffer[]): Buffer {
  return box(type, Buffer.from([version, (flags >> 16) & 255, (flags >> 8) & 255, flags & 255]), ...payload);
}
function infe(id: number, type: string): Buffer {
  return fullbox("infe", 2, 0, u16(id), u16(0), asciiBuf(type), Buffer.from([0]));
}
/** Version-1 `iloc`: 32-bit offsets/lengths, one extent per item, construction_method per item. */
function ilocV1(items: { id: number; method: number; base: number; offset: number; length: number }[]): Buffer {
  // 0x44: offset_size=4, length_size=4. 0x40: base_offset_size=4, index_size=0.
  const parts: Buffer[] = [Buffer.from([0x44, 0x40]), u16(items.length)];
  for (const it of items) {
    parts.push(u16(it.id), u16(it.method), u16(0), u32(it.base), u16(1), u32(it.offset), u32(it.length));
  }
  return fullbox("iloc", 1, 0, ...parts);
}
function ipma(assocs: { id: number; props: number[] }[]): Buffer {
  const parts: Buffer[] = [u32(assocs.length)];
  for (const a of assocs) {
    parts.push(u16(a.id), Buffer.from([a.props.length]));
    for (const prop of a.props) parts.push(Buffer.from([0x80 | prop]));
  }
  return fullbox("ipma", 0, 0, ...parts);
}
function dimgRef(from: number, toIds: number[]): Buffer {
  return box("dimg", u16(from), u16(toIds.length), ...toIds.map(u16));
}

/**
 * Assembles a HEIF file whose primary item is a `grid` (if `rows`/`cols`
 * given) or an `iovl` (if `canvas` given directly with no tiling), built
 * from `iphone.heic`'s own `ftyp`/`hdlr`/`ipco` boxes and its one real
 * decodable tile (item 20002), located by parsing rather than hardcoded
 * offsets. `ipma` always associates the derived item with the *real*
 * 1440x960 `ispe` (property index 2) — the whole point of both tests below
 * is that `ispe` stays honest while something else is not.
 */
function buildDerivedImageFile(opts: {
  kind: "grid" | "iovl";
  /** grid: output_width/output_height in the `grid` payload itself. */
  canvasWidth: number;
  canvasHeight: number;
  /** Number of `dimg` references from the derived item to the real tile. */
  tileRefCount: number;
  /** grid only: rows/columns declared in the `grid` payload. */
  rows?: number;
  columns?: number;
}): Buffer {
  const real = fixture("iphone.heic");
  const ftyp = findBox(real, 0, real.length, "ftyp")!;
  const meta = findBox(real, 0, real.length, "meta")!;
  const mdat = findBox(real, 0, real.length, "mdat")!;
  const hdlr = findBox(real, meta.payloadStart + 4, meta.end, "hdlr")!;
  const iprp = findBox(real, meta.payloadStart + 4, meta.end, "iprp")!;
  const ipco = findBox(real, iprp.payloadStart, iprp.end, "ipco")!;
  const iloc = findBox(real, meta.payloadStart + 4, meta.end, "iloc")!;
  const tile = locateIlocExtent(real, iloc, 20002)!;

  const ftypBytes = real.subarray(ftyp.boxStart, ftyp.end);
  const hdlrBytes = real.subarray(hdlr.boxStart, hdlr.end);
  const ipcoBytes = real.subarray(ipco.boxStart, ipco.end);
  const mdatSlice = real.subarray(mdat.boxStart, mdat.end);
  const tileOffsetInSlice = tile.base + tile.offset - mdat.boxStart;

  const payload =
    opts.kind === "grid"
      ? Buffer.concat([
          Buffer.from([0, 1, (opts.rows ?? 1) - 1, (opts.columns ?? 1) - 1]),
          u32(opts.canvasWidth),
          u32(opts.canvasHeight),
        ])
      : Buffer.concat([
          Buffer.from([0, 1]),
          u16(0),
          u16(0),
          u16(0),
          u16(0xffff), // canvas_fill_value
          u32(opts.canvasWidth),
          u32(opts.canvasHeight),
          ...Array.from({ length: opts.tileRefCount }, () => Buffer.concat([u32(0), u32(0)])),
        ]);

  const assocs = ipma([
    { id: 3, props: [2] }, // the derived item: the real, honest 1440x960 ispe.
    { id: 20002, props: [1, 2] },
  ]);
  const iref = fullbox("iref", 0, 0, dimgRef(3, new Array(opts.tileRefCount).fill(20002)));
  const iinf = fullbox("iinf", 0, 0, u16(2), infe(3, opts.kind), infe(20002, "hvc1"));

  function assemble(tileBase: number): Buffer {
    const iloc1 = ilocV1([
      { id: 20002, method: 0, base: tileBase, offset: 0, length: tile.length },
      { id: 3, method: 1, base: 0, offset: 0, length: payload.length },
    ]);
    return fullbox(
      "meta",
      0,
      0,
      hdlrBytes,
      fullbox("pitm", 0, 0, u16(3)),
      iinf,
      iloc1,
      iref,
      box("iprp", ipcoBytes, assocs),
      box("idat", payload),
    );
  }

  // Every `iloc` field here is fixed-width, so the meta box's own length
  // never actually depends on the tile's absolute offset value — a single
  // pass to learn the length, then one real pass with the tile positioned
  // after the real meta, is exact (not just converged).
  const provisionalMeta = assemble(0);
  const tileBase = ftypBytes.length + provisionalMeta.length + tileOffsetInSlice;
  const metaBytes = assemble(tileBase);

  return Buffer.concat([ftypBytes, metaBytes, mdatSlice]);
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
  // request path (NFR-1.5). 10000x8100 = 81,000,000 px is over this app's
  // 80 MP ceiling (raised from 50 MP — see MAX_INPUT_PIXELS's doc comment:
  // 50 MP sat inside the output range of shipping phone cameras) but well
  // under sharp's own 268,402,689 default, so a green assertion here proves
  // it is *this* app's bound that fired. The error must not be
  // `corrupt_image`: the file is perfectly valid.
  it("refuses an image with more pixels than the ceiling", async () => {
    const tooManyPixels = await sharp({
      create: {
        width: 10000,
        height: 8100,
        channels: 3,
        background: "#808080",
      },
    })
      .png()
      .toBuffer();
    expect(10000 * 8100).toBeGreaterThan(MAX_INPUT_PIXELS);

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

  // Task 9 re-review Finding 1 (critical): a `grid` item's own `ispe` and
  // its payload's `output_width`/`output_height` can both be set honestly —
  // matching the real tile and each other — while independently declaring
  // far more rows/columns than that canvas needs, each one a reference to
  // the same real tile repeated. Neither the plain-`ispe` bound nor a bound
  // on the declared canvas sees anything wrong: both read 1,382,400 px, 58x
  // *under* this app's ceiling. The only observable is wall-clock time:
  // libheif decodes and discards every referenced tile before noticing the
  // composited canvas does not match what was signalled, so a 199,280-byte
  // upload that reports a 1.4MP canvas can cost ~1.08 gigapixels of real
  // decode work. Measured on this machine, unguarded: the 28x28 (784-tile)
  // case below took 37-39 seconds at a *normal* 142 MiB peak RSS — so
  // neither the existing error-code assertion nor the existing memory
  // assertion would catch a regression here; only timing can.
  //
  // Margin: control ~200-300ms, unguarded attack ~37,000-39,000ms (measured
  // repeatedly on this machine). A 5,000ms threshold sits ~7x below the
  // unguarded attack time and ~15-20x above the fixed/control time, wide
  // enough on both sides to not flake while still failing fast if the guard
  // regresses to the unguarded cost.
  it("refuses a heic grid whose tile-reference count inflates its declared canvas, without decoding it", async () => {
    const control = buildDerivedImageFile({
      kind: "grid",
      canvasWidth: 1440,
      canvasHeight: 960,
      rows: 1,
      columns: 1,
      tileRefCount: 1,
    });
    const controlStart = Date.now();
    const controlResult = await decodeUpload(control);
    const controlMs = Date.now() - controlStart;
    expect(controlResult.ok).toBe(true);
    expect(controlResult.ok && controlResult.value.width).toBe(1440);
    expect(controlResult.ok && controlResult.value.height).toBe(960);
    expect(controlMs).toBeLessThan(5_000);

    // Same 1440x960 canvas, same real tile, but declared as a 28x28 grid of
    // that tile (784 references) instead of 1x1. 28*28*1440*960 =
    // 1,083,801,600 declared pixels of tile work against this app's 80MP
    // ceiling.
    const bomb = buildDerivedImageFile({
      kind: "grid",
      canvasWidth: 1440,
      canvasHeight: 960,
      rows: 28,
      columns: 28,
      tileRefCount: 28 * 28,
    });
    expect(28 * 28 * 1440 * 960).toBeGreaterThan(MAX_INPUT_PIXELS);

    const bombStart = Date.now();
    const bombResult = await decodeUpload(bomb);
    const bombMs = Date.now() - bombStart;

    expect(bombResult.ok).toBe(false);
    expect(!bombResult.ok && bombResult.error).toBe("image_too_large");
    expect(bombMs).toBeLessThan(5_000);
  });

  // The re-review could not build a well-formed `iovl` (the other derived
  // image type) to test; this round did. `iovl` shares `grid`'s exact
  // vulnerability class — its canvas lives in its own payload, independent
  // of `ispe` — but not its reference-count exploit: libheif enforces its
  // own internal cap on how many images one overlay may composite (measured
  // separately: refused, cheaply, above 5 real references), so `iovl`'s
  // exploitable dimension is its canvas alone. Measured unguarded: an
  // `ispe`-honest (1440x960) `iovl` whose payload declares a 20000x20000
  // canvas with 5 real tile references (within libheif's own cap) costs
  // 907 MiB RSS in 972ms to refuse.
  it("refuses a heic iovl whose own payload declares a canvas ispe does not", async () => {
    const control = buildDerivedImageFile({
      kind: "iovl",
      canvasWidth: 1440,
      canvasHeight: 960,
      tileRefCount: 1,
    });
    const controlResult = await decodeUpload(control);
    expect(controlResult.ok).toBe(true);
    expect(controlResult.ok && controlResult.value.width).toBe(1440);
    expect(controlResult.ok && controlResult.value.height).toBe(960);

    const bomb = buildDerivedImageFile({
      kind: "iovl",
      canvasWidth: 20_000,
      canvasHeight: 20_000,
      tileRefCount: 5,
    });
    expect(20_000 * 20_000).toBeGreaterThan(MAX_INPUT_PIXELS);

    const externalBefore = process.memoryUsage().external;
    const bombResult = await decodeUpload(bomb);
    const allocated = process.memoryUsage().external - externalBefore;

    expect(bombResult.ok).toBe(false);
    expect(!bombResult.ok && bombResult.error).toBe("image_too_large");
    // Unguarded this is ~907 MiB of RSS (not `external`, since libheif's
    // compositing buffer lives in the wasm heap rather than a JS typed
    // array) — but the guard refuses before any byte reaches libheif, so no
    // meaningful allocation should happen on either count.
    expect(allocated).toBeLessThan(64 * 1024 * 1024);
  });
});
