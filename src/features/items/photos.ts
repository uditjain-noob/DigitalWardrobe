import { and, asc, eq, exists, isNull, sql } from "drizzle-orm";

import { db } from "../../db";
import { items, photos } from "../../db/schema";
import { enqueueProcessPhoto } from "../../lib/jobs/queue";
import { getObjectStore, PHOTO_VERSIONS, photoKey } from "../../lib/storage";
import { err, ok, type Result } from "../../shared/result";
import { isUuid } from "../../shared/uuid";

import {
  type CreateItemError,
  discardStoredMaster,
  prepareStoredMaster,
} from "./create";

/**
 * Several photographs per piece (FR-2.6), which is the same capture path as
 * the first one plus an explicit choice of which photograph represents the
 * piece.
 *
 * Two rules in here are load-bearing beyond this file:
 *
 * - **A piece always has at least one photograph** (FR-2.1). The photograph
 *   is the only required input in the whole app, so `deletePhoto` refuses the
 *   last one rather than leaving a piece that cannot be looked at. Deleting
 *   the piece is a different operation (plan 2 Task 9).
 * - **`primary_photo_id` is written from user input here, and the database
 *   does not constrain it.** `update items set primary_photo_id = <any
 *   photo>` is accepted by the schema — measured against a fresh migrated
 *   database, including a photo owned by a different account and belonging to
 *   a different piece. `setPrimaryPhoto` is the only thing standing between
 *   that column and a request body, so its `where` clause is the constraint.
 */

/** A photograph's rendering state, as the strip and the grid read it. */
export type PhotoStatus = "pending" | "ready" | "failed";

/** One photograph of a piece (FR-2.6's photographs screen). */
export type ItemPhoto = {
  id: string;
  isPrimary: boolean;
  status: PhotoStatus;
};

/**
 * `addPhotoToItem`'s failures: everything that can refuse a capture, plus the
 * piece not being there.
 *
 * `item_not_found` is an addition to the plan's signature, which named
 * `CreateItemError` alone — that union has no member for "no such piece",
 * and the alternative to adding one is answering an unknown piece with a
 * refusal that means something else. It is spelled the same as `listPhotos`'
 * error so a route can map one name to one status.
 */
export type AddPhotoError = CreateItemError | "item_not_found";

export type AddPhotoInput = {
  userId: string;
  itemId: string;
  bytes: Buffer;
};

/**
 * Adds another photograph to a piece the user owns (FR-2.6).
 *
 * The ordering is `createItemFromPhoto`'s, and deliberately shares its
 * implementation rather than copying it: `prepareStoredMaster` is the
 * verification check, the size ceiling, the decode, the master render, Task
 * 13's cap seam and the `put`, in that order and for the reasons documented
 * there. What is different is only the two ends —
 *
 * - **the piece is checked first**, before anything expensive. A photograph
 *   added to a piece that is not the caller's is refused for one indexed
 *   lookup rather than for a decode and a stored object;
 * - **one row, not three.** There is no item to insert and no primary photo
 *   to point at, so the write is a single `insert`, which is atomic on its
 *   own and needs no transaction.
 *
 * The primary photograph does **not** change. A piece's cover is the one the
 * user chose (or the first one, by default), and silently re-pointing it at
 * whatever was added last is the kind of surprise FR-6.6's "never silently
 * overwrite" exists to rule out. `setPrimaryPhoto` is how it changes.
 *
 * The window between the ownership check and the insert is real and closed by
 * the database rather than by the check: if the piece is deleted in between,
 * the insert violates `photos_item_id_items_id_fk` (SQLSTATE 23503), which is
 * positive evidence of rollback, so `discardStoredMaster` removes the object
 * it had already stored.
 */
export async function addPhotoToItem(
  input: AddPhotoInput,
): Promise<Result<{ photoId: string }, AddPhotoError>> {
  if (!isUuid(input.itemId)) {
    return err("item_not_found");
  }

  // One query filtered by both id and owner, so a piece belonging to someone
  // else and a piece that never existed are the same code path (NFR-4.3).
  const [item] = await db
    .select({ id: items.id })
    .from(items)
    .where(and(eq(items.id, input.itemId), eq(items.userId, input.userId)))
    .limit(1);
  if (!item) {
    return err("item_not_found");
  }

  const prepared = await prepareStoredMaster({
    userId: input.userId,
    bytes: input.bytes,
  });
  if (!prepared.ok) {
    return err(prepared.error);
  }
  const { photoId, key, bytes } = prepared.value;

  try {
    await db.insert(photos).values({
      id: photoId,
      userId: input.userId,
      itemId: item.id,
      originalBytes: bytes,
      status: "pending",
      // `width`/`height` stay null: the worker has the post-rotation ones.
      // See `photos` in the schema for why they describe the master.
    });
  } catch (error) {
    await discardStoredMaster({ error, userId: input.userId, photoId, key });
    throw error;
  }

  // Last and non-fatal, exactly as in `createItemFromPhoto`: the row is
  // committed and the original is stored, so failing the call here would tell
  // the user their photograph did not arrive when it did. A photograph left
  // `pending` is re-enqueued by `requeueStrandedPhotos`.
  await enqueueProcessPhoto(photoId).catch(() => {});

  return ok({ photoId });
}

