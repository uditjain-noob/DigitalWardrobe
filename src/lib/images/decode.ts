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

// 400px on the long edge, not the 32px fix round 1 chose. Measured (this
// round, this machine): a sweep of 168 single-bit mutations of `upright.jpg`
// (every offset at roughly each 1/25 of the file, every offset in its last
// 16 bytes, and a dense band approaching and inside its final 24 bytes, each
// flipped at bits 0/3/7) found 97 that a 32px `resize` accepted and a
// full-size decode rejected — and `render()` (which never resizes to 32)
// then failed on all 97 of 97 (both `renderDisplay` and `renderThumbnail`,
// checked directly), so "anything that passes `decodeUpload` will render"
// was false. At 400px the same sweep on the same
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

/**
 * The total number of records (ISOBMFF boxes, `ipma` item/association
 * entries, `iloc` item/extent entries, `iref` tile references) the HEIF
 * container analysis below will examine before it gives up on the rest of
 * the file. Shared across every sub-walk in one `declaredHeifWork` call, so
 * the bound is on *total* work, not on any single box type.
 *
 * Why a budget at all: the box walk is synchronous, on the main thread,
 * before any async work. Measured worst case at the 15 MB NFR-3.4 cap: 1.87
 * million 8-byte top-level boxes cost 228ms (~0.12us/box). That is not
 * alarming by itself, but it is cheap to bound, and the new `ipma`/`iloc`/
 * `iref` record-level parsers this round adds are new surface of the same
 * kind that a hostile file could pad independently of box count.
 *
 * Why 50,000: a real, complex tiled 48MP HEIC (per `declaredGridTileWork`'s
 * doc comment) has on the order of a few hundred boxes and items end to
 * end — thumbnail, ~192 tiles, their `hvcC`/`ispe` properties, one `dimg`
 * reference list. 50,000 is multiple orders of magnitude above that, so no
 * legitimate file is at risk of exhausting it, while bounding worst-case
 * cost to roughly 50,000 * 0.12-0.2us =~ 6-10ms (measured below). Exhausting
 * the budget never refuses a file on its own — every function below simply
 * stops looking and returns whatever it already found (or `null`), falling
 * through to the same "no opinion" path a parse failure already takes.
 */
const MAX_RECORDS_VISITED = 50_000;

type Budget = { remaining: number };

/** Spends `n` units of `budget`. Returns false (and zeroes it) once it can't. */
function spend(budget: Budget, n = 1): boolean {
  if (budget.remaining < n) {
    budget.remaining = 0;
    return false;
  }
  budget.remaining -= n;
  return true;
}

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
 * terminates. `budget` additionally bounds how many boxes this walk (and
 * every other walk sharing the same `budget`) will visit in total — see
 * `MAX_RECORDS_VISITED`.
 */
