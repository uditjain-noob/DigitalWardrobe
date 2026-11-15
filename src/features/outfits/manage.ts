import { and, asc, eq, inArray, sql } from "drizzle-orm";

import { db } from "../../db";
import {
  items,
  outfitItems,
  outfitTags,
  outfits,
  photos,
  tagTypes,
  tags,
} from "../../db/schema";
import { checkOutfitCap } from "../../lib/limits/outfit-caps";
import { deleteOutfitObjects } from "../../lib/storage";
import { err, ok, type Result } from "../../shared/result";
import { isUuid } from "../../shared/uuid";
import {
  itemSummaryColumns,
  type ItemSummary,
  toItemSummary,
} from "../items/list";
import type { TagOnItem } from "../items/tagging";

import { outfitDisplayName } from "./name";

/**
 * **An outfit's life: created, named, read, deleted** (FR-9.1, FR-9.3,
 * FR-9.4, FR-9.8).
 *
 * The rules that shape this file, each of them a requirement rather than a
 * preference:
 *
 * - **Two or more pieces** (FR-9.3), enforced here on creation and in Task
 *   2's `removePieces` on removal. Those are the only two places a user can
 *   violate it, and it is deliberately *not* a database constraint: deleting
 *   a garment permanently reduces every outfit it was in (Review Focus 2),
 *   and a CHECK would make that legitimate intermediate state unwritable —
 *   deleting a piece would fail on a table the user was not thinking about.
 *   `MIN_PIECES_PER_OUTFIT` is exported so the two places share one number.
 * - **A set, not a template** (FR-9.1). `position` orders the pieces for the
 *   moodboard; it does not reserve a slot for a kind of garment, and nothing
 *   here requires one top and one bottom.
 * - **Deleting an outfit deletes no clothes** (FR-9.8). The cascade is from
 *   `outfits` down, never up.
 * - **Every statement is scoped by `userId`**, so a stranger's outfit and an
 *   outfit that never existed take the same path and give the same
 *   `'not_found'` (NFR-4.3) — in the same shape, so nothing distinguishes
 *   them. A malformed id is checked before any statement reaches a `uuid`
 *   column, which would otherwise raise SQLSTATE 22P02 and escape a route as
 *   a 500 (see `src/shared/uuid.ts`).
 * - **An archived piece stays in its outfits** (FR-8.2). There is no
 *   `NOT_ARCHIVED` anywhere in this file, and that absence is the
 *   requirement: an outfit is a record of something that happened, and a
 *   piece leaving the wardrobe must not silently empty it (Review Focus 1).
 */

/** FR-9.3's floor, shared with Task 2's removal path. */
export const MIN_PIECES_PER_OUTFIT = 2;

/**
 * An outfit as every screen reads it.
 *
 * `displayName` is derived on the way out rather than stored — see
 * `./name.ts`. `createdAt` is an ISO-8601 string, matching `ItemSummary`.
 */
export type Outfit = {
  id: string;
  userId: string;
  name: string | null;
  displayName: string;
  coverPhotoId: string | null;
  createdAt: string;
};

/** The columns an `Outfit` is built from, named once. */
const OUTFIT_COLUMNS = {
  id: outfits.id,
  userId: outfits.userId,
  name: outfits.name,
  coverPhotoId: outfits.coverPhotoId,
  createdAt: outfits.createdAt,
};

type OutfitRow = {
  id: string;
  userId: string;
  name: string | null;
  coverPhotoId: string | null;
  createdAt: Date;
};

function toOutfit(row: OutfitRow): Outfit {
  return {
    id: row.id,
    userId: row.userId,
    name: row.name,
    displayName: outfitDisplayName({ name: row.name, createdAt: row.createdAt }),
    coverPhotoId: row.coverPhotoId,
    createdAt: row.createdAt.toISOString(),
  };
}

