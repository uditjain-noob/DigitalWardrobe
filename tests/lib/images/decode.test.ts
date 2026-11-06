import { execFileSync } from "node:child_process";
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

// A deliberately separate, minimal ISOBMFF walk, so the HEIC bombs below are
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

// --- Minimal ISOBMFF box builders, for assembling derived-image (`grid`/
// `iovl`/`tmap`) HEIF files out of `iphone.heic`'s own real bytes.
// Deliberately separate from `src/lib/images/decode.ts`'s own builders (it
// has none — it only ever reads) and kept small: just enough to construct
// the shapes below, not a general encoder.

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
function ispeBox(w: number, h: number): Buffer {
  return fullbox("ispe", 0, 0, u32(w), u32(h));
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
/** `n` eight-byte top-level boxes of the given type, as raw bytes. */
function topLevelFiller(n: number, type: string): Buffer {
  const one = Buffer.concat([u32(8), asciiBuf(type)]);
  return n > 0 ? Buffer.concat(new Array(n).fill(one)) : Buffer.alloc(0);
}

/** The pieces of `iphone.heic` every builder below reuses, located by parsing. */
function realPieces() {
  const real = fixture("iphone.heic");
  const ftyp = findBox(real, 0, real.length, "ftyp")!;
  const meta = findBox(real, 0, real.length, "meta")!;
  const mdat = findBox(real, 0, real.length, "mdat")!;
  const hdlr = findBox(real, meta.payloadStart + 4, meta.end, "hdlr")!;
  const iprp = findBox(real, meta.payloadStart + 4, meta.end, "iprp")!;
  const ipco = findBox(real, iprp.payloadStart, iprp.end, "ipco")!;
  const iloc = findBox(real, meta.payloadStart + 4, meta.end, "iloc")!;
  const tile = locateIlocExtent(real, iloc, 20002)!;
  return {
    ftypBytes: real.subarray(ftyp.boxStart, ftyp.end),
    hdlrBytes: real.subarray(hdlr.boxStart, hdlr.end),
    // The ipco *payload* (its four children: hvcC, ispe 1440x960, hvcC,
    // ispe 240x160 — property indices 1-4), so another property can be
    // appended after them.
    ipcoChildren: real.subarray(ipco.payloadStart, ipco.end),
    mdatSlice: real.subarray(mdat.boxStart, mdat.end),
    tileLength: tile.length,
    tileOffsetInSlice: tile.base + tile.offset - mdat.boxStart,
  };
}

/**
 * Assembles a HEIF file whose primary item is a `grid` or an `iovl`, built
 * from `iphone.heic`'s own `ftyp`/`hdlr`/`ipco` boxes and its one real
 * decodable 1440x960 tile (item 20002), located by parsing rather than
 * hardcoded offsets.
 *
 * By default `ipma` associates the derived item with the *real* 1440x960
 * `ispe` (property index 2), so every declared size in the container is
 * honest and small — which is the point of the attack shapes. With
 * `honestCanvasIspe` it instead gets a freshly appended `ispe` equal to the
 * canvas, which is what a real tiled photo looks like and what makes the
 * file genuinely decodable at a size larger than one tile.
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
  /** Give the derived item an `ispe` equal to its canvas (a valid tiled photo). */
  honestCanvasIspe?: boolean;
  /**
   * Re-review finding 1: a trailing duplicate `ipma` entry for the tile
   * item with an empty association list. Three bytes, no effect on libheif,
   * and it made fix round 3's tile size unresolvable.
   */
  duplicateIpmaEntry?: boolean;
  /** Eight-byte filler boxes inserted between `ftyp` and `meta`. */
  topLevelFillerBoxes?: number;
}): Buffer {
  const r = realPieces();
  const filler = topLevelFiller(opts.topLevelFillerBoxes ?? 0, "free");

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

  const ipcoBox = opts.honestCanvasIspe
    ? box("ipco", r.ipcoChildren, ispeBox(opts.canvasWidth, opts.canvasHeight))
    : box("ipco", r.ipcoChildren);
  const derivedProp = opts.honestCanvasIspe ? 5 : 2;
  const assocs = ipma([
    { id: 3, props: [derivedProp] },
    { id: 20002, props: [1, 2] },
    ...(opts.duplicateIpmaEntry ? [{ id: 20002, props: [] }] : []),
  ]);
  const iref = fullbox("iref", 0, 0, dimgRef(3, new Array(opts.tileRefCount).fill(20002)));
  const iinf = fullbox("iinf", 0, 0, u16(2), infe(3, opts.kind), infe(20002, "hvc1"));

  function assemble(tileBase: number): Buffer {
    const iloc1 = ilocV1([
      { id: 20002, method: 0, base: tileBase, offset: 0, length: r.tileLength },
      { id: 3, method: 1, base: 0, offset: 0, length: payload.length },
    ]);
    return fullbox(
      "meta",
      0,
      0,
      r.hdlrBytes,
      fullbox("pitm", 0, 0, u16(3)),
      iinf,
      iloc1,
      iref,
      box("iprp", ipcoBox, assocs),
      box("idat", payload),
    );
  }

  // Every `iloc` field here is fixed-width, so the meta box's own length
  // never actually depends on the tile's absolute offset value — a single
  // pass to learn the length, then one real pass with the tile positioned
  // after the real meta, is exact (not just converged).
  const provisionalMeta = assemble(0);
  const tileBase =
    r.ftypBytes.length + filler.length + provisionalMeta.length + r.tileOffsetInSlice;
  const metaBytes = assemble(tileBase);

  return Buffer.concat([r.ftypBytes, filler, metaBytes, r.mdatSlice]);
}