function* childBoxes(
  buf: Buffer,
  start: number,
  end: number,
  budget: Budget,
): Generator<BoxBounds> {
  let offset = start;

  while (offset + BOX_HEADER_BYTES <= end) {
    if (!spend(budget)) {
      return;
    }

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
 * The pixel count of each property in one `ipco` box, in order (1-based
 * `ipma` property indices address this array as `props[index - 1]`), or
 * `null` at any index that is not an `ispe` with a readable payload.
 */
function readIpco(buf: Buffer, ipco: BoxBounds, budget: Budget): (number | null)[] {
  const props: (number | null)[] = [];
  for (const prop of childBoxes(buf, ipco.payloadStart, ipco.end, budget)) {
    if (prop.type === "ispe" && prop.payloadStart + ISPE_PAYLOAD_BYTES <= prop.end) {
      const width = buf.readUInt32BE(prop.payloadStart + FULL_BOX_PREFIX_BYTES);
      const height = buf.readUInt32BE(prop.payloadStart + FULL_BOX_PREFIX_BYTES + 4);
      props.push(width > 0 && height > 0 ? width * height : null);
    } else {
      props.push(null);
    }
  }
  return props;
}

/**
 * `ipma`: item_ID -> the list of 1-based property indices associated with
 * it. Handles both ID widths (version 0 = 16-bit, else 32-bit) and both
 * index widths (flags bit 0 set = 15-bit, else 7-bit; the essential bit is
 * stripped). Every entry and every per-item association spends one unit of
 * `budget` — `entry_count`/`association_count` are attacker-controlled
 * fields, so without this an `ipma` box could demand far more parsing than
 * its own box-walk cost (one box) would suggest.
 */
function readIpma(buf: Buffer, ipma: BoxBounds, budget: Budget): Map<number, number[]> {
  const map = new Map<number, number[]>();
  const start = ipma.payloadStart;
  const end = ipma.end;
  if (start + FULL_BOX_PREFIX_BYTES + 4 > end) {
    return map;
  }
  const version = buf[start];
  const flagsLowByte = buf[start + 3];
  let p = start + FULL_BOX_PREFIX_BYTES;
  const entryCount = buf.readUInt32BE(p);
  p += 4;
  const idBytes = version < 1 ? 2 : 4;
  const indexIs15Bit = (flagsLowByte & 1) === 1;

  for (let i = 0; i < entryCount; i++) {
    if (!spend(budget) || p + idBytes + 1 > end) {
      return map;
    }
    const itemId = idBytes === 2 ? buf.readUInt16BE(p) : buf.readUInt32BE(p);
    p += idBytes;
    const assocCount = buf[p];
    p += 1;
    const indices: number[] = [];
    for (let j = 0; j < assocCount; j++) {
      const entryBytes = indexIs15Bit ? 2 : 1;
      if (!spend(budget) || p + entryBytes > end) {
        return map;
      }
      const raw = indexIs15Bit ? buf.readUInt16BE(p) : buf[p];
      indices.push(raw & (indexIs15Bit ? 0x7fff : 0x7f));
      p += entryBytes;
    }
    map.set(itemId, indices);
  }
  return map;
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
  budget: Budget,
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
  for (const infe of childBoxes(buf, entriesStart, box.end, budget)) {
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
 */
function readIloc(
  buf: Buffer,
  box: BoxBounds,
  budget: Budget,
  out: Map<number, ItemLocation>,
): void {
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
    if (!spend(budget)) {
      return;
    }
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
      if (!spend(budget)) {
        return;
      }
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
    }

    if (extentCount === 1 && firstExtent) {
      out.set(itemId, { constructionMethod, baseOffset, ...firstExtent });
    }
  }
}

type DimgReference = { declaredCount: number; toIds: number[] };

/**
 * `iref`'s `dimg` ("derived image") entries: for each, the item it derives
 * and the *declared* `reference_count` alongside however many of its
 * referenced item IDs this walk managed to read before the shared `budget`
 * ran out.
 *
 * `declaredCount` is read once, directly — it costs nothing extra and is
 * never gated by `budget` — and is kept separate from `toIds.length` on
 * purpose: `declaredGridTileWork` multiplies by `declaredCount`, not by how
 * many IDs were actually enumerated, so that a file engineered to exhaust
 * `budget` on decoys *before* this reference list is reached still yields
 * the correct (large) reference count for whatever tile size it *did*
 * manage to resolve, rather than silently understating it. `reference_count`
 * is a 16-bit field (max 65,535) regardless, so enumerating it in full is
 * always cheap on its own; the budget exists for the case of many `dimg`
 * boxes, not a large count in one of them.
 */
function readIref(buf: Buffer, box: BoxBounds, budget: Budget, out: DimgReference[]): void {
  if (box.payloadStart >= box.end) {
    return;
  }
  const version = buf[box.payloadStart];
  const idBytes = version === 0 ? 2 : 4;
  const refsStart = box.payloadStart + FULL_BOX_PREFIX_BYTES;

  for (const ref of childBoxes(buf, refsStart, box.end, budget)) {
    if (ref.type !== "dimg") {
      continue;
    }
    let p = ref.payloadStart;
    if (p + idBytes + 2 > ref.end) {
      continue;
    }
    p += idBytes; // from_item_ID: unused, every reference list is treated the same.
    const declaredCount = buf.readUInt16BE(p);
    p += 2;
    const toIds: number[] = [];
    for (let i = 0; i < declaredCount; i++) {
      if (!spend(budget) || p + idBytes > ref.end) {
        break;
      }
      toIds.push(idBytes === 2 ? buf.readUInt16BE(p) : buf.readUInt32BE(p));
      p += idBytes;
    }
    if (declaredCount > 0) {
      out.push({ declaredCount, toIds });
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
    if (!Number.isFinite(start) || !Number.isFinite(end) || start < 0 || end > buf.length || end < start) {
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
 * The largest number of pixels any signal in this HEIF container implies
 * will be decoded, or `null` if none could be read. Three independent
 * signals, each catching something the others miss:
 *
 * 1. **The maximum over every `ispe` box.** This is round 2's whole bound:
 *    `heic-decode` allocates `width * height * 4` straight from the
 *    *declared* extent before libheif decodes anything (see that round's
 *    report for the 1.5 GiB / fatal-abort measurements), so the declared
 *    extent must be bounded before any byte reaches `heic-convert`.
 *
 * 2. **A derived item's own declared canvas**, read directly from its
 *    `grid`/`iovl` payload. This exists because signal 1 is not enough: a
 *    `grid` or `iovl` item is required to carry an `ispe` property, but
 *    nothing requires that `ispe` to agree with the `output_width`/
 *    `output_height` the item's *own payload* declares, and it is the
 *    payload's value — not `ispe` — that libheif allocates a canvas for
 *    internally while compositing. Measured directly: a hand-built `iovl`
 *    whose `ispe` says 1440x960 (matching its one real source tile) but
 *    whose payload declares a 20000x20000 canvas decodes to **907 MiB
 *    RSS in 972ms**, while signal 1 alone reports 1,382,400 px — 58x under
 *    this app's ceiling — and never fires. (`grid` has the identical
 *    construction, confirmed by the box format; signal 3 below separately
 *    and more directly closes the specific `grid` exploit this round
 *    exists for.)
 *
 * 3. **Total declared tile-decode work**: for every `dimg` item reference
 *    list, `declared reference_count * the largest ispe among the
 *    referenced items`. This is the one signal 1 and 2 both miss, and it is
 *    the critical finding this round exists to close: a `grid` item can
 *    set its own `ispe` *and* its payload's `output_width`/`output_height`
 *    to agree with each other and with the real tile size — both signals 1
 *    and 2 then see nothing wrong — while independently declaring far more
 *    rows/columns than the canvas needs, each pointing at the same real
 *    tile item repeated. Measured: a 1440x960-canvas `grid` built from
 *    `iphone.heic`'s own real 1440x960 tile, referenced 784 times (28x28),
 *    stays a 199,280-byte file, reports 1,382,400 px on signals 1 and 2
 *    (37x *under* the ceiling), and costs libheif **~1.08 gigapixels of
 *    real decode work — 142 MiB peak RSS but 37-39 seconds of wall time** —
 *    because it decodes and discards 784 copies of a genuine 1440x960 tile
 *    to fill a canvas it then rejects for a size mismatch. At Task 16's 200
 *    uploads/hour/account with nothing serialising them, one account can
 *    demand multiple CPU-hours per hour this way, and every request looks
 *    like a success (the file is eventually refused, 38 seconds later, with
 *    *normal* memory) rather than an error any existing check would catch.
 *    A legitimate tiled photo's total tile work is approximately its own
 *    canvas area (a 48MP iPhone photo is roughly 192 tiles of 512x512 =~
 *    50MP), so this bound tracks genuine decode cost rather than being an
 *    arbitrary multiplier, and it cannot reject a real photo for the same
 *    reason signal 1's "maximum over every ispe" cannot: no legitimate
 *    encoder declares more total tile area than its own canvas.
 *
 * `iovl` was not reachable by the original review (it could not build a
 * well-formed one) but is reachable and was built for this round: libheif
 * enforces its own internal cap on the number of images one overlay may
 * composite (measured: refused, cheaply, above 5 real references — far
 * below anything that would make signal 3's reference-count multiplier
 * relevant to `iovl` in practice), which is why `iovl`'s exploitable
 * dimension is its *canvas* (signal 2) rather than its reference count.
 * `grid` has no such internal cap on tile count (the 784-reference case
 * above decoded in full before libheif complained), which is why signal 3
 * exists at all.
 *
 * All of the box/record walks above share one `Budget` (`MAX_RECORDS_VISITED`),
 * so no combination of input can make this analysis cost more than that
 * budget allows — see its own doc comment for the one honest limitation
 * that follows from sharing it: a file that spends almost the entire budget
 * on decoy records *before* the real `dimg` reference list could, in
 * principle, exhaust the budget before resolving any tile's pixel size for
 * that list, leaving signal 3 blind to it. Signals 1 and 2 do not share
 * this specific weakness (they need only the tiny ipco/iinf/iloc/idat
 * records for whichever item they are directly evaluating), so an attacker
 * would need to additionally keep the `ispe` and derived-canvas fields
 * honest to hide from every signal at once — not demonstrated, and
 * increasingly contrived, but not disproven either.
 */
function declaredHeifWork(buf: Buffer): number | null {
  const budget: Budget = { remaining: MAX_RECORDS_VISITED };
  let max: number | null = null;
  const note = (pixels: number | null) => {
    if (pixels !== null && (max === null || pixels > max)) {
      max = pixels;
    }
  };

  // meta > {iprp > ipco > ispe, iprp > ipma, iinf, iloc, iref, idat}. `meta`
  // is a FullBox; the others plain containers (iprp/ipco) or records parsed
  // directly (ipma/iinf/iloc/iref). Depth from `meta` is fixed, so no amount
  // of nesting in the input can drive recursion.
  for (const meta of childBoxes(buf, 0, buf.length, budget)) {
    if (meta.type !== "meta") {
      continue;
    }
    const metaChildrenStart = meta.payloadStart + FULL_BOX_PREFIX_BYTES;

    let idatBox: BoxBounds | null = null;
    const derivedItemTypes = new Map<number, "grid" | "iovl">();
    const itemLocations = new Map<number, ItemLocation>();
    const dimgRefs: DimgReference[] = [];
    const pixelsByItem = new Map<number, number>();

    for (const child of childBoxes(buf, metaChildrenStart, meta.end, budget)) {
      if (child.type === "idat") {
        if (!idatBox) {
          idatBox = child;
        }
      } else if (child.type === "iinf") {
        readIinf(buf, child, budget, derivedItemTypes);
      } else if (child.type === "iloc") {
        readIloc(buf, child, budget, itemLocations);
      } else if (child.type === "iref") {
        readIref(buf, child, budget, dimgRefs);
      } else if (child.type === "iprp") {
        let ipcoBox: BoxBounds | null = null;
        let ipmaBox: BoxBounds | null = null;
        for (const grandchild of childBoxes(buf, child.payloadStart, child.end, budget)) {
          if (grandchild.type === "ipco" && !ipcoBox) {
            ipcoBox = grandchild;
          } else if (grandchild.type === "ipma" && !ipmaBox) {
            ipmaBox = grandchild;
          }
        }
        if (ipcoBox) {
          const ipcoProps = readIpco(buf, ipcoBox, budget);
          for (const pixels of ipcoProps) {
            note(pixels); // signal 1
          }
          if (ipmaBox) {
            const assocs = readIpma(buf, ipmaBox, budget);
            for (const [itemId, indices] of assocs) {
              for (const index of indices) {
                const pixels = ipcoProps[index - 1];
                if (pixels !== null && pixels !== undefined) {
                  const prev = pixelsByItem.get(itemId);
                  if (prev === undefined || pixels > prev) {
                    pixelsByItem.set(itemId, pixels);
                  }
                }
              }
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

    // Signal 3: declared reference count x the referenced tiles' own size.
    for (const { declaredCount, toIds } of dimgRefs) {
      let tilePixels = 0;
      for (const id of toIds) {
        const pixels = pixelsByItem.get(id);
        if (pixels !== undefined && pixels > tilePixels) {
          tilePixels = pixels;
        }
      }
      if (tilePixels > 0) {
        note(declaredCount * tilePixels);
      }
    }
  }

  return max;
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
    // `openImage`'s ceiling cannot reach this path — see `declaredHeifWork`
    // — so the container's own declared decode work is checked before any
    // byte is handed to libheif. A container with no readable signal is
    // *not* refused on that basis: it must still reach `heic-convert`, or
    // valid files whose properties this parser cannot follow would be
    // rejected. Measured, that pass-through is safe: with every `ispe`
    // renamed away, libheif allocates nothing and produces a degenerate
    // image that `decodeAndMeasure` then rejects.
    const declaredPixels = declaredHeifWork(input);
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
