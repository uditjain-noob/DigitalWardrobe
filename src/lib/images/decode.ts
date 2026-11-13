import { spawn } from "node:child_process";
import { createRequire } from "node:module";
import path from "node:path";
import type { Readable } from "node:stream";
import { pathToFileURL } from "node:url";

import { err, ok, type Result } from "../../shared/result";
import { createSemaphore } from "../concurrency/semaphore";
import { HEIC_CHILD_SOURCE } from "./heic-child";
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

// 400px on the long edge, not the 32px fix round 1 chose. Measured (fix
// round 3, this machine): a sweep of 168 single-bit mutations of
// `upright.jpg` (every offset at roughly each 1/25 of the file, every offset
// in its last 16 bytes, and a dense band approaching and inside its final 24
// bytes, each flipped at bits 0/3/7) found 97 that a 32px `resize` accepted
// and a full-size decode rejected — and `render()` (which never resizes to
// 32) then failed on all 97 of 97 (both `renderDisplay` and
// `renderThumbnail`, checked directly), so "anything that passes
// `decodeUpload` will render" was false. At 400px the same sweep on the same
// fixture agrees with the full decode on all 168 cases (0 full-only, 0
// edge-only), at the identical cost: ~92ms / ~0MiB external either way,
// because JPEG shrink-on-load dominates and 400 forces libjpeg to walk
// entropy data that 32 (1/8 DCT scale) can skip. The one residual gap,
// measured and accepted: on `large-15mb.jpg` specifically (same sweep, 168
// mutations), 9 are caught by a full decode but not by resize(400) — all 9
// are in the file's final ~40 bytes — closing only at resize(1600), which
// still misses nothing extra there. Going to a full decode (or edge 1600) to
// close that gap was rejected: on the worst realistic case (an 80MP PNG,
// which has no shrink-on-load to exploit) a full decode costs ~191 MiB of
// external memory on the request path vs ~0.4 MiB for resize(400) — and
// NFR-1.5 ("no unusual memory") outweighs catching 9 extra corrupt-tail
// cases in one large fixture that Task 11 already degrades gracefully on
// (original kept, status `failed`, no data loss).
const VALIDATION_DECODE_EDGE = 400;

/**
 * How long the HEIC child process is allowed to run before it is killed.
 *
 * This is the number that actually bounds the HEIC path, so it is chosen
 * from measurement at both ends. All times are `heic-convert` wall clock on
 * this machine (Node 26.0.0, heic-convert 2.1.0 / libheif-js 1.23.5, idle),
 * on grids built from `iphone.heic`'s own real 1440x960 HEVC tile with an
 * honest canvas and honest tile `ispe` — i.e. files libheif decodes to
 * completion and returns a real JPEG for:
 *
 * | legitimate input | wall clock |
 * |---|---|
 * | `iphone.heic` (1.4 MP) | 185-267 ms |
 * | 12.4 MP, 9 tiles | 1,487-1,849 ms |
 * | 49.8 MP, 36 tiles (a Pixel 9 Pro full-res photo) | 6,209-6,535 ms |
 * | 77.4 MP, 56 tiles | 9,387-10,182 ms |
 * | 78.8 MP, 57 tiles (at `MAX_INPUT_PIXELS`) | 9,138-9,815 ms |
 *
 * So the slowest *legitimate* conversion this app can be handed — one right
 * at the 80 MP pixel ceiling — costs about 10 s, and 20 s is twice that.
 * About 60% of it is not libheif at all: split out, the 78.8 MP case is
 * ~4.0 s of libheif decode and ~5.8 s of `heic-convert`'s pure-JS
 * (`jpeg-js`) encode of the resulting 33 MB JPEG. That is worth knowing
 * because it means the number below is dominated by an encode this app
 * immediately re-encodes in `render.ts`; handing the raw frame to sharp
 * instead would roughly halve it, and halve this timeout with it. Not done
 * here: it changes the bytes `decodeUpload` returns for every HEIC upload,
 * which is a separate decision from bounding the decode.
 *
 * And the attacks this bound exists for — each one measured against fix
 * round 3's code on this machine, each running libheif to completion, and
 * three of the four containing no malformed byte at all:
 *
 * | attack (file size) | round 3 | round 4 |
 * |---|---|---|
 * | 784 references to one real tile (199,234 B) | `image_too_large` 1 ms | 20.0 s |
 * | the same + a 3-byte duplicate `ipma` entry (199,237 B) | `ok` **53.3 s** | 20.0 s |
 * | the same + 50,000 filler boxes before `meta` (599,234 B) | `ok` **55.3 s** | 20.0 s |
 * | nested grids, depth 2 fanout 57 (197,963 B) | `ok` **126.9 s** | 20.0 s |
 *
 * 20,000 ms sits 2x above the slowest legitimate conversion and 2.7-6.3x
 * below the three unbounded routes. The honest limitation: a production host slower
 * than this machine shifts both columns together, so on a host 2x slower a
 * genuine 80 MP HEIC would time out and be reported `corrupt_image`. No
 * shipping phone sensor is at 80 MP (the largest found is the 64 MP class,
 * `MAX_INPUT_PIXELS`' own table), and the realistic worst case — a 50 MP
 * flagship photo at 6.5 s — has 3x of headroom.
 */
