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
 * is step 7 — so step 7 deletes the object it was given if, and only if, it
 * can confirm that it did not commit.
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
    // back. Postgres commits and then acknowledges; if the connection dies
    // in between — a terminated backend, a restart, an OOM kill, none of
    // them exotic on the single box the infrastructure doc describes, where
    // Postgres shares memory with the image decoder — the rows are durable
    // and the client is told "Connection terminated unexpectedly". Deleting
    // the object on that path destroys the user's only copy of their photo
    // and leaves a committed row pointing at nothing, which is exactly the
    // state NFR-5.2 forbids and worse than the orphan it was avoiding.
    //
    // So: confirm the row is absent before deleting. One indexed read on a
    // path that has already failed.
    const rowLanded = await db
      .select({ id: photos.id })
      .from(photos)
      .where(eq(photos.id, photoId))
      .then(
        (rows) => rows.length > 0,
        // If even this read fails we cannot tell, so assume it landed. The
        // asymmetry is the whole point: an orphaned object is recoverable
        // (and costs the operator a few megabytes), a deleted original is
        // not recoverable at all.
        () => true,
      );

    if (!rowLanded) {
      // Nothing references the object and nothing ever will, so delete it —
      // but never at the cost of the real error: a failing delete leaves one
      // orphaned object, while letting its rejection escape would replace the
      // diagnosable cause with a storage error from the cleanup path.
      //
      // What the orphan actually costs, since the comment here used to have
      // this backwards: it is *not* charged to the user. Task 13 sums
      // `originalBytes + displayBytes + thumbBytes` over the user's `photos`
      // rows, so an object with no row is invisible to `checkCaps` and shows
      // up only on the operator's object-storage bill. The only handle on it
      // is a key containing a `photoId` no row will ever have, so finding one
      // means listing `users/{userId}/photos/` and diffing against
      // `photos.id` — which no task owns today.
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