/**
 * **The one definition of "this account's outfit"**, used by every function
 * here. One predicate, so a preview, a read and a delete can never disagree
 * about which rows they are talking about — the same move `ownedItem` and
 * `ownedTag` make, for the reason plan 2 recorded: two spellings of a scope
 * is how a confirmation consents to one set and the write touches another.
 *
 * **Exported for the rest of plan 4**, and that is the whole point of it:
 * membership (Task 2), outfit tags (Task 3) and covers (Task 4) all have to
 * ask the same question, and three private copies of it is the drift this
 * comment was written to prevent. Import it; do not re-spell it.
 *
 * **Callers must reject a malformed `outfitId` first** — every function in
 * this file opens with `isUuid`. A non-uuid compared against a `uuid` column
 * raises SQLSTATE 22P02, which would escape as a 500 from an id a URL can
 * carry; `parseFilters` guards its ids for exactly this reason.
 */
export function ownedOutfit(userId: string, outfitId: string) {
  return and(eq(outfits.id, outfitId), eq(outfits.userId, userId));
}

/** Surrounding whitespace off, `null` for a name with no characters left. */
function normaliseName(name: string | null | undefined): string | null {
  if (typeof name !== "string") {
    return null;
  }
  const trimmed = name.trim();
  return trimmed.length === 0 ? null : trimmed;
}

export type CreateOutfitInput = {
  userId: string;
  name?: string;
  itemIds: string[];
};

export type CreateOutfitError =
  | "too_few_items"
  | "item_not_found"
  | "outfit_cap_reached";

/**
 * A new outfit from a set of pieces (FR-9.1, FR-9.3).
 *
 * **The same piece named twice is one piece.** The ids are deduplicated
 * first, so `[a, a]` is `'too_few_items'` rather than a primary-key violation
 * escaping as a 500 — and so a builder that sends a piece twice cannot create
 * a one-piece outfit that satisfies the arity check on a technicality.
 *
 * **The order of the refusals is deliberate.** Arity and id shape are decided
 * from the input alone, so answering them first reveals nothing about what
 * exists (`mergeTags`' `'same_tag'` makes the same choice). The cap comes
 * next, like `createTag`'s: it is a fact about the account rather than about
 * the input, and refusing early means a doomed request never takes a lock.
 * Ownership is last and is checked **inside the transaction, under a share
 * lock**, which is what closes the race `createTag` has to catch off a driver
 * error code instead: `select … for share` conflicts with the row lock a
 * `delete from items` needs, so a piece cannot be deleted between being
 * verified and being referenced. It is a *share* lock rather than an
 * exclusive one so that two outfits built from the same piece at the same
 * time do not serialise on each other.
 *
 * **One transaction**, because an outfit row without its memberships is a
 * zero-piece outfit — a state FR-9.3 forbids and every screen would render as
 * empty.
 *
 * **Archived pieces are allowed in.** The builder lists the wardrobe, so this
 * is not the normal path, but FR-8.2 makes an archived piece a piece the user
 * still owns, and refusing it here would make "restore it, add it, archive it
 * again" the way to record what somebody actually wore.
 */
export async function createOutfit(
  input: CreateOutfitInput,
): Promise<Result<{ outfitId: string }, CreateOutfitError>> {
  // Order-preserving dedupe: `position` follows the caller's order, and the
  // first mention is the one that counts.
  const itemIds = [...new Set(input.itemIds)];

  if (itemIds.length < MIN_PIECES_PER_OUTFIT) {
    return err("too_few_items");
  }
  // A malformed id is the same answer as a piece that is not there, decided
  // before any statement so no `uuid` cast can raise 22P02.
  if (!itemIds.every(isUuid)) {
    return err("item_not_found");
  }

  const cap = await checkOutfitCap(input.userId);
  if (!cap.ok) {
    return err(cap.error);
  }

  const name = normaliseName(input.name);

  return db.transaction(async (tx) => {
    const owned = await tx
      .select({ id: items.id })
      .from(items)
      .where(and(eq(items.userId, input.userId), inArray(items.id, itemIds)))
      .for("share");

    // One answer for every way a piece can be unusable — not there, somebody
    // else's, already deleted — and it never says which id was the problem.
    if (owned.length !== itemIds.length) {
      return err("item_not_found");
    }

    const [outfit] = await tx
      .insert(outfits)
      .values({ userId: input.userId, name })
      .returning({ id: outfits.id });

    await tx.insert(outfitItems).values(
      itemIds.map((itemId, position) => ({
        outfitId: outfit.id,
        itemId,
        position,
      })),
    );

    return ok({ outfitId: outfit.id });
  });
}