const HEIC_TIMEOUT_MS = 20_000;

/**
 * The child's V8 old-space cap, in MiB. V8 adds its own fixed overhead on
 * top, so the resulting `heap_size_limit` is ~608 MiB at this setting.
 *
 * Measured on the 78.8 MP legitimate grid above, 3 runs each: at 256 MiB the
 * child dies with a V8 fatal OOM (`exit 134`) on 2 of 3 runs; 288 MiB is the
 * boundary where it starts passing; 512 MiB completes in 9.6-10.8 s every
 * time. 512 is therefore ~1.8x the smallest cap that does not refuse a valid
 * photo at the pixel ceiling, and still small enough that the child cannot
 * take out a 2 GB host with Postgres co-resident (NFR-1.5).
 *
 * What this does and does not bound, measured rather than assumed: it does
 * bound the allocation round 2 found — `heic-decode` builds a
 * `Uint8ClampedArray(width * height * 4)` from the *declared* extent before
 * libheif decodes anything, and that is a JS typed array, so it is inside
 * the cap. It does *not* bound libheif's own WASM heap: observed RSS on the
 * same legitimate 78.8 MP file at a 512 MiB cap ranged 417-799 MiB across
 * runs, and 1,372 MiB once at a 352 MiB cap. The wall-clock timeout is the
 * bound that holds for everything; this one is what turns the specific
 * declared-size allocation into a dead child instead of a dead web process.
 */
const HEIC_HEAP_MB = 512;

/**
 * How many HEIC decodes may have a child process alive at the same time.
 *
 * `HEIC_TIMEOUT_MS` and `HEIC_HEAP_MB` bound *one* decode. They say nothing
 * about how many decodes exist at once, and the memory is in the children,
 * so without this the upload route's cost is unbounded in the one dimension
 * an attacker controls for free: concurrency. Combined child RSS at the
 * moment of peak, measured on this machine (Node 26.0.0, 8 GB, sampling
 * `ps -o rss` every 50 ms, no cap in place), on legitimate tiled grids built
 * from `iphone.heic`'s own real HEVC tile:
 *
 * | concurrent | 1.4 MP fixture | 12.4 MP | 49.8 MP | 78.8 MP (ceiling) |
 * |---|---|---|---|---|
 * | 1 |   166 MiB |   398 MiB | 1,202 MiB | 1,682 MiB |
 * | 2 |   340 MiB |   812 MiB | 2,320 MiB | 2,568 MiB |
 * | 3 |   504 MiB | 1,152 MiB | 2,448 MiB | 2,792 MiB |
 * | 4 |   647 MiB | 1,744 MiB | 3,109 MiB | 3,166 MiB |
 *
 * (Per-child peak *falls* as concurrency rises — 1,682 MiB alone vs 791 MiB
 * each at four — because the children's peaks stop coinciding once they
 * contend for 8 cores. The combined column is the one that matters, and it
 * is still rising.)
 *
 * The infrastructure doc specifies a 2-4 GB host with Postgres co-resident,
 * so three or four concurrent real photos exhaust it. Against that, the cost
 * of a *low* limit is latency, because waiters queue: the same measurements
 * give one 12.4 MP decode at 1.85 s and one 49.8 MP at 5.9 s, so at this
 * limit a burst of four 12 MP uploads finishes its last decode around 3.8 s,
 * inside NFR-2.3's five seconds, where a limit of 1 would put it at 7.4 s.
 * Two is the largest limit whose realistic-input row (812 MiB at 12.4 MP,
 * which is what a phone actually uploads) still fits the small host, and the
 * smallest that keeps a four-deep burst inside the budget.
 *
 * What this does not bound, stated plainly rather than implied: a single
 * child at the 80 MP pixel ceiling peaks at ~1.7 GB on its own, because
 * `HEIC_HEAP_MB` caps V8's heap and not libheif's WASM heap. No concurrency
 * limit above zero fixes that; it argues for the 4 GB end of the host range.
 * And the limit is per *process*, which is the right scope (a process owns
 * the children it spawns) but means the web process and a worker process
 * each get their own allowance. Today only the web process decodes uploads —
 * Task 11's worker renders the *stored* original, which is already JPEG — so
 * that is a note for plan 4's cover uploads rather than a present gap.
 *
 * The worst case it leaves: a queued upload waits for the slots ahead of it,
 * and a slot can be held for `HEIC_TIMEOUT_MS`. So a caller who uploads
 * deliberate 20-second containers can add 20 s of latency for everyone
 * else's HEIC upload, two slots at a time. That is a fairness problem, not a
 * memory one, and the fix for it is a per-account bound (Task 16's rate
 * limit, or a per-account slot) rather than a smaller global limit.
 */