/**
 * Re-review finding 2: a chain of `depth` well-formed `grid` items, each
 * referencing the next one `fanout` times, the innermost referencing
 * `iphone.heic`'s real tile. Nothing here is malformed and every declared
 * size is the honest 1440x960 of that one tile, so a bound on declared size
 * — or on one level of tile references — sees a 1.4 MP file while libheif
 * follows the chain and does `fanout ** depth` real tile decodes.
 */
function buildNestedGridFile(depth: number, fanout: number): Buffer {
  const r = realPieces();
  const gridIds = Array.from({ length: depth }, (_, i) => 3 + i);
  const PAYLOAD_BYTES = 12;
  const payloads = Buffer.concat(
    gridIds.map(() => Buffer.concat([Buffer.from([0, 1, 0, fanout - 1]), u32(1440), u32(960)])),
  );
  const iinf = fullbox(
    "iinf",
    0,
    0,
    u16(gridIds.length + 1),
    ...gridIds.map((id) => infe(id, "grid")),
    infe(20002, "hvc1"),
  );
  const iref = fullbox(
    "iref",
    0,
    0,
    ...gridIds.map((id, i) =>
      dimgRef(id, new Array(fanout).fill(i === depth - 1 ? 20002 : gridIds[i + 1])),
    ),
  );
  const assocs = ipma([
    ...gridIds.map((id) => ({ id, props: [2] })),
    { id: 20002, props: [1, 2] },
  ]);

  function assemble(tileBase: number): Buffer {
    return fullbox(
      "meta",
      0,
      0,
      r.hdlrBytes,
      fullbox("pitm", 0, 0, u16(3)),
      iinf,
      ilocV1([
        { id: 20002, method: 0, base: tileBase, offset: 0, length: r.tileLength },
        ...gridIds.map((id, i) => ({
          id,
          method: 1,
          base: 0,
          offset: i * PAYLOAD_BYTES,
          length: PAYLOAD_BYTES,
        })),
      ]),
      iref,
      box("iprp", box("ipco", r.ipcoChildren), assocs),
      box("idat", payloads),
    );
  }

  const provisionalMeta = assemble(0);
  const metaBytes = assemble(
    r.ftypBytes.length + provisionalMeta.length + r.tileOffsetInSlice,
  );
  return Buffer.concat([r.ftypBytes, metaBytes, r.mdatSlice]);
}

/**
 * A spec-shaped HEIF container with no real coded data: enough `ispe`,
 * `iinf`, `iloc`, `iref` and `idat` for the declared-size pre-filter to form
 * its whole opinion, and a placeholder `mdat`. That is exactly the right
 * instrument for the pre-filter, which decides before any byte reaches
 * libheif — and it means these cases cost no decode time.
 */
