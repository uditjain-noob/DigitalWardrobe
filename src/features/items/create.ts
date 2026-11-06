import { randomUUID } from "node:crypto";

import { and, eq, isNull } from "drizzle-orm";

import { db } from "../../db";
import { items, photos, users } from "../../db/schema";
import { decodeUpload } from "../../lib/images/decode";
import { renderMaster } from "../../lib/images/render";
import { enqueueProcessPhoto } from "../../lib/jobs/queue";
import { getObjectStore, photoKey } from "../../lib/storage";
import { err, ok, type Result } from "../../shared/result";

/**
 * NFR-3.4's per-photo ceiling, in bytes: 15 MiB, the binary reading, which
 * is what every phone and OS means by "15 MB" for a photo. Checked before
 * the decode so that a 100 MB upload costs one length comparison rather
 * than a decoder's attention.
 */
const MAX_UPLOAD_BYTES = 15 * 1024 * 1024;

/** A SQLSTATE: five characters, digits and upper-case letters only. */
const SQLSTATE = /^[0-9A-Z]{5}$/;

/**
 * SQLSTATE classes that say "this session went away", not "the server
 * rejected this transaction". A terminated backend reports 57P01 and a
 * severed socket reports class 08, and neither tells us whether a COMMIT
 * already in flight became durable first — so neither is evidence of
 * rollback.
 */
const SESSION_LOSS_CLASSES = new Set(["08", "57"]);

/**
 * Returns the SQLSTATE of a server-reported failure in `error`'s cause chain,
 * or `null` if there is no positive evidence that the server rejected the
 * transaction.
 *
 * This is the whole authorisation for the compensating delete in
 * `createItemFromPhoto`, so what counts as evidence is deliberately narrow.
 * A link qualifies when it looks like a `pg` `DatabaseError` built from a
 * real `ErrorResponse` packet:
 *
 * - a string `severity`, which is pg's `S` field. Only a server error has
 *   one, which is what keeps a Node `Error` whose `code` happens to be
 *   five upper-case characters (`EPIPE`) from reading as a SQLSTATE;
 * - a `code` of SQLSTATE shape whose class is not a session-loss class;
 * - a `severity` that is not `FATAL`/`PANIC`. pg drops the protocol's
 *   non-localised `V` field and keeps only the localised `S`, so this test is
 *   locale-dependent — but it fails in the safe direction (an unrecognised
 *   spelling keeps the object) and the codes that actually arrive as FATAL
 *   are in class 57 anyway, which the class test already excludes.
 *
 * Measured against the real Postgres in this repo (`pg` 8.23.1, Drizzle
 * 0.45.4), which is what each clause is calibrated on:
 *
 * | failure | escaping chain | verdict |
 * |---|---|---|
 * | `BEFORE INSERT` trigger raising | `DrizzleQueryError` → `DatabaseError` P0001 ERROR | evidence |
 * | unique violation | → `DatabaseError` 23505 ERROR | evidence |
 * | deferred constraint failing *at* COMMIT | "Failed query: commit" → `DatabaseError` 23505 ERROR, rows gone | evidence |
 * | backend terminated mid-transaction | "Failed query: rollback" → plain `Error: Client has encountered a connection error and is not queryable`, **no SQLSTATE in the chain** | none |
 * | acknowledgement lost after COMMIT | `Error: Connection terminated unexpectedly` | none |
 *
 * The chain walk is bounded because a cause chain can be cyclic.
 */
function rollbackEvidence(error: unknown): string | null {
  let current = error;
  for (let depth = 0; current instanceof Error && depth < 10; depth++) {
    const { code, severity } = current as Error & {
      code?: unknown;
      severity?: unknown;
    };
    if (
      typeof severity === "string" &&
      severity !== "FATAL" &&
      severity !== "PANIC" &&
      typeof code === "string" &&
      SQLSTATE.test(code) &&
      !SESSION_LOSS_CLASSES.has(code.slice(0, 2))
    ) {
      return code;
    }
    current = current.cause;
  }
  return null;
}

export type CreateItemInput = {
  userId: string;
  bytes: Buffer;
};

export type CreateItemError =
  | "not_verified"
  | "too_large"
  | "unsupported_format"
  | "corrupt_image"
  | "image_too_large"
  // Task 13 (per-account caps, NFR-7.3) returns these two from the cap check
  // marked below.
  | "item_cap_reached"
  | "storage_cap_reached"
  // Task 16 returns this from the route, not from here: the limit is
  // `upload:<userId>`, 200/hour, and it has to be consumed before the
  // request body is read.
  | "rate_limited";