/**
 * Names an outfit, or takes the name away again (FR-9.4).
 *
 * `null` — and a name of nothing but whitespace, which is the same thing —
 * restores the date placeholder, because the placeholder is derived on read
 * rather than stored. That is what makes "clear the box" a working undo
 * instead of a way to end up with an outfit labelled with a space.
 *
 * One statement, and it returns the whole outfit rather than nothing: the
 * screen that renamed it needs the name it ended up with, which for a cleared
 * name is a string the server derived.
 */
export async function renameOutfit(input: {
  userId: string;
  outfitId: string;
  name: string | null;
}): Promise<Result<Outfit, "not_found">> {
  if (!isUuid(input.outfitId)) {
    return err("not_found");
  }

  const [row] = await db
    .update(outfits)
    .set({ name: normaliseName(input.name) })
    .where(ownedOutfit(input.userId, input.outfitId))
    .returning(OUTFIT_COLUMNS);

  return row === undefined ? err("not_found") : ok(toOutfit(row));
}

/**
 * Deletes an outfit, and **no clothes** (FR-9.8).
 *
 * One statement. `outfit_items.outfit_id` and `outfit_tags.outfit_id` both
 * cascade, so the memberships and the tag links go with the row, while
 * `items` and `tags` — the pieces and the vocabulary — are untouched, because
 * nothing in either references an outfit. An explicit
 * `delete from outfit_items` first would be indistinguishable from this by
 * any test, which is the gap plan 2's `deleteTag` recorded about the same
 * shape: what the suite asserts is the outcome.
 *
 * **Task 4 extended this**, as that step said it would: a cover
 * photograph's stored objects are not rows and cannot cascade, so they are
 * removed here, after the row is gone. Three things about that delete:
 *
 * - **It is the only thing that ever removes them.** Nothing sweeps the
 *   outfit prefix — `reclaimOrphanedPhotoObjects` is scoped to photo keys by
 *   shape, which is the structural half of NFR-4.5 (see `coverPrefix`) — so
 *   without this a photograph of a person outlives the outfit the user
 *   deleted, indefinitely.
 * - **It lists the prefix rather than naming the two keys it expects**,
 *   because `removeCoverPhoto`'s own object delete is best-effort and can
 *   leave objects behind with the pointer already null.
 * - **It is best-effort, and the row is deleted first** —
 *   `deletePhoto`'s direction and its reason: the row is the state every
 *   screen reads, and a rejection from storage would report failure for a
 *   deletion that happened. A failing delete here leaves objects nothing
 *   references and nothing serves (HARDENING; same shape as H27).
 */
export async function deleteOutfit(input: {
  userId: string;
  outfitId: string;
}): Promise<Result<void, "not_found">> {
  if (!isUuid(input.outfitId)) {
    return err("not_found");
  }

  const [row] = await db
    .delete(outfits)
    .where(ownedOutfit(input.userId, input.outfitId))
    .returning({ id: outfits.id });

  if (row === undefined) {
    return err("not_found");
  }

  await deleteOutfitObjects(input.userId, input.outfitId).catch(() => {});
  return ok(undefined);
}

/** One outfit with everything its own screen draws (FR-11.1). */
export type OutfitDetail = Outfit & {
  items: ItemSummary[];
  tags: TagOnItem[];
};