function buildMetadataOnlyHeif(
  items: { id: number; type: string; ispe?: [number, number] }[],
  dimgs: { from: number; to: number[] }[],
  derivedPayloads: Record<number, Buffer>,
): Buffer {
  const sizes: string[] = [];
  const propIndex = new Map<number, number>();
  for (const it of items) {
    if (!it.ispe) continue;
    const key = it.ispe.join("x");
    let i = sizes.indexOf(key);
    if (i < 0) {
      sizes.push(key);
      i = sizes.length - 1;
    }
    propIndex.set(it.id, i + 1);
  }
  const ipcoBox = box(
    "ipco",
    ...sizes.map((key) => {
      const [w, h] = key.split("x").map(Number);
      return ispeBox(w, h);
    }),
  );
  const assocs = ipma(
    items.filter((i) => i.ispe).map((i) => ({ id: i.id, props: [propIndex.get(i.id)!] })),
  );
  const iinf = fullbox(
    "iinf",
    0,
    0,
    u16(items.length),
    ...items.map((i) => infe(i.id, i.type)),
  );
  const locs: { id: number; method: number; base: number; offset: number; length: number }[] = [];
  const idatParts: Buffer[] = [];
  let offset = 0;
  for (const id of Object.keys(derivedPayloads).map(Number)) {
    const p = derivedPayloads[id];
    locs.push({ id, method: 1, base: 0, offset, length: p.length });
    idatParts.push(p);
    offset += p.length;
  }
  for (const it of items) {
    if (!(it.id in derivedPayloads)) {
      locs.push({ id: it.id, method: 0, base: 600, offset: 0, length: 16 });
    }
  }
  const meta = fullbox(
    "meta",
    0,
    0,
    fullbox("hdlr", 0, 0, u32(0), asciiBuf("pict"), u32(0), u32(0), u32(0), Buffer.from([0])),
    fullbox("pitm", 0, 0, u16(items[0].id)),
    iinf,
    ilocV1(locs),
    fullbox("iref", 0, 0, ...dimgs.map((d) => dimgRef(d.from, d.to))),
    box("iprp", ipcoBox, assocs),
    box("idat", ...idatParts),
  );
  const ftyp = box("ftyp", asciiBuf("mif1"), u32(0), asciiBuf("heic"), asciiBuf("mif1"));
  return Buffer.concat([ftyp, meta, box("mdat", Buffer.alloc(2048))]);
}

function gridPayloadBytes(cols: number, rows: number, w: number, h: number): Buffer {
  return Buffer.concat([Buffer.from([0, 1, rows - 1, cols - 1]), u32(w), u32(h)]);
}

/** A tiled primary image the way a phone emits one: NxM square tiles. */
function validTiledGrid(
  W: number,
  H: number,
  tile = 512,
  extra: { thumbnail?: boolean; halfSizeAux?: boolean } = {},
): Buffer {
  const cols = Math.ceil(W / tile);
  const rows = Math.ceil(H / tile);
  const items: { id: number; type: string; ispe?: [number, number] }[] = [
    { id: 1, type: "grid", ispe: [W, H] },
  ];
  const tileIds: number[] = [];
  for (let i = 0; i < cols * rows; i++) {
    items.push({ id: 100 + i, type: "hvc1", ispe: [tile, tile] });
    tileIds.push(100 + i);
  }
  if (extra.thumbnail) items.push({ id: 90, type: "hvc1", ispe: [512, 384] });
  if (extra.halfSizeAux) items.push({ id: 91, type: "hvc1", ispe: [W >> 1, H >> 1] });
  return buildMetadataOnlyHeif(items, [{ from: 1, to: tileIds }], {
    1: gridPayloadBytes(cols, rows, W, H),
  });
}

/**
 * An ISO 21496-1 / Apple adaptive-HDR container: a `tmap` derived item whose
 * `dimg` list is *two* entries — the base image and the gain map — each of
 * which may itself be a tiled grid.
 */
function validHdrTmap(W: number, H: number, tile = 512, tiledLayers = true): Buffer {
  const gw = W >> 1;
  const gh = H >> 1;
  if (!tiledLayers) {
    return buildMetadataOnlyHeif(
      [
        { id: 1, type: "tmap", ispe: [W, H] },
        { id: 2, type: "hvc1", ispe: [W, H] },
        { id: 3, type: "hvc1", ispe: [gw, gh] },
      ],
      [{ from: 1, to: [2, 3] }],
      {},
    );
  }
  const cols = Math.ceil(W / tile);
  const rows = Math.ceil(H / tile);
  const gcols = Math.ceil(gw / tile);
  const grows = Math.ceil(gh / tile);
  const items: { id: number; type: string; ispe?: [number, number] }[] = [
    { id: 1, type: "tmap", ispe: [W, H] },
    { id: 2, type: "grid", ispe: [W, H] },
    { id: 3, type: "grid", ispe: [gw, gh] },
  ];
  const base: number[] = [];
  const gain: number[] = [];
  for (let i = 0; i < cols * rows; i++) {
    items.push({ id: 100 + i, type: "hvc1", ispe: [tile, tile] });
    base.push(100 + i);
  }
  for (let i = 0; i < gcols * grows; i++) {
    items.push({ id: 5000 + i, type: "hvc1", ispe: [tile, tile] });
    gain.push(5000 + i);
  }
  return buildMetadataOnlyHeif(
    items,
    [{ from: 1, to: [2, 3] }, { from: 2, to: base }, { from: 3, to: gain }],
    {
      2: gridPayloadBytes(cols, rows, W, H),
      3: gridPayloadBytes(gcols, grows, gw, gh),
    },
  );
}