/**
 * Creates an item from one uploaded photo (FR-2.1, FR-3.x capture path).
 *
 * The step order is NFR-5.2's whole implementation, so it is worth being
 * explicit about why each step is where it is:
 *
 * 1. **Verified?** An unverified address must not be able to consume storage
 *    (NFR-7.5), so this is first and costs one indexed lookup.
 * 2. **Size.** A comparison, before anything expensive.
 * 3. **Decode.** Normalises the format and is the only validation that
 *    proves the bytes are really an image (NFR-4.9). For HEIC this is also
 *    the expensive step, and it is concurrency-capped inside `decodeUpload`.
 * 4. **Render the master** (NFR-3.2). Downscaled to 2560 px on the long
 *    edge, upright, EXIF-free. Measured at 140 ms for a 12.2 MP JPEG, so it
 *    is affordable on the request path, and it is what decouples stored
 *    bytes from NFR-3.4's upload cap. Before the cap check, because the cap
 *    counts stored bytes and these are the stored bytes.
 * 5. **Caps** — Task 13's seam, marked below.
 * 6. **Store the master.** Before any row exists, so a storage failure
 *    cannot leave a row pointing at an object that is not there. The worker
 *    renders `display` and `thumb` later, which is what keeps this inside
 *    NFR-2.3's five seconds.
 * 7. **Insert the item and the photo in one transaction.** Either both rows
 *    exist, with the item pointing at the photo, or neither does.
 * 8. **Enqueue.** Last, because it is the only step whose failure leaves
 *    nothing inconsistent.
 *
 * The failure directions that follow from that order: nothing before step 7
 * can leave a row behind, and the only step that can leave an object behind
 * is step 7 — so step 7 deletes the object it was given only when the
 * database has positively reported that it rejected the transaction. Any
 * other failure keeps the object: see the `catch` below for why absence of
 * evidence has to cost an orphan rather than a photograph.
 */
