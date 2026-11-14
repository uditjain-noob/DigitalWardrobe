import { and, asc, desc, eq, sql, type SQL } from "drizzle-orm";

import { db } from "../../db";
import { items, photos } from "../../db/schema";
import { getObjectStore, PHOTO_VERSIONS, photoKey } from "../../lib/storage";
import { err, ok, type Result } from "../../shared/result";
import { isUuid } from "../../shared/uuid";

import {
  ARCHIVED,
  itemSummaryColumns,
  type ItemSummary,
  toItemSummary,
} from "./list";

/**
 * The end of a piece's life in the wardrobe: archive it, restore it, or
 * delete it for good (FR-8.2, FR-8.3, FR-8.4).
 *
 * Two of these are reversible and one is not, and that is the whole shape of
 * this file:
 *
 * - **Archiving is a flag.** Nothing is deleted or degraded (NFR-7.3): the
 *   row, its photographs, its tags and its stored objects all stay exactly
 *   as they were, and the piece stops being part of the wardrobe —
 *   `NOT_ARCHIVED` in `./list.ts` is the one expression that decides what
 *   that means. Archiving is therefore the honest answer to a full wardrobe,
 *   which is why the item cap counts unarchived pieces only.
 * - **Deleting is final**, so FR-8.4 requires a confirmation that says what
 *   will go. `previewDeleteItem` produces that sentence's numbers, and it
 *   reads *the same scoped expression* the delete removes — a preview that
 *   can undercount is worse than no preview, because the user agreed to a
 *   smaller loss than the one that happened.
 */

export type ItemRef = {
  userId: string;
  itemId: string;
};

/** An archived piece as the archive screen draws it (FR-8.3). */
export type ArchivedItem = ItemSummary & {
  archivedAt: string;
  /** Plan 4's number. Always 0 here: there are no outfits yet. */
  outfitCount: number;
};

/** One outfit a deletion would change (FR-8.4). Plan 4 produces these. */
export type AffectedOutfit = {
  id: string;
  name: string;
  /** How many pieces that outfit would have left. */
  remaining: number;
};

export type DeletePreview = {
  photoCount: number;
  affectedOutfits: AffectedOutfit[];
};

/**
 * The piece, by id and owner. One expression, used by every function here:
 * a piece belonging to someone else and a piece that never existed take the
 * same path and get the same answer, so "not found" never confirms that a
 * piece exists (NFR-4.3).
 */
function ownedItem(input: ItemRef): SQL | undefined {
  return and(eq(items.id, input.itemId), eq(items.userId, input.userId));
}

/**
 * **The one expression for "this piece's photographs"**, shared by
 * `previewDeleteItem` (which counts them) and `deleteItem` (which removes
 * them and their objects).
 *
 * Shared deliberately rather than written twice: the preview is a promise
 * about what the delete will do, and two spellings of the same scope is how
 * a confirmation saying "2 photographs" deletes three. Plan 2 Tasks 2 and 8
 * made the same move for the same reason.
 *
 * Scoped by the owner as well as the piece, so a photograph row that somehow
 * carried another account's id could not be counted — or deleted — through
 * this piece.
 */
function itemPhotos(input: ItemRef): SQL | undefined {
  return and(eq(photos.itemId, input.itemId), eq(photos.userId, input.userId));
}

/**
 * Archives a piece (FR-8.2): it leaves the wardrobe, its filter results and
 * the count beside them, and nothing of it is deleted.
 *
 * One statement, and **idempotent about the date**:
 * `archived_at = coalesce(archived_at, now())` leaves an already-archived
 * piece's timestamp where it was, because the archive screen shows that date
 * and re-archiving must not quietly re-stamp it. A plain `now()` would also
 * have passed "archiving is idempotent" while changing the one thing the
 * screen displays.
 *
 * No lock, unlike `deletePhoto`'s `last_photo` refusal: there is no
 * cross-row invariant here to lose. The decision is about a single row, which
 * Postgres serialises on that row, and two concurrent archives of one piece
 * leave it archived with the earlier of the two timestamps either way.
 */
export async function archiveItem(
  input: ItemRef,
): Promise<Result<void, "not_found">> {
  if (!isUuid(input.itemId)) {
    return err("not_found");
  }

  const updated = await db
    .update(items)
    .set({ archivedAt: sql`coalesce(${items.archivedAt}, now())` })
    .where(ownedItem(input))
    .returning({ id: items.id });

  return updated.length === 0 ? err("not_found") : ok(undefined);
}