/**
 * What `decode.ts`'s `HEIC_TIMEOUT_MS` is expected to be: the wall clock at
 * which a HEIC decode child is `SIGKILL`ed.
 *
 * Deliberately a literal rather than an import, so that raising the
 * production timeout cannot silently raise what the tests accept — and the
 * batch test below now pins this value from *both* sides, because a ceiling
 * alone did not actually do that. Re-review finding 4, measured: with a
 * one-sided allowance of 80,000 ms the whole file went green on
 * `HEIC_TIMEOUT_MS = 30_000`, a 50% raise of the production kill timer.
 */
const HEIC_TIMEOUT_MS_EXPECTED = 20_000;

/**
 * How many HEIC decodes `decode.ts` lets run at once (Task 10). Deliberately
 * a literal rather than an import, for the same reason as
 * `HEIC_TIMEOUT_MS_EXPECTED`: raising
 * the production limit must not silently raise what these tests accept. If
 * production's limit is ever *lowered* below this, the wall-clock test's
 * allowance becomes too tight and it fails — which is the right direction for
 * that mistake to fail in.
 */
const MAX_CONCURRENT_HEIC_DECODES = 2;

/**
 * How far *over* its expected duration the batch below may run, added once
 * rather than once per wave.
 *
 * Four bomb shapes at two slots is two waves, each wave ending in a
 * `HEIC_TIMEOUT_MS_EXPECTED` `SIGKILL`, so the batch's duration is
 * `2 x 20,000 ms` of pure *wall clock* plus the spawn, fd-3 write and
 * teardown of four children. A slower CPU does not lengthen a kill timer, and
 * measurement agrees: the batch comes in at 40.0 s, i.e. ~25 ms of variable
 * overhead on a 40,000 ms constant, and it stayed there under six concurrent
 * CPU burners. So the slop is additive — a per-wave multiplier would scale
 * the part that does not vary — and 10,000 ms is ~400x the measured overhead.
 */
const BATCH_SLOP_MS = 10_000;

/**
 * How far *under* its expected duration the batch may come in before the test
 * calls it suspicious.
 *
 * This is the half that was missing, and the reason the file used to tolerate
 * a 50%-raised production kill timer (re-review finding 4). A ceiling alone
 * cannot pin a timeout: raising `HEIC_TIMEOUT_MS` makes the batch *slower*,
 * and an allowance generous enough to be robust is also generous enough to
 * absorb the raise. Pinning both sides means the batch has to take about its
 * two waves of kill timer and no more, so the window is
 * [38,000, 50,000] ms around an expected 40,000 — 1.25x, not 2.0x, and
 * `HEIC_TIMEOUT_MS = 30_000` now fails it (measured: 60.4 s).
 *
 * Only 2,000 ms, because nothing can legitimately make the batch finish
 * early: every one of these four shapes runs until it is killed (measured
 * unbounded at 53.3-126.9 s each, the cheapest 36.6 s on the re-review's
 * machine), so coming in under the floor means either the timeout was lowered
 * or a shape started failing fast instead of being killed — both of which are
 * things this test exists to notice.
 */
const BATCH_FLOOR_SLOP_MS = 2_000;

async function timed<T>(work: () => Promise<T>): Promise<{ value: T; ms: number }> {
  const start = Date.now();
  const value = await work();
  return { value, ms: Date.now() - start };
}