const HEIC_DECODE_CONCURRENCY = 2;

/**
 * The gate itself, module-level so that every caller of `decodeUpload` in a
 * process shares it. It wraps only the child spawn, so the cheap
 * declared-size pre-filter still refuses a bomb in 0 ms without waiting for
 * a slot, and the in-process sharp validation afterwards does not hold one.
 */
const heicDecodeSlots = createSemaphore(HEIC_DECODE_CONCURRENCY);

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
 * walk, which is also what guarantees `offset` advances by at least
 * `BOX_HEADER_BYTES` every iteration — so one walk visits at most
 * `(end - start) / 8` boxes, the nesting below it is a fixed depth, and the
 * whole analysis is therefore bounded by the upload's own size without
 * needing a record budget of its own. (Fix round 3 had one. It was deleted
 * because it was starvable: 50,000 eight-byte filler boxes ahead of `meta`
 * exhausted it, and "budget exhausted" and "nothing to say" returned the
 * same value, so the file passed through unbounded. Measured cost of not
 * having it, at NFR-3.4's 15 MB byte cap, 5 runs each: 1,966,076 eight-byte
 * top-level boxes 176-200 ms; the same inside one `meta` 193-294 ms; the
 * same as `infe` records inside one `iinf` 171-212 ms; 786,428 `ispe` boxes
 * inside one `ipco` 75-85 ms. So the worst input the byte cap allows costs
 * ~0.3 s of one core, bounded by its own length, which is a price worth
 * paying for a check that cannot be silenced.)
 */