export type PhotoRef = {
  userId: string;
  itemId: string;
  photoId: string;
};

/**
 * Makes one of a piece's photographs the one that represents it (FR-2.6).
 *
 * **This is the whole of the guard on `items.primary_photo_id`.** The column
 * has a plain foreign key to `photos.id` and nothing more: no constraint ties
 * the photograph it names to the piece that names it, or to the piece's
 * owner. Verified by writing it directly — a photo row owned by a different
 * account, belonging to a different piece, is accepted by the database. Until
 * this function existed nothing wrote the column from input, so the state was
 * unreachable; this is where it becomes reachable, and the `where` below is
 * the only thing that keeps it unreachable.
 *
 * So the update is scoped by all three facts at once, in one statement:
 *
 * - the piece is `itemId` **and** belongs to `userId`;
 * - a photograph exists with `photoId`, whose `item_id` is that same piece
 *   **and** whose `user_id` is that same user.
 *
 * One statement rather than a read followed by a write, for the usual reason
 * — two statements that agree can be "simplified" into two statements that
 * do not, and in between them the photograph can be deleted. `returning`
 * reports whether the row actually matched, so every refusal is `not_found`:
 * a piece that is not yours, a photograph that is not yours, a photograph of
 * a different piece and ids that were never issued are indistinguishable to
 * the caller.
 *
 * What a wrong value would have cost, for the record: not disclosure — the
 * photo route (`/api/photos/[photoId]/[version]`) authorises on
 * `photos.user_id` and would answer 404 rather than serve someone else's
 * photograph — but the grid would draw a blank where that piece's cover
 * should be, and `listItems`' `thumbnailUrl` would point at a photograph the
 * owner cannot fetch.
 */
export async function setPrimaryPhoto(
  input: PhotoRef,
): Promise<Result<void, "not_found">> {
  if (!isUuid(input.itemId) || !isUuid(input.photoId)) {
    return err("not_found");
  }

  const updated = await db
    .update(items)
    .set({ primaryPhotoId: input.photoId })
    .where(
      and(
        eq(items.id, input.itemId),
        eq(items.userId, input.userId),
        exists(
          db
            .select({ one: sql`1` })
            .from(photos)
            .where(
              and(
                eq(photos.id, input.photoId),
                eq(photos.itemId, input.itemId),
                eq(photos.userId, input.userId),
              ),
            ),
        ),
      ),
    )
    .returning({ id: items.id });

  return updated.length === 0 ? err("not_found") : ok(undefined);
}

/**
 * Deletes one photograph of a piece, and its stored objects (FR-2.6).
 *
 * **It refuses the last one** (`last_photo`). A piece with no photograph is
 * not a piece: the photograph is the only required input in this whole app
 * (FR-2.1), and a piece with none would render as a permanent placeholder
 * that no screen offers a way to fix. Deleting the piece itself is plan 2
 * Task 9's operation, and the refusal's job is to make a caller choose
 * between the two deliberately.
 *
 * The order is rows first, objects second, and that is the NFR-5.2 direction
 * rather than a preference: a failed object delete after a committed row
 * delete leaves objects nothing references — orphans, on the operator's bill
 * until the Task 11 sweep reclaims them — whereas deleting the objects first
 * and then failing to delete the row leaves the user looking at a photograph
 * whose bytes are gone, with no way to clear it. `store.delete` tolerates
 * keys that are not there, which is what makes it safe to ask for all three
 * renditions of a photograph the worker never finished.
 *
 * Two races, both deliberate:
 *
 * - **Two concurrent deletes on a two-photograph piece.** Under
 *   `read committed` each would see the other's photograph and both would be
 *   allowed, leaving the piece with none — a write skew the `last_photo`
 *   count cannot see on its own. The piece's row is therefore locked `for
 *   update` first, which serialises every delete (and, through the foreign
 *   key, every concurrent add) on one piece.
 * - **`processPhoto` writing renditions underneath the delete.** The handler
 *   reads its row once and then renders; a photograph deleted mid-flight gets
 *   its `display` and `thumb` written *after* the objects here were removed,
 *   and its final row update matches nothing (measured: an update with no
 *   matching row is not an error). So a delete racing a render can leave up
 *   to two objects behind. Those are orphans in exactly the sense Task 11's
 *   sweep is built for, this is the same shape as HARDENING H12 for item
 *   deletion, and the alternative — cancelling in-flight work — is a
 *   re-architecture this task has no business doing.
 */