/**
 * Counts the live HEIC decode children: direct children of *this* process
 * whose command line carries the `--max-old-space-size` flag `decode.ts`
 * spawns them with, and which nothing else here spawns.
 *
 * Counting real operating-system processes is the point: the concurrency cap
 * exists to bound resident memory on a 2-4 GB host, and a test that counted
 * the semaphore's own bookkeeping instead would pass even if the cap were
 * applied to the wrong call.
 *
 * Scoped to `pgrep -P ${process.pid}` rather than to `ps -ax`, which is
 * re-review finding 8 and was a real false failure, not a hypothetical: a
 * machine-wide `ps | grep` counts *any* process whose argv merely mentions the
 * flag — including the shell running the command, so appending a leaked-child
 * check to the same shell command as `npm test` made the suite fail itself
 * (reproduced deterministically; the re-review's own seventh run came back
 * 109/110 that way). `decode.ts` spawns with `child_process.spawn` from this
 * process, so every child it creates is a direct child and nothing is missed
 * by not walking the tree.
 */
function liveHeicChildren(): number {
  try {
    const pids = execFileSync("/bin/sh", ["-c", `pgrep -P ${process.pid} || true`])
      .toString()
      .trim()
      .split(/\s+/)
      .filter((pid) => /^\d+$/.test(pid));
    if (pids.length === 0) {
      return 0;
    }
    // `ps -p` on an already-reaped pid is not an error worth distinguishing
    // from "no match", hence `|| true`: between `pgrep` and here a child may
    // have exited, and the sampler only ever wants a count.
    const out = execFileSync("/bin/sh", [
      "-c",
      `ps -o command= -p ${pids.join(",")} || true`,
    ]).toString();
    return out.split("\n").filter((line) => line.includes("max-old-space-size"))
      .length;
  } catch {
    return 0;
  }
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
  // JPEG — was obtained and verified. It is also the end-to-end proof that
  // the child process this round introduced actually works: a wrong module
  // path, a broken fd-3 protocol or a truncated pipe read all land here.
  it("converts HEIC to jpeg", async () => {
    const result = await decodeUpload(fixture("iphone.heic"));
    expect(result.ok).toBe(true);
    expect(result.ok && result.value.format).toBe("jpeg");
    expect(result.ok && result.value.width).toBe(1440);
    expect(result.ok && result.value.height).toBe(960);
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

  // The ceiling above is sharp's, and sharp never sees a HEIC: libheif
  // decodes the container itself, so the commonest upload format in the app
  // bypasses that bound entirely. Worse, the allocation is driven straight
  // off the declared canvas — heic-decode builds a width*height*4 typed
  // array before libheif decodes anything — so rewriting the extents in the
  // `ispe` box turns this 200,538-byte fixture into a 1,526 MiB allocation,
  // and raising a *single byte* of `image_width` asks for 2.6 TB, which
  // trips V8's `kMaxReasonableBytes` and aborts the process outright: no
  // `catch` runs, exit 133.
  //
  // Both of those now happen inside a child process, so neither can take
  // the web process down — but the declared size is still refused up front,
  // because doing so costs 0 ms rather than a process spawn, and because
  // `image_too_large` is the honest answer for a file whose only problem is
  // its size.
  //
  // The error code is the discriminating assertion, and it does
  // discriminate: measured with the pre-filter removed, the 20000x20000 file
  // reports `corrupt_image` (libheif rejects it ~90 ms into the child) and
  // the one-byte file reports `corrupt_image` too (the child dies on the V8
  // abort). Fix round 3's `process.memoryUsage().external` assertion was
  // dropped rather than kept: the allocation it was watching is now in
  // another process, so neither `external` nor RSS in *this* process can see
  // it, and an assertion that cannot fail is worse than none (it reads as
  // coverage).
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
    const result = await decodeUpload(bomb);
    expect(result.ok).toBe(false);
    expect(!result.ok && result.error).toBe("image_too_large");

    // The single-byte case. Deliberately last: a regression trips the
    // cheaper check above and fails red first. It is also the one case that
    // used to be unsurvivable — before the decode moved into a child
    // process, this killed the test worker, and in production it would have
    // killed the web process and every in-flight request with it.
    const oneByte = Buffer.from(real);
    oneByte[extents[0]] = 0x28;
    expect(
      oneByte.readUInt32BE(extents[0]) * oneByte.readUInt32BE(extents[0] + 4),
    ).toBeGreaterThan(MAX_INPUT_PIXELS);
    const fromOneByte = await decodeUpload(oneByte);
    expect(fromOneByte.ok).toBe(false);
    expect(!fromOneByte.ok && fromOneByte.error).toBe("image_too_large");
  });

  // A derived item carries its own canvas in its own payload, and nothing
  // requires that canvas to agree with the `ispe` property the same item
  // also carries. libheif allocates for the payload's value while
  // compositing, so an `ispe`-honest file can still ask for an enormous
  // canvas. Measured unguarded: 907 MiB RSS in 972 ms for the `iovl` below,
  // and — through fix round 3's record budget, which this round deletes —
  // 614 MiB of RSS *growth in the web process* when 50,000 filler boxes
  // blinded the check entirely.
  //
  // Both the `grid` and `iovl` spellings are here because they are separate
  // box layouts (6.6.2 vs 6.6.3) read by separate functions, and the filler
  // variant is here because "the check was starved into silence" and "the
  // check saw nothing wrong" must not be the same outcome.
  it.each([
    ["iovl", 20_000, 0],
    ["iovl", 20_000, 50_000],
    ["grid", 32_000, 0],
    ["grid", 32_000, 50_000],
  ] as const)(
    "refuses a %s whose own payload declares an over-ceiling %ipx canvas (filler boxes: %i)",
    async (kind, edge, filler) => {
      const bomb = buildDerivedImageFile({
        kind,
        canvasWidth: edge,
        canvasHeight: edge,
        rows: 1,
        columns: 1,
        tileRefCount: kind === "iovl" ? 5 : 1,
        topLevelFillerBoxes: filler,
      });
      expect(edge * edge).toBeGreaterThan(MAX_INPUT_PIXELS);

      const { value: result, ms } = await timed(() => decodeUpload(bomb));
      expect(result.ok).toBe(false);
      expect(!result.ok && result.error).toBe("image_too_large");
      // Refused from the container's own bytes, so no child is ever spawned:
      // a spawn alone costs ~170 ms, and the unguarded `iovl` path costs
      // 972-1,399 ms. Measured here: 0-9 ms.
      expect(ms).toBeLessThan(150);
    },
  );

  // The control for every attack below: a derived `grid` that is entirely
  // honest — one real tile, a 1x1 grid, a canvas and an `ispe` that both say
  // 1440x960 — plus a genuinely *large* one, a 3x3 grid of that same real
  // tile with an `ispe` honestly equal to its 12.4 MP canvas. Both must
  // decode, and the second is the proof that the bound does not refuse a
  // legitimately tiled multi-megapixel photo, which is the risk this round's
  // change actually carries.
  it(
    "decodes a legitimately tiled grid, one tile and many",
    async () => {
      const single = await decodeUpload(
        buildDerivedImageFile({
          kind: "grid",
          canvasWidth: 1440,
          canvasHeight: 960,
          rows: 1,
          columns: 1,
          tileRefCount: 1,
        }),
      );
      expect(single.ok).toBe(true);
      expect(single.ok && single.value.width).toBe(1440);
      expect(single.ok && single.value.height).toBe(960);

      const tiled = await decodeUpload(
        buildDerivedImageFile({
          kind: "grid",
          canvasWidth: 3 * 1440,
          canvasHeight: 3 * 960,
          rows: 3,
          columns: 3,
          tileRefCount: 9,
          honestCanvasIspe: true,
        }),
      );
      expect(tiled.ok).toBe(true);
      expect(tiled.ok && tiled.value.width).toBe(4320);
      expect(tiled.ok && tiled.value.height).toBe(2880);
      expect(tiled.ok && tiled.value.format).toBe("jpeg");
    },
    60_000,
  );

  // The core of fix round 4. Four container shapes, all of them under every
  // declared-size bound this app has, every one of them a *complete* decode
  // that libheif performs to the end. Three of the four contain no malformed
  // byte at all:
  //
  //   | shape | unbounded wall clock, measured |
  //   |---|---|
  //   | 784 references to one real tile, 1440x960 canvas | 53.3 s |
  //   | the same plus a 3-byte duplicate `ipma` entry | 53.3 s |
  //   | 50,000 top-level filler boxes before `meta` | 55.3 s |
  //   | nested grids, depth 2 fanout 57 (3,249 tile decodes) | 126.9 s |
  //
  // Fix rounds 1-3 tried to *predict* those costs from the container and
  // were defeated each time (and the last attempt refused real HDR photos —
  // see the valid-metadata test below). The bound is now enforcement: the
  // decode runs in a child process that is SIGKILLed at 20 s. The assertion
  // is therefore on the **cost**, not the error code — every one of these
  // shapes returns a plausible error or `ok` without it.
  //
  // Run concurrently on purpose: four bombs arriving together is the shape
  // this bound exists for, and running them together also checks the parent
  // loses none of them. `testTimeout` is raised well above the allowance so
  // that the timing assertion is the thing that fires, with a diagnosable
  // message, rather than vitest's default 5,000 ms (which in fix round 3
  // made the equivalent assertion unreachable).
  //
  // The assertion is on the *batch*, not on each decode, because Task 10 put
  // a concurrency cap in front of the child spawn: with four shapes and
  // `MAX_CONCURRENT_HEIC_DECODES` slots, two of them queue, so a per-decode
  // elapsed time now includes however long its upload waited for a slot and
  // is no longer the decode's own cost. What is still exactly asserted is the
  // thing that matters — total work is (waves x the kill timeout), asserted
  // from both sides as a 38-50 s window around an expected 40 s, versus a
  // measured 126.9 s for the slowest of these shapes *alone* when nothing
  // bounded it (so more than that for the batch, which the cap would queue as
  // well).
  it(
    "bounds every heic decode by wall clock, whatever the container declares",
    async () => {
      const shapes: [string, Buffer][] = [
        [
          "784 tile references",
          buildDerivedImageFile({
            kind: "grid",
            canvasWidth: 1440,
            canvasHeight: 960,
            rows: 28,
            columns: 28,
            tileRefCount: 28 * 28,
          }),
        ],
        [
          "784 tile references + ipma divergence",
          buildDerivedImageFile({
            kind: "grid",
            canvasWidth: 1440,
            canvasHeight: 960,
            rows: 28,
            columns: 28,
            tileRefCount: 28 * 28,
            duplicateIpmaEntry: true,
          }),
        ],
        [
          "784 tile references + 50,000 filler boxes",
          buildDerivedImageFile({
            kind: "grid",
            canvasWidth: 1440,
            canvasHeight: 960,
            rows: 28,
            columns: 28,
            tileRefCount: 28 * 28,
            topLevelFillerBoxes: 50_000,
          }),
        ],
        ["nested grids, depth 2 fanout 57", buildNestedGridFile(2, 57)],
      ];

      // Every one of these is a small file: the cost is in what it asks for,
      // not in what it carries, so NFR-3.4's byte cap is no defence.
      for (const [, buf] of shapes) {
        expect(buf.length).toBeLessThan(1_000_000);
      }

      const { value: results, ms: totalMs } = await timed(() =>
        Promise.all(
          shapes.map(async ([label, buf]) => ({
            label,
            value: await decodeUpload(buf),
          })),
        ),
      );

      for (const { label, value } of results) {
        // A `Result` either way — `decodeUpload` must never throw, and a
        // killed child must not look like a crash to the caller.
        expect(value.ok, label).toBe(false);
        expect(!value.ok && value.error, label).toBe("corrupt_image");
      }

      const waves = Math.ceil(shapes.length / MAX_CONCURRENT_HEIC_DECODES);
      const expected = HEIC_TIMEOUT_MS_EXPECTED * waves;
      const floor = expected - BATCH_FLOOR_SLOP_MS;
      const allowance = expected + BATCH_SLOP_MS;
      const message = `the batch took ${totalMs}ms against an expected ${expected}ms (window ${floor}-${allowance}ms)`;
      // Both sides. The ceiling is the bound itself — nothing may run longer
      // than the kill timer allows. The floor is what makes the ceiling mean
      // anything: without it, raising the production timeout makes this test
      // *slower* and still green, which is exactly what the comment on
      // `HEIC_TIMEOUT_MS_EXPECTED` says the literals exist to prevent.
      expect(totalMs, message).toBeLessThan(allowance);
      expect(totalMs, message).toBeGreaterThan(floor);
    },
    150_000,
  );

  // Re-review finding 4, the regression this round's deletion exists to fix.
  // Fix round 3 bounded *predicted work* as `reference_count x tile pixels`
  // over every `dimg` list. The ISO 21496-1 / Apple adaptive-HDR gain map is
  // a `tmap` derived item whose `dimg` list is two entries — the base image
  // and the gain map — so that arithmetic computed `2 x full resolution` and
  // refused, as `image_too_large`, exactly the 48 MP / 50 MP / 64 MP photos
  // `MAX_INPUT_PIXELS` had just been raised to 80 MP to accept. Measured
  // against fix round 3's code, the five rows marked below returned
  // `image_too_large`; they must not any more.
  //
  // These containers carry no coded data, which is the right instrument:
  // the declared-size pre-filter decides before a byte reaches libheif, so
  // its verdict on spec-shaped metadata *is* the accept/refuse outcome. What
  // is asserted is therefore "not refused for its size", not `ok`.
  //
  // Verification gap, carried forward from the re-review and still open: no
  // genuine iOS 18+ HDR HEIC was obtainable in this environment, so the
  // `tmap` shape here is built to the standard rather than dumped from a
  // camera file.
  it("does not refuse realistic valid container metadata, including HDR gain maps", async () => {
    const cases: [string, Buffer][] = [
      ["12MP grid, 512px tiles", validTiledGrid(4032, 3024)],
      ["48MP grid, 512px tiles", validTiledGrid(8064, 6048)],
      ["50MP grid, 512px tiles", validTiledGrid(8160, 6144)],
      ["64MP grid, 512px tiles", validTiledGrid(9248, 6936)],
      ["48MP grid, 256px tiles (768 tiles)", validTiledGrid(8064, 6048, 256)],
      [
        "48MP grid + thumbnail + half-size aux",
        validTiledGrid(8064, 6048, 512, { thumbnail: true, halfSizeAux: true }),
      ],
      ["HDR tmap, 12MP, tiled layers", validHdrTmap(4032, 3024)],
      ["HDR tmap, 48MP, tiled layers (was refused)", validHdrTmap(8064, 6048)],
      ["HDR tmap, 50MP, tiled layers (was refused)", validHdrTmap(8160, 6144)],
      ["HDR tmap, 64MP, tiled layers (was refused)", validHdrTmap(9248, 6936)],
      ["HDR tmap, 48MP, plain layers (was refused)", validHdrTmap(8064, 6048, 512, false)],
      ["HDR tmap, 50MP, plain layers (was refused)", validHdrTmap(8160, 6144, 512, false)],
    ];

    const results = await Promise.all(
      cases.map(async ([label, buf]) => ({ label, value: await decodeUpload(buf) })),
    );
    for (const { label, value } of results) {
      expect(value.ok ? "ok" : value.error, label).not.toBe("image_too_large");
    }
  }, 60_000);

  // Task 10's blocking requirement. Task 9 bounds *one* decode (a 20 s kill
  // and a 512 MiB heap cap); nothing bounded how many children existed at
  // once, and the children are where the memory is. Measured on this machine
  // with no cap, combined child RSS at the moment of peak:
  //
  //   | concurrent decodes | 1.4 MP fixture | 12.4 MP photo | 49.8 MP photo |
  //   |---|---|---|---|
  //   | 1 |   166 MiB |   398 MiB | 1,202 MiB |
  //   | 2 |   340 MiB |   812 MiB | 2,320 MiB |
  //   | 3 |   504 MiB | 1,152 MiB | 2,448 MiB |
  //   | 4 |   647 MiB | 1,744 MiB | 3,109 MiB |
  //
  // The infrastructure doc specifies a 2-4 GB host with Postgres co-resident,
  // so the uncapped column reaches it at three or four photos.
  //
  // Asserted on real processes rather than on the semaphore's bookkeeping:
  // the cap has to sit around the actual spawn, and a cap applied to the
  // wrong call would still satisfy an assertion about its own counter.
  it(
    "never runs more than the concurrency cap of heic decode children at once",
    async () => {
      const heic = fixture("iphone.heic");
      const uploads = 8;

      let peak = 0;
      let sampling = true;
      const sampler = (async () => {
        while (sampling) {
          peak = Math.max(peak, liveHeicChildren());
          await new Promise((r) => setTimeout(r, 20));
        }
      })();

      const results = await Promise.all(
        Array.from({ length: uploads }, () => decodeUpload(heic)),
      );
      sampling = false;
      await sampler;

      // Waiters queue; they do not fail. A slow upload is acceptable, a
      // refused one loses the user's photo.
      for (const result of results) {
        expect(result.ok).toBe(true);
        expect(result.ok && result.value.format).toBe("jpeg");
      }
      expect(peak).toBeGreaterThan(0);
      expect(peak, `peak concurrent heic children was ${peak}`).toBeLessThanOrEqual(
        MAX_CONCURRENT_HEIC_DECODES,
      );
    },
    60_000,
  );
});