function* childBoxes(buf: Buffer, start: number, end: number): Generator<BoxBounds> {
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

/** Reads an `n`-byte (0, 1-6, or 8) big-endian unsigned integer as a Number. */
function readUIntN(buf: Buffer, offset: number, n: number): number {
  if (n === 0) {
    return 0;
  }
  if (n <= 6) {
    return buf.readUIntBE(offset, n);
  }
  const big = buf.readBigUInt64BE(offset);
  return big > BigInt(Number.MAX_SAFE_INTEGER) ? Infinity : Number(big);
}

/**
 * `iinf`: item_ID -> item type, for items typed `grid` or `iovl` only (every
 * other type is irrelevant to the bound below). `infe` version 0/1 carry no
 * item_type field at all (pre-HEIF) and are skipped; only version 2 (16-bit
 * item_ID) and 3 (32-bit) are read.
 */
function readIinf(
  buf: Buffer,
  box: BoxBounds,
  out: Map<number, "grid" | "iovl">,
): void {
  const start = box.payloadStart;
  if (start + FULL_BOX_PREFIX_BYTES > box.end) {
    return;
  }
  const version = buf[start];
  const countBytes = version === 0 ? 2 : 4;
  const entriesStart = start + FULL_BOX_PREFIX_BYTES + countBytes;
  if (entriesStart > box.end) {
    return;
  }
  for (const infe of childBoxes(buf, entriesStart, box.end)) {
    if (infe.type !== "infe" || infe.payloadStart >= infe.end) {
      continue;
    }
    const infeVersion = buf[infe.payloadStart];
    let itemId: number;
    let typeOffset: number;
    if (infeVersion === 2) {
      if (infe.payloadStart + FULL_BOX_PREFIX_BYTES + 8 > infe.end) {
        continue;
      }
      itemId = buf.readUInt16BE(infe.payloadStart + FULL_BOX_PREFIX_BYTES);
      typeOffset = infe.payloadStart + FULL_BOX_PREFIX_BYTES + 4;
    } else if (infeVersion === 3) {
      if (infe.payloadStart + FULL_BOX_PREFIX_BYTES + 10 > infe.end) {
        continue;
      }
      itemId = buf.readUInt32BE(infe.payloadStart + FULL_BOX_PREFIX_BYTES);
      typeOffset = infe.payloadStart + FULL_BOX_PREFIX_BYTES + 6;
    } else {
      continue;
    }
    const type = buf.toString("ascii", typeOffset, typeOffset + 4);
    if (type === "grid" || type === "iovl") {
      out.set(itemId, type);
    }
  }
}

type ItemLocation = {
  constructionMethod: number;
  baseOffset: number;
  extentOffset: number;
  extentLength: number;
};

/**
 * `iloc`: item_ID -> where its bytes live, for items that have exactly one
 * extent (a `grid`/`iovl` descriptor is a small, single, un-fragmented
 * record in every encoder this was checked against — an item with more than
 * one extent is dropped rather than guessed at). Only `offset_size`/
 * `length_size`/`base_offset_size`/`index_size` of 0, 4 or 8 bytes are
 * supported, which is every value any real encoder uses; anything else
 * aborts the whole box rather than mis-parsing it.
 *
 * `item_count` and `extent_count` are attacker-controlled, but every
 * iteration either advances `p` by at least two bytes or returns, so the
 * loops are bounded by the box's own payload length.
 */
function readIloc(buf: Buffer, box: BoxBounds, out: Map<number, ItemLocation>): void {
  const start = box.payloadStart;
  const end = box.end;
  if (start + FULL_BOX_PREFIX_BYTES + 2 > end) {
    return;
  }
  const version = buf[start];
  if (version > 2) {
    return;
  }
  let p = start + FULL_BOX_PREFIX_BYTES;
  const sizesByte1 = buf[p];
  p += 1;
  const offsetSize = sizesByte1 >> 4;
  const lengthSize = sizesByte1 & 0xf;
  const sizesByte2 = buf[p];
  p += 1;
  const baseOffsetSize = sizesByte2 >> 4;
  const indexSize = sizesByte2 & 0xf;
  const supportedSize = (n: number) => n === 0 || n === 4 || n === 8;
  if (
    !supportedSize(offsetSize) ||
    !supportedSize(lengthSize) ||
    !supportedSize(baseOffsetSize) ||
    ((version === 1 || version === 2) && !supportedSize(indexSize))
  ) {
    return;
  }

  let itemCount: number;
  if (version < 2) {
    if (p + 2 > end) {
      return;
    }
    itemCount = buf.readUInt16BE(p);
    p += 2;
  } else {
    if (p + 4 > end) {
      return;
    }
    itemCount = buf.readUInt32BE(p);
    p += 4;
  }

  for (let i = 0; i < itemCount; i++) {
    let itemId: number;
    if (version < 2) {
      if (p + 2 > end) {
        return;
      }
      itemId = buf.readUInt16BE(p);
      p += 2;
    } else {
      if (p + 4 > end) {
        return;
      }
      itemId = buf.readUInt32BE(p);
      p += 4;
    }
    let constructionMethod = 0;
    if (version === 1 || version === 2) {
      if (p + 2 > end) {
        return;
      }
      constructionMethod = buf.readUInt16BE(p) & 0xf;
      p += 2;
    }
    if (p + 2 > end) {
      return;
    }
    p += 2; // data_reference_index, unused: this app never uses external files.
    if (p + baseOffsetSize > end) {
      return;
    }
    const baseOffset = readUIntN(buf, p, baseOffsetSize);
    p += baseOffsetSize;
    if (p + 2 > end) {
      return;
    }
    const extentCount = buf.readUInt16BE(p);
    p += 2;

    let firstExtent: { extentOffset: number; extentLength: number } | null = null;
    for (let j = 0; j < extentCount; j++) {
      if ((version === 1 || version === 2) && indexSize > 0) {
        if (p + indexSize > end) {
          return;
        }
        p += indexSize;
      }
      if (p + offsetSize + lengthSize > end) {
        return;
      }
      const extentOffset = readUIntN(buf, p, offsetSize);
      p += offsetSize;
      const extentLength = readUIntN(buf, p, lengthSize);
      p += lengthSize;
      if (j === 0) {
        firstExtent = { extentOffset, extentLength };
      }
      if (offsetSize === 0 && lengthSize === 0 && indexSize === 0) {
        // Nothing in this extent record consumes a byte, so continuing would
        // spin `extentCount` (up to 65,535) times for no information.
        break;
      }
    }

    if (extentCount === 1 && firstExtent) {
      out.set(itemId, { constructionMethod, baseOffset, ...firstExtent });
    }
  }
}

/** Resolves an item's single extent to an absolute, bounds-checked `[start, end)`. */
function resolveItemBytes(
  buf: Buffer,
  idatBox: BoxBounds | null,
  loc: ItemLocation,
): { start: number; end: number } | null {
  if (loc.constructionMethod === 0) {
    // construction_method 0: an absolute file offset.
    const start = loc.baseOffset + loc.extentOffset;
    const end = start + loc.extentLength;
    if (
      !Number.isFinite(start) ||
      !Number.isFinite(end) ||
      start < 0 ||
      end > buf.length ||
      end < start
    ) {
      return null;
    }
    return { start, end };
  }
  if (loc.constructionMethod === 1) {
    // construction_method 1: an offset relative to the start of `idat`'s
    // payload, within the same `meta`.
    if (!idatBox) {
      return null;
    }
    const start = idatBox.payloadStart + loc.baseOffset + loc.extentOffset;
    const end = start + loc.extentLength;
    if (
      !Number.isFinite(start) ||
      !Number.isFinite(end) ||
      start < idatBox.payloadStart ||
      end > idatBox.end
    ) {
      return null;
    }
    return { start, end };
  }
  // construction_method 2 (another item's data) is not followed.
  return null;
}

/**
 * Reads a `grid` item's own declared canvas: `ISO/IEC 23008-12` 6.6.2 lays
 * out `version`(8), `flags`(8) — `FieldLength = ((flags & 1) + 1) * 16` —
 * `rows_minus_one`(8), `columns_minus_one`(8), then `output_width`/
 * `output_height` at that field length.
 */
function readGridOutputPixels(buf: Buffer, start: number, end: number): number | null {
  if (start + 4 > end) {
    return null;
  }
  const flags = buf[start + 1];
  const fieldBytes = flags & 1 ? 4 : 2;
  const fieldsStart = start + 4;
  if (fieldsStart + fieldBytes * 2 > end) {
    return null;
  }
  const width =
    fieldBytes === 4 ? buf.readUInt32BE(fieldsStart) : buf.readUInt16BE(fieldsStart);
  const height =
    fieldBytes === 4
      ? buf.readUInt32BE(fieldsStart + fieldBytes)
      : buf.readUInt16BE(fieldsStart + fieldBytes);
  return width > 0 && height > 0 ? width * height : null;
}

/**
 * Reads an `iovl` item's own declared canvas: 6.6.3 lays out `version`(8),
 * `flags`(8), `canvas_fill_value`(4 x 16 bits = 8 bytes), then
 * `output_width`/`output_height` at the same field length as `grid`.
 */
function readOverlayOutputPixels(buf: Buffer, start: number, end: number): number | null {
  if (start + 2 > end) {
    return null;
  }
  const flags = buf[start + 1];
  const fieldBytes = flags & 1 ? 4 : 2;
  const fieldsStart = start + 2 + 8;
  if (fieldsStart + fieldBytes * 2 > end) {
    return null;
  }
  const width =
    fieldBytes === 4 ? buf.readUInt32BE(fieldsStart) : buf.readUInt16BE(fieldsStart);
  const height =
    fieldBytes === 4
      ? buf.readUInt32BE(fieldsStart + fieldBytes)
      : buf.readUInt16BE(fieldsStart + fieldBytes);
  return width > 0 && height > 0 ? width * height : null;
}

/**
 * The largest output canvas this HEIF container *declares*, or `null` if it
 * declares none this parser can read. A cheap pre-filter, not the bound:
 * the bound is `convertHeicInChild`'s timeout and heap cap. Two signals,
 * both of them a declared *output size* rather than a prediction of what
 * libheif will do with it:
 *
 * 1. **The maximum over every `ispe` box.** `heic-decode` allocates
 *    `width * height * 4` straight from the declared extent before libheif
 *    decodes anything (fix round 2 measured 1,526 MiB from a 200 KB file,
 *    and a fatal, uncatchable V8 abort from a single raised byte), so the
 *    declared extent is worth refusing before the bytes go anywhere. The
 *    child process now contains that abort, but refusing it here costs 0 ms
 *    instead of a process spawn.
 *
 * 2. **A derived item's own declared canvas**, read directly from its
 *    `grid`/`iovl` payload. Signal 1 is not enough on its own: a `grid` or
 *    `iovl` item is required to carry an `ispe` property, but nothing
 *    requires that `ispe` to agree with the `output_width`/`output_height`
 *    the item's *own payload* declares, and it is the payload's value that
 *    libheif allocates a compositing canvas for. Measured: a hand-built
 *    `iovl` whose `ispe` says 1440x960 (matching its one real source tile)
 *    but whose payload declares 20000x20000 decodes to 907 MiB RSS in
 *    972 ms, while signal 1 alone reports 1,382,400 px — 58x under the
 *    ceiling — and never fires.
 *
 * Neither signal can refuse a valid photograph, which is the property that
 * matters and the one a *work* prediction does not have. A real file's
 * declared output size is its real output size; a prediction of decode cost
 * has to model libheif, and fix round 3 measured it both failing to bound
 * (three routes, none of them needing a malformed byte) and refusing genuine
 * 48/50/64 MP HDR photos, whose ISO 21496-1 `tmap` item legitimately
 * references two full-size images and so computed `2 x full resolution`.
 * That signal is gone. Do not reintroduce it.
 *
 * Exhausting nothing, refusing nothing, and returning `null` are all the
 * same outcome here: the file goes to the child, which is bounded anyway.
 */
function declaredCanvasPixels(buf: Buffer): number | null {
  let max: number | null = null;
  const note = (pixels: number | null) => {
    if (pixels !== null && (max === null || pixels > max)) {
      max = pixels;
    }
  };

  // meta > {iprp > ipco > ispe, iinf, iloc, idat}. `meta` is a FullBox; the
  // others plain containers (iprp/ipco) or records parsed directly
  // (iinf/iloc). Depth from `meta` is fixed, so no amount of nesting in the
  // input can drive recursion.
  for (const meta of childBoxes(buf, 0, buf.length)) {
    if (meta.type !== "meta") {
      continue;
    }
    const metaChildrenStart = meta.payloadStart + FULL_BOX_PREFIX_BYTES;

    let idatBox: BoxBounds | null = null;
    const derivedItemTypes = new Map<number, "grid" | "iovl">();
    const itemLocations = new Map<number, ItemLocation>();

    for (const child of childBoxes(buf, metaChildrenStart, meta.end)) {
      if (child.type === "idat") {
        if (!idatBox) {
          idatBox = child;
        }
      } else if (child.type === "iinf") {
        readIinf(buf, child, derivedItemTypes);
      } else if (child.type === "iloc") {
        readIloc(buf, child, itemLocations);
      } else if (child.type === "iprp") {
        for (const grandchild of childBoxes(buf, child.payloadStart, child.end)) {
          if (grandchild.type !== "ipco") {
            continue;
          }
          for (const prop of childBoxes(buf, grandchild.payloadStart, grandchild.end)) {
            // Signal 1.
            if (prop.type !== "ispe" || prop.payloadStart + ISPE_PAYLOAD_BYTES > prop.end) {
              continue;
            }
            const width = buf.readUInt32BE(prop.payloadStart + FULL_BOX_PREFIX_BYTES);
            const height = buf.readUInt32BE(prop.payloadStart + FULL_BOX_PREFIX_BYTES + 4);
            if (width > 0 && height > 0) {
              note(width * height);
            }
          }
        }
      }
    }

    // Signal 2: a derived item's own declared canvas.
    for (const [itemId, type] of derivedItemTypes) {
      const loc = itemLocations.get(itemId);
      if (!loc) {
        continue;
      }
      const bytes = resolveItemBytes(buf, idatBox, loc);
      if (!bytes) {
        continue;
      }
      note(
        type === "grid"
          ? readGridOutputPixels(buf, bytes.start, bytes.end)
          : readOverlayOutputPixels(buf, bytes.start, bytes.end),
      );
    }
  }

  return max;
}

/**
 * Where `heic-convert` lives, as an absolute path, resolved once in the
 * parent. The child is started with `node -e`, which has no containing
 * module, so a bare specifier there would resolve against the cwd — fine in
 * development, not something to depend on in a container. Falls back through
 * the cwd's own `package.json` and finally to the bare specifier, so a
 * layout this does not anticipate degrades to "whatever the child can find"
 * rather than to a hard failure.
 */
let heicConvertPath: string | null = null;

/**
 * The specifier is assembled rather than written, the `resolve` call is made
 * through a variable rather than as `require.resolve("…")`, and
 * `createRequire` is fetched from `process.getBuiltinModule` rather than
 * from the static import. All three are load-bearing, and all three were
 * measured at plan 1 Task 16 — the first task whose *route* pulled this file
 * into the Next build graph, which is why none of it showed up before.
 *
 * What the bundler did to this function, in the order it was found:
 *
 * 1. Turbopack recognises `<require>.resolve(<string literal>)` and replaces
 *    it with **its own numeric module id**. The built chunk read
 *    `try{return v=90501}`, the child was started with `argv[1] = 90501`,
 *    `require(90501)` threw, and *every HEIC came back `corrupt_image`* from
 *    `next start` — while `next dev`, the worker and the whole suite decoded
 *    the same file happily.
 * 2. `serverExternalPackages: ["heic-convert"]` does **not** fix it, which
 *    is why `next.config.ts` does not carry it: with the package external
 *    the rewrite still happened and the id merely changed to 90785. Once
 *    (1) and (3) were fixed the option became inert — with no literal left,
 *    `heic-convert` is not in the build graph at all, and the clean build
 *    emits no warning with or without it.
 * 3. With the call shape disguised, the build compiled `createRequire(base)`
 *    itself to `(void 0)` — the static `node:module` import does not survive
 *    — so both attempts threw and the function degraded to its
 *    bare-specifier fallback. That *happens* to work, because `node -e`
 *    resolves a bare specifier from the cwd, but it is exactly the cwd
 *    dependence the fallback exists to be a last resort for, reached
 *    silently on every photograph.
 *
 * `process.getBuiltinModule` is the fix for (3): a runtime lookup of a
 * builtin, with nothing for a bundler to rewrite. Verified in the built
 * chunk, and behaviourally in the way that separates a real resolve from the
 * fallback — `next start` run from `/tmp`, where a bare specifier cannot
 * resolve, still answers 201 to a HEIC upload.
 */
const HEIC_PACKAGE = ["heic", "convert"].join("-");

function resolveHeicConvert(): string {
  if (heicConvertPath !== null) {
    return heicConvertPath;
  }
  const bases = [import.meta.url, pathToFileURL(path.join(process.cwd(), "package.json")).href];
  for (const base of bases) {
    try {
      const requireFrom =
        process.getBuiltinModule("node:module").createRequire ?? createRequire;
      const resolveSpecifier: (specifier: string) => string =
        requireFrom(base).resolve;
      heicConvertPath = resolveSpecifier(HEIC_PACKAGE);
      return heicConvertPath;
    } catch {
      // Try the next base.
    }
  }
  heicConvertPath = HEIC_PACKAGE;
  return heicConvertPath;
}

/**
 * Converts HEIC bytes to JPEG in a child process with a hard wall-clock kill
 * and a V8 heap cap.
 *
 * This is the bound on the HEIC path, and it is an *enforcement* bound: it
 * does not need to understand what the container asks libheif to do, which
 * is why it holds for container shapes nobody has enumerated. Fix rounds 1-3
 * each predicted the decode's cost from container metadata, and each
 * prediction was defeated by a well-formed file (a grid of grids, 50,000
 * filler boxes, a three-byte `ipma` divergence) while also refusing real
 * photographs. See `HEIC_TIMEOUT_MS` for both columns of measurements.
 *
 * Three things it buys that no in-process check can:
 *
 * - **The uncatchable abort becomes a dead child.** A single raised byte in
 *   `ispe` makes `heic-decode` ask for a 2.6 TB typed array, which trips
 *   V8's `kMaxReasonableBytes` and aborts the process — no `catch` runs.
 *   Measured in a child at this heap cap: `exit 133`, and the parent is
 *   alive and returns a `Result`.
 * - **Runaway CPU is capped** at `HEIC_TIMEOUT_MS` regardless of shape.
 * - **The decode's memory is in another process**, so an over-allocation
 *   kills that process rather than the web process Postgres shares a host
 *   with (NFR-1.5).
 *
 * The timeout kill is `SIGKILL`, not `SIGTERM`: a child spinning inside
 * libheif's WASM is not running JS, so it would never reach a signal
 * handler, and `SIGTERM`'s default disposition can be lost to a pending
 * microtask queue. Nothing in the child owns a resource worth unwinding — it
 * holds one pipe and one buffer — so there is nothing to lose by killing it
 * outright.
 *
 * Lifecycle: the timer is cleared and the child killed on `close`, on an
 * `error` from `spawn` itself, and on the timeout. `close` (not `exit`) is
 * what resolves the promise, so fd 3 is fully drained first. The promise is
 * settled exactly once.
 */
async function convertHeicInChild(input: Buffer): Promise<Buffer | null> {
  return new Promise<Buffer | null>((resolve) => {
    let settled = false;
    const finish = (value: Buffer | null) => {
      if (settled) {
        return;
      }
      settled = true;
      clearTimeout(timer);
      if (child.exitCode === null && child.signalCode === null) {
        child.kill("SIGKILL");
      }
      resolve(value);
    };

    // NODE_OPTIONS is stripped so that an inherited `--max-old-space-size`
    // or loader hook cannot change what this child is, and so the cap below
    // is the only one in play.
    const env = { ...process.env };
    delete env.NODE_OPTIONS;
    const child = spawn(
      process.execPath,
      [`--max-old-space-size=${HEIC_HEAP_MB}`, "-e", HEIC_CHILD_SOURCE, resolveHeicConvert()],
      { stdio: ["pipe", "ignore", "ignore", "pipe"], env },
    );

    const timer = setTimeout(() => {
      child.kill("SIGKILL");
    }, HEIC_TIMEOUT_MS);

    const out = child.stdio[3] as Readable | null | undefined;
    const chunks: Buffer[] = [];
    out?.on("data", (chunk: Buffer) => chunks.push(chunk));
    out?.on("error", () => finish(null));

    // A child that died before reading its input turns the write into EPIPE,
    // which must not become an unhandled error event.
    child.stdin?.on("error", () => {});
    child.stdin?.end(input);

    child.on("error", () => finish(null));
    child.on("close", (code, signal) => {
      finish(code === 0 && signal === null && chunks.length > 0 ? Buffer.concat(chunks) : null);
    });
  });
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
 * That pixel work is done at a `resize` to `VALIDATION_DECODE_EDGE` rather
 * than at full size — see that constant's doc comment for the measurements
 * behind the specific edge chosen and its residual gap. Together with
 * `openImage`'s pixel ceiling that is what keeps this safe to run on the
 * request path.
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
    // `openImage`'s ceiling cannot reach this path — libheif decodes the
    // container before sharp sees anything — so the container's own declared
    // output size is checked first. This is a pre-filter: it refuses the
    // obvious bombs in 0 ms without spawning anything, and a container with
    // no readable canvas is *not* refused on that basis (valid files whose
    // properties this parser cannot follow must still decode). Everything it
    // passes is bounded by the child process instead.
    const declaredPixels = declaredCanvasPixels(input);
    if (declaredPixels !== null && declaredPixels > MAX_INPUT_PIXELS) {
      return err("image_too_large");
    }

    // Queued, not refused, if the slots are full: a slow upload is
    // acceptable and a refused one loses the user's photo. See
    // `HEIC_DECODE_CONCURRENCY` for the limit and the measurements behind it.
    const jpegBuffer = await heicDecodeSlots.run(() => convertHeicInChild(input));
    if (jpegBuffer === null) {
      // A timeout kill, an OOM kill, a V8 fatal abort and a `heic-convert`
      // rejection all arrive here. They are all `corrupt_image`: only the
      // pre-filter above, which knows it is looking at a declared size,
      // reports `image_too_large`. The one case this label is wrong for is
      // an infrastructure failure (the child could not be spawned at all) —
      // `DecodeError` has no code for that, and Task 11's degrade path
      // (original kept, status `failed`) is the same either way.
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