export async function deletePhoto(
  input: PhotoRef,
): Promise<Result<void, "not_found" | "last_photo">> {
  if (!isUuid(input.itemId) || !isUuid(input.photoId)) {
    return err("not_found");
  }

  const outcome = await db.transaction(
    async (tx): Promise<"deleted" | "not_found" | "last_photo"> => {
      // `for update` on the piece, before anything is counted. This is what
      // makes the `last_photo` refusal true rather than approximately true:
      // the count below and the delete that follows it are only one decision
      // if nothing else can delete a sibling in between.
      const [item] = await tx
        .select({ id: items.id })
        .from(items)
        .where(and(eq(items.id, input.itemId), eq(items.userId, input.userId)))
        .limit(1)
        .for("update");
      if (!item) {
        return "not_found";
      }

      // Scoped by the piece *and* the owner, so a photograph row that
      // somehow carried another user's id could not be deleted through
      // someone else's piece. Ordered oldest first, which is both the strip's
      // order and the promotion order below.
      const siblings = await tx
        .select({ id: photos.id })
        .from(photos)
        .where(
          and(eq(photos.itemId, input.itemId), eq(photos.userId, input.userId)),
        )
        .orderBy(asc(photos.createdAt), asc(photos.id));

      if (!siblings.some((photo) => photo.id === input.photoId)) {
        return "not_found";
      }
      if (siblings.length === 1) {
        return "last_photo";
      }

      await tx
        .delete(photos)
        .where(
          and(eq(photos.id, input.photoId), eq(photos.userId, input.userId)),
        );

      // `items.primary_photo_id` is `on delete set null`, so deleting the
      // primary photograph has just left this piece pointing at nothing and
      // the grid would draw a placeholder for a piece that has photographs.
      // Promote the oldest survivor.
      //
      // Guarded by `is null` rather than by comparing ids: that is the same
      // condition, read from the state the delete actually produced, so
      // deleting a non-primary photograph updates nothing at all.
      const next = siblings.find((photo) => photo.id !== input.photoId);
      if (next) {
        await tx
          .update(items)
          .set({ primaryPhotoId: next.id })
          .where(
            and(
              eq(items.id, input.itemId),
              eq(items.userId, input.userId),
              isNull(items.primaryPhotoId),
            ),
          );
      }

      return "deleted";
    },
  );

  if (outcome !== "deleted") {
    return err(outcome);
  }

  // Best effort, and `ok` either way. The row is already gone, which is the
  // state the user asked for and the only state any screen reads; a rejection
  // here would report a failure for an operation that succeeded, and a retry
  // would then answer `not_found` — so the user could never clear it. What a
  // failure costs instead is up to three objects nothing references, which is
  // what Task 11's orphan sweep reclaims. (The same reasoning does not carry
  // to deleting a piece or an account, where the objects are the point and
  // HARDENING H16 applies.)
  await getObjectStore()
    .delete(
      PHOTO_VERSIONS.map((version) =>
        photoKey(input.userId, input.photoId, version),
      ),
    )
    .catch(() => {});

  return ok(undefined);
}

/**
 * Every photograph of one piece, oldest first, with the primary flagged
 * (FR-2.6) — what the photographs strip in plan 2 Task 12 draws.
 *
 * Two statements rather than a join, because the two answers are different:
 * a piece that is not the caller's (or does not exist) is `item_not_found`,
 * while a piece whose photographs are all gone would be an empty list. The
 * second state should be unreachable — `deletePhoto` refuses the last
 * photograph — and the shape here does not quietly turn it into the first if
 * it ever happens.
 *
 * `isPrimary` is read from `items.primary_photo_id`, never inferred from the
 * order. The first photograph is primary by default, which makes "the oldest
 * is the primary" look true until someone promotes another one.
 */
export async function listPhotos(input: {
  userId: string;
  itemId: string;
}): Promise<Result<ItemPhoto[], "item_not_found">> {
  if (!isUuid(input.itemId)) {
    return err("item_not_found");
  }

  const [item] = await db
    .select({ primaryPhotoId: items.primaryPhotoId })
    .from(items)
    .where(and(eq(items.id, input.itemId), eq(items.userId, input.userId)))
    .limit(1);
  if (!item) {
    return err("item_not_found");
  }

  const rows = await db
    .select({ id: photos.id, status: photos.status })
    .from(photos)
    .where(and(eq(photos.itemId, input.itemId), eq(photos.userId, input.userId)))
    .orderBy(asc(photos.createdAt), asc(photos.id));

  return ok(
    rows.map((row) => ({
      id: row.id,
      isPrimary: row.id === item.primaryPhotoId,
      status: row.status,
    })),
  );
}