/**
 * One outfit: the row, its pieces in stored order, and its tags.
 *
 * **Three statements, and the first one is why.** The outfit is read on its
 * own, so an outfit with no pieces left still comes back — Review Focus 1's
 * requirement that an outfit whose every piece was archived (or, after Task
 * 6, deleted) stays in the library and renders, rather than disappearing
 * because a join found nothing to hang it on. Folding the pieces and the tags
 * into one statement would also multiply one by the other, leaving the
 * de-duplication to application code.
 *
 * The pieces are `ItemSummary`, built by `toItemSummary` from
 * `itemSummaryColumns` — the same projection the wardrobe grid and the
 * archive screen draw, so a piece cannot be called one thing in the wardrobe
 * and another inside an outfit. Both joins are scoped by `userId` as well as
 * by their key, per CLAUDE.md's one-boundary rule.
 *
 * **Order.** Pieces by stored `position`, then `id` — the moodboard reads
 * position directly, so this is the order that makes an outfit look the same
 * everywhere it appears, and the `id` behind it keeps the order total if two
 * rows ever share a position. Tags in `listItemTags`' order (type
 * `position`, type `id`, tag `position`, `lower(name)`, tag `id`): every
 * user-created tag takes the same default `position` and every seeded type is
 * written in one transaction, so ties are the normal case rather than an
 * edge, and behind a tie there is only a random uuid.
 *
 * **The flat tag list is this function's, the grouped one is Task 3's.**
 * `listOutfitTags` returns tags keyed by type and applies the per-type
 * declarations (FR-5.4's `hidden`, FR-5.8's `applies_to_outfits`) for the
 * tagging sheet, which needs the empty groups too. What the hero needs is the
 * chips the outfit actually carries, in one row; it is the same relationship
 * `ItemSummary`'s two tag columns have to `listItemTags`.
 */
export async function getOutfit(input: {
  userId: string;
  outfitId: string;
}): Promise<Result<OutfitDetail, "not_found">> {
  if (!isUuid(input.outfitId)) {
    return err("not_found");
  }

  const [row] = await db
    .select(OUTFIT_COLUMNS)
    .from(outfits)
    .where(ownedOutfit(input.userId, input.outfitId));
  if (row === undefined) {
    return err("not_found");
  }

  const pieces = await db
    .select(itemSummaryColumns(input.userId))
    .from(outfitItems)
    .innerJoin(
      items,
      and(
        eq(items.id, outfitItems.itemId),
        eq(items.userId, input.userId),
      ),
    )
    .leftJoin(
      photos,
      and(
        eq(photos.id, items.primaryPhotoId),
        eq(photos.userId, input.userId),
      ),
    )
    .where(eq(outfitItems.outfitId, input.outfitId))
    .orderBy(asc(outfitItems.position), asc(items.id));

  const tagRows = await db
    .select({
      id: tags.id,
      userId: tags.userId,
      tagTypeId: tags.tagTypeId,
      name: tags.name,
      description: tags.description,
      typeName: tagTypes.name,
      source: outfitTags.source,
    })
    .from(outfitTags)
    .innerJoin(
      tags,
      and(eq(tags.id, outfitTags.tagId), eq(tags.userId, input.userId)),
    )
    .innerJoin(
      tagTypes,
      and(
        eq(tagTypes.id, tags.tagTypeId),
        eq(tagTypes.userId, input.userId),
        // **The same two rules `listOutfitTags` applies**, and they belong
        // here for the reason two spellings of a scope always do: this read
        // draws the outfit's chips and that one draws the sheet that edits
        // them, so without these the hero could show a chip from a dimension
        // the user has hidden, beside a sheet that correctly refuses to.
        //
        // Not a theoretical state. Plan 2 Task 2 deliberately does *not* cull
        // existing pairs when a type is hidden or flipped to items-only, so
        // every outfit tagged before such a change keeps the row — the row is
        // real, and FR-5.4 is about which surfaces show it. Found at plan 4
        // Task 3 (H52), which could not fix it from where it was standing.
        eq(tagTypes.hidden, false),
        eq(tagTypes.appliesToOutfits, true),
      ),
    )
    .where(eq(outfitTags.outfitId, input.outfitId))
    .orderBy(
      asc(tagTypes.position),
      asc(tagTypes.id),
      asc(tags.position),
      asc(sql`lower(${tags.name})`),
      asc(tags.id),
    );

  return ok({
    ...toOutfit(row),
    items: pieces.map(toItemSummary),
    tags: tagRows,
  });
}
