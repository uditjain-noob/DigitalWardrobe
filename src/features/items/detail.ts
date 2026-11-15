import { and, eq } from "drizzle-orm";

import { db } from "../../db";
import { items, photos } from "../../db/schema";
import { err, ok, type Result } from "../../shared/result";
import { isUuid } from "../../shared/uuid";

import {
  itemSummaryColumns,
  toItemSummary,
  type ItemSummary,
} from "./list";

/**
 * **One piece, read on its own** — what the piece screen and the editing
 * screen are drawn from (FR-7.10, FR-8.1), and renaming it (FR-2.5, FR-8.1).
 *
 * Both functions are here rather than in `list.ts` or `lifecycle.ts` because
 * neither of those is about a single piece addressed by its id: `list.ts`
 * builds pages and `lifecycle.ts` archives and deletes. What they *do* supply
 * is the projection — `itemSummaryColumns` and `toItemSummary` — and this
 * file reuses it rather than selecting its own columns, which is the only way
 * a piece can be guaranteed to be called the same thing on its own screen as
 * on the tile that opened it (FR-2.5's "one place decides what a piece is
 * called").
 *
 * Ownership is decided once per function, in the `where`, by `userId`. A
 * piece belonging to somebody else and a piece that was never created take
 * the same path and produce the same `'not_found'` (NFR-4.3), and so does an
 * id that is not a uuid at all — which would otherwise raise a cast error off
 * the driver and distinguish itself by failing differently.
 */

/** A piece as its own screen needs it. */
export type ItemDetail = ItemSummary & {
  /**
   * The name the **user** typed, or `null` if they have not named it.
   * `displayName` is what to *show*; this is what to put in the name field,
   * so an empty field means "no name of my own" rather than "the derived
   * name, now frozen as a literal".
   */
  name: string | null;
  /** FR-8.2. The screen says so, and offers restoring rather than editing. */
  archived: boolean;
};

export async function getItem(input: {
  userId: string;
  itemId: string;
}): Promise<Result<ItemDetail, "not_found">> {
  if (!isUuid(input.itemId)) {
    return err("not_found");
  }

  const [row] = await db
    .select({
      ...itemSummaryColumns(input.userId),
      archivedAt: items.archivedAt,
    })
    .from(items)
    .leftJoin(
      photos,
      // Scoped by `userId` on both sides, per CLAUDE.md's one-boundary rule
      // and for the reason `queryItems` gives: `primary_photo_id` is a plain
      // foreign key that `setPrimaryPhoto` writes from user input, so the
      // join states ownership rather than inheriting it.
      and(eq(photos.id, items.primaryPhotoId), eq(photos.userId, input.userId)),
    )
    .where(and(eq(items.id, input.itemId), eq(items.userId, input.userId)))
    .limit(1);

  if (row === undefined) {
    return err("not_found");
  }

  return ok({
    ...toItemSummary(row),
    name: row.name,
    archived: row.archivedAt !== null,
  });
}

/**
 * Gives a piece a name, or takes its name away (FR-2.5, FR-8.1).
 *
 * **An empty name is `null`, not `""`.** FR-2.5's derivation fires on a piece
 * with no name of its own, and `toItemSummary` tests
 * `name !== null && name.trim().length > 0` — so a cleared field stored as
 * `""` would read as "unnamed" there and as "named" to anything that only
 * checks for `null`. One of those two is wrong whichever way it is written,
 * so the empty string never reaches the column: clearing the field restores
 * the derived name, which is what the editing screen's placeholder has been
 * showing all along.
 *
 * Not trimmed beyond that test. The name is the user's own text (CLAUDE.md:
 * do not sanitise), and a name with a deliberate trailing space is their
 * business; what is refused is a name made only of whitespace, which is
 * indistinguishable from no name on every screen that draws it.
 */
export async function renameItem(input: {
  userId: string;
  itemId: string;
  name: string | null;
}): Promise<Result<void, "not_found">> {
  if (!isUuid(input.itemId)) {
    return err("not_found");
  }

  const name =
    input.name === null || input.name.trim().length === 0 ? null : input.name;

  const updated = await db
    .update(items)
    .set({ name })
    .where(and(eq(items.id, input.itemId), eq(items.userId, input.userId)))
    .returning({ id: items.id });

  return updated.length === 0 ? err("not_found") : ok(undefined);
}