export async function createItemFromPhoto(
  input: CreateItemInput,
): Promise<Result<{ itemId: string; photoId: string }, CreateItemError>> {
  // A deleted account, an unknown user id and an unverified address all take
  // this one path and get the same answer, so a caller cannot learn from the
  // error whether an account exists.
  const [user] = await db
    .select({ emailVerifiedAt: users.emailVerifiedAt })
    .from(users)
    .where(and(eq(users.id, input.userId), isNull(users.deletedAt)));
  if (!user || user.emailVerifiedAt === null) {
    return err("not_verified");
  }

  if (input.bytes.length > MAX_UPLOAD_BYTES) {
    return err("too_large");
  }

  const decoded = await decodeUpload(input.bytes);
  if (!decoded.ok) {
    // `DecodeError`'s three members are all members of `CreateItemError`
    // under the same names, deliberately: the reason a photo was refused is
    // the user's business and does not need translating.
    return err(decoded.error);
  }

  // NFR-3.2: what gets stored as `original` is a downscaled master, not the
  // upload. 2560 px on the long edge, upright, with the EXIF (including any
  // GPS) left behind — see `renderMaster`. Measured: the 12.2 MP
  // `large-15mb.jpg` fixture went from 15,591,647 stored bytes to 2,169,105.
  //
  // Fed `decoded.value.buffer`, never `input.bytes`. For JPEG, PNG and WebP
  // those are the same buffer; for HEIC the decoded buffer is the converted
  // JPEG, and handing sharp the HEIC instead would need libheif inside
  // sharp, which is the portability problem `heic-convert` exists to avoid.
  const master = await renderMaster(decoded.value.buffer);

  // ---------------------------------------------------------------------
  // Task 13's seam. The cap check belongs exactly here — after the master is
  // rendered, because `addingBytes` must be the *stored* size, and before the
  // `put`, because the point of a cap is to not store the bytes. It returns
  // `item_cap_reached` / `storage_cap_reached`, which are already in
  // `CreateItemError` above, so adding it is a two-line insertion here and
  // no change to this function's signature or to any caller:
  //
  //   const caps = await checkCaps({
  //     userId: input.userId,
  //     addingBytes: master.bytes,
  //   });
  //   if (!caps.ok) return err(caps.error);
  // ---------------------------------------------------------------------

  // The id is minted here rather than taken from the row's `defaultRandom()`
  // because the object key contains it and the object is written first.
  // Deriving the key from the row instead would mean either storing the
  // bytes under a temporary key and renaming (two round trips, and a rename
  // is a copy in S3), or inserting the row before the bytes exist — which is
  // the one ordering NFR-5.2 rules out.
  const photoId = randomUUID();
  const key = photoKey(input.userId, photoId, "original");
  const store = getObjectStore();
  await store.put(key, master.buffer, master.contentType);

  let itemId: string;
  try {
    itemId = await db.transaction(async (tx) => {
      const [item] = await tx
        .insert(items)
        .values({ userId: input.userId })
        .returning({ id: items.id });
      await tx.insert(photos).values({
        id: photoId,
        userId: input.userId,
        itemId: item.id,
        originalBytes: master.bytes,
        status: "pending",
        // `width`/`height` stay null: `decoded.value` reports pre-rotation
        // dimensions, and the worker has the post-rotation ones.
      });
      await tx
        .update(items)
        .set({ primaryPhotoId: photoId })
        .where(eq(items.id, item.id));
      return item.id;
    });
  } catch (error) {
    // A rejected `db.transaction` does *not* mean the transaction rolled
    // back, and the three states are not two. Postgres commits and *then*
    // acknowledges, so a failure here is one of:
    //
    //   (a) the server rejected the transaction — it really did roll back;
    //   (b) the rows are durable and only the acknowledgement was lost;
    //   (c) a COMMIT is in flight, outcome not yet decided.
    //
    // Only (a) may delete the object. (b) and (c) must keep it, because
    // deleting there leaves a committed row pointing at nothing — the state
    // NFR-5.2 forbids, and strictly worse than the orphan the delete exists
    // to avoid.
    //
    // Asking the database "is the row there?" cannot separate (a) from (c):
    // measured on this project's Postgres, `transaction_isolation` is
    // `read committed`, so a probe on another pooled connection reads an
    // in-flight COMMIT as *absent* — confidently, and wrongly. (The
    // re-review reproduced exactly that: `photos=1, objects=0`.)
    //
    // So the authorisation comes from the error instead, and the default is
    // inverted: delete only on **positive evidence of rollback**, which is a
    // server `ErrorResponse` carrying a SQLSTATE. Absence of evidence then
    // costs an orphaned object, which is recoverable, instead of a
    // photograph, which is not. What that trades away, measured: a backend
    // terminated mid-transaction (the commonest real rejection) reaches us as
    // a bare `Client has encountered a connection error and is not queryable`
    // with no SQLSTATE anywhere in the chain, so that case now leaves an
    // orphan where the old probe deleted correctly. The orphan sweep is
    // Task 11's.
    const rollback = rollbackEvidence(error);

    // Kept as a veto, not as the authorisation. It is the only check that
    // looks at durable state rather than at an error shape, it costs one
    // indexed read on a path that has already failed, and it covers the case
    // where the SQLSTATE reasoning above turns out to be wrong about some
    // code. A probe that cannot run resolves to "may have landed", so a
    // database that has become unreachable — or a connection acquisition that
    // hits `connectionTimeoutMillis` — keeps the object too.
    const rowLanded =
      rollback === null
        ? true
        : await db
            .select({ id: photos.id })
            .from(photos)
            // Scoped by `userId` as well as by id, per CLAUDE.md's
            // one-boundary rule. Redundant in fact — `photoId` came from
            // `randomUUID()` a few statements above, so no other user's row
            // can carry it — and that is the point: the convention stays
            // mechanical rather than argued.
            .where(and(eq(photos.id, photoId), eq(photos.userId, input.userId)))
            .then(
              (rows) => rows.length > 0,
              () => true,
            );

    if (rollback !== null && !rowLanded) {
      // Nothing references the object and nothing ever will, so delete it —
      // but never at the cost of the real error: a failing delete leaves one
      // orphaned object, while letting its rejection escape would replace the
      // diagnosable cause with a storage error from the cleanup path.
      //
      // What an orphan actually costs, since the comment here once had it
      // backwards: it is *not* charged to the user. Task 13 sums
      // `originalBytes + displayBytes + thumbBytes` over the user's `photos`
      // rows, so an object with no row is invisible to `checkCaps` and shows
      // up only on the operator's object-storage bill. The only handle on it
      // is a key containing a `photoId` no row will ever have, so finding one
      // means listing `users/{userId}/photos/` and diffing against
      // `photos.id` — which is what Task 11's sweep does.
      await store.delete([key]).catch(() => {});
    }

    throw error;
  }

  // Last, and non-fatal. Everything above is committed and consistent: the
  // item exists, its photo row exists and is `pending`, and the original is
  // stored. Failing the call here would tell the user their upload failed
  // when it did not, and they would retry and create a duplicate item —
  // which is the harm NFR-5.2 is about, in reverse. The photo stays
  // `pending`, a state the app already renders (FR-4.8).
  //
  // The residual: nothing then re-enqueues it. Task 11 owns the fix, and the
  // queue lives in the same Postgres as these rows, so the honest version is
  // to enqueue inside the transaction above (a transactional outbox, for
  // free) or to sweep photos left `pending`.
  await enqueueProcessPhoto(photoId).catch(() => {});

  return ok({ itemId, photoId });
}