/**
 * Puts an archived piece back into the wardrobe (FR-8.3).
 *
 * Idempotent in the same way as archiving: restoring a piece that is already
 * in the wardrobe clears a column that is already null and reports `ok`. The
 * caller asked for a state, and it is the state.
 *
 * **`item_cap_reached` is in the signature and the check is a seam** — see
 * below.
 */
export async function restoreItem(
  input: ItemRef,
): Promise<Result<void, "not_found" | "item_cap_reached">> {
  if (!isUuid(input.itemId)) {
    return err("not_found");
  }

  // ---------------------------------------------------------------------
  // The item cap's second seam, and the only one on this path.
  //
  // Restoring is the one operation that puts a piece *back* into the count
  // the cap reads — the account can be at its limit because it archived its
  // way under it, and a restore that ignored the cap is a way past it
  // (NFR-7.3). `checkCaps` does not exist yet: it is parked as HARDENING H1
  // with the other seam in `prepareStoredMaster` (`./create.ts`), which is
  // the capture path's. Filling it here is two lines and no signature
  // change, because `item_cap_reached` is already the error above:
  //
  //   const caps = await checkCaps({ userId: input.userId, addingItems: 1 });
  //   if (!caps.ok) return err(caps.error);
  //
  // What filling it needs, beyond the function:
  //
  // 1. **The count it reads must be `NOT_ARCHIVED`** — `listItems`' own
  //    `owned` expression (`./list.ts`), not `count(*)` over `items`.
  //    Counting archived pieces would make archiving useless for the one
  //    thing the plan says it is for: being the real answer to a full
  //    wardrobe.
  // 2. **It is count-then-write**, so two concurrent restores can both see
  //    the last free slot — HARDENING H25's shape, bounded by in-flight
  //    requests and costing a row rather than a stored byte, since a restore
  //    stores nothing. If that is not acceptable, the lock is
  //    `select … from items where user_id = … for update` on the row being
  //    restored plus a counted re-check inside the transaction.
  // 3. The storage half of the cap must *not* be checked here. A restore
  //    adds no bytes; the objects have been on the operator's bill all along.
  // ---------------------------------------------------------------------

  const updated = await db
    .update(items)
    .set({ archivedAt: null })
    .where(ownedItem(input))
    .returning({ id: items.id });

  return updated.length === 0 ? err("not_found") : ok(undefined);
}

/**
 * Every archived piece of one account, most recently archived first (FR-8.3)
 * — the complement of `listItems`, drawn as the same tile.
 *
 * The summary comes from `toItemSummary`, shared with the grid, so the two
 * screens cannot disagree about a piece's name, thumbnail or processing
 * state. The ordering tiebreak is `id`, because `archived_at` is written by
 * `now()` — the transaction timestamp — and a bulk archive would tie every
 * row in it to the microsecond.
 *
 * Unpaginated, as the signature says: there is no cursor, so an account with
 * thousands of archived pieces renders all of them. Recorded in HARDENING
 * rather than solved here, because the fix is `listItems`' cursor applied to
 * a second column and that is a shape plan 2 Task 13's screen should choose.
 */
export async function listArchived(input: {
  userId: string;
}): Promise<ArchivedItem[]> {
  const rows = await db
    .select({ ...itemSummaryColumns(input.userId), archivedAt: items.archivedAt })
    .from(items)
    .leftJoin(
      photos,
      // Scoped by `userId` here too, per CLAUDE.md's one-boundary rule, and
      // for the reason `listItems` gives: `primary_photo_id` is a plain FK
      // and is written from user input.
      and(eq(photos.id, items.primaryPhotoId), eq(photos.userId, input.userId)),
    )
    .where(and(eq(items.userId, input.userId), ARCHIVED))
    .orderBy(desc(items.archivedAt), desc(items.id));

  // `archivedAt` is non-null for every row the `where` admits; the `flatMap`
  // states that rather than asserting it, so a later change to the predicate
  // cannot turn a null into the string "null" on screen.
  return rows.flatMap((row) =>
    row.archivedAt === null
      ? []
      : [
          {
            ...toItemSummary(row),
            archivedAt: row.archivedAt.toISOString(),
            // Plan 4's number. The field is here now because the archive
            // screen reads it either way, so plan 4 adds data, not a
            // component.
            outfitCount: 0,
          },
        ],
  );
}

/**
 * What permanent deletion would cost, for FR-8.4's confirmation: how many
 * photographs go, and which outfits change.
 *
 * `affectedOutfits` is `[]` here and will stay the right shape when plan 4
 * fills it — outfits do not exist yet, and inventing a number for them would
 * put a sentence on the confirmation screen that is not true.
 *
 * The photograph count reads `itemPhotos`, the expression `deleteItem`
 * deletes by. The rows are read rather than counted because the count and the
 * delete must be the same set, and a piece has a handful of photographs.
 */
export async function previewDeleteItem(
  input: ItemRef,
): Promise<Result<DeletePreview, "not_found">> {
  if (!isUuid(input.itemId)) {
    return err("not_found");
  }

  // The piece's own existence first, so an unknown piece is `not_found`
  // rather than a confirmation offering to delete nothing.
  const [item] = await db
    .select({ id: items.id })
    .from(items)
    .where(ownedItem(input))
    .limit(1);
  if (!item) {
    return err("not_found");
  }

  const rows = await db
    .select({ id: photos.id })
    .from(photos)
    .where(itemPhotos(input));

  return ok({ photoCount: rows.length, affectedOutfits: [] });
}

/**
 * Deletes a piece for good: the row, its photographs, its tag links, and
 * every stored object behind them (FR-8.4). Archived or not.
 *
 * **What the database does, and what this function does.** `photos.item_id`
 * and `item_tags.item_id` are both `on delete cascade`, so one
 * `delete from items` takes the photo rows and the tag links with it —
 * and the tags themselves survive, because `item_tags` is the link and
 * `tags` is the vocabulary (FR-5.12). What the database cannot do is remove
 * the objects, so this function reads the photograph ids first and deletes
 * their keys afterwards.
 *
 * **The lock is why that read is trustworthy.** `select … for update` on the
 * piece, inside the transaction, before the photographs are listed:
 * `addPhotoToItem` running concurrently inserts a photo row (taking the
 * foreign key's lock on this same parent row) and stores an object, and
 * without the lock that row can arrive *after* the list and still be
 * cascaded away by the delete — leaving an object no row references and
 * nothing to find it by. Plan 2 Task 8 took the same lock for the same
 * reason on a different invariant.
 *
 * **Rows first, objects second, best effort, `ok` either way** — NFR-5.2's
 * direction and plan 2 Task 8's argument, unchanged: the rows are already
 * gone, which is the state the user asked for and the only state any screen
 * reads, so reporting failure would describe a success as a failure and the
 * retry would answer `not_found`. What a failure costs instead is objects
 * nothing references, which Task 11's orphan sweep reclaims after 24 h
 * (HARDENING H16, H27). `store.delete` chunks at 1,000 keys internally and
 * tolerates keys that are not there, which is what makes it safe to ask for
 * renditions the worker never wrote.
 *
 * **One race survives, deliberately** (HARDENING H12/H27): `processPhoto`
 * reads its row once and keeps rendering, so a photograph being rendered
 * while its piece is deleted has its `display` and `thumb` written after
 * those keys were removed. This widens that window from one photograph to
 * every photograph of the piece. Cancelling in-flight work is a
 * re-architecture; the sweep is the remedy.
 */
export async function deleteItem(
  input: ItemRef,
): Promise<Result<void, "not_found">> {
  if (!isUuid(input.itemId)) {
    return err("not_found");
  }

  const photoIds = await db.transaction(
    async (tx): Promise<string[] | null> => {
      const [item] = await tx
        .select({ id: items.id })
        .from(items)
        .where(ownedItem(input))
        .limit(1)
        .for("update");
      if (!item) {
        return null;
      }

      const rows = await tx
        .select({ id: photos.id })
        .from(photos)
        .where(itemPhotos(input))
        .orderBy(asc(photos.createdAt), asc(photos.id));

      // The photo rows and the tag links go with it, by cascade. The piece's
      // own `primary_photo_id` points into the rows being cascaded, which
      // Postgres resolves within the one statement.
      await tx.delete(items).where(ownedItem(input));

      return rows.map((row) => row.id);
    },
  );

  if (photoIds === null) {
    return err("not_found");
  }

  // Every rendition of every photograph, in one call. The version list comes
  // from `PHOTO_VERSIONS` rather than being written out here, so a rendition
  // added later (plan 3's cutout) is deleted by this path without anyone
  // remembering to come back.
  const keys = photoIds.flatMap((photoId) =>
    PHOTO_VERSIONS.map((version) => photoKey(input.userId, photoId, version)),
  );
  if (keys.length > 0) {
    await getObjectStore()
      .delete(keys)
      .catch(() => {});
  }

  return ok(undefined);
}
