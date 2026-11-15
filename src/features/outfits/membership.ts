import { and, asc, desc, eq, inArray, sql } from "drizzle-orm";
import { alias } from "drizzle-orm/pg-core";

import { db } from "../../db";
import { items, outfitItems, outfits } from "../../db/schema";
import { err, ok, type Result } from "../../shared/result";
import { isUuid } from "../../shared/uuid";

import { MIN_PIECES_PER_OUTFIT, ownedOutfit } from "./manage";
import { outfitDisplayName } from "./name";

/**
 * **Which pieces are in an outfit, and in what order** (FR-9.6, FR-9.3,
 * FR-7.11, FR-8.2).
 *
 * Four operations on `outfit_items` and nothing else: the outfit row, the
 * pieces and the vocabulary are all somebody else's file. The rules that
 * shape it:
 *
 * - **`position` is dense and reassigned on every write.** The moodboard
 *   reads it directly — slot *n* is the piece at position *n* — so a gap is
 *   not a cosmetic defect: it is a composition that looks different on the
 *   library card than on the outfit's own screen. It cannot be left to
 *   the writers either, because a gap arrives without any of them being
 *   called: permanently deleting a piece cascades a membership row away and
 *   leaves `0, 2` behind (Review Focus 2). Every function here therefore
 *   rewrites the whole sequence rather than patching the rows it touched, and
 *   `setPositions` is the one statement that does it.
 * - **The two-piece floor (FR-9.3) is enforced on removal**, from
 *   `MIN_PIECES_PER_OUTFIT` — `createOutfit`'s number, imported rather than
 *   repeated, because two spellings of a floor is how one of them ends up at
 *   one. It is deliberately *not* a database constraint: deleting a garment
 *   legitimately reduces every outfit it was in, and a CHECK would make that
 *   state unwritable (see `src/db/schema.ts` on `outfits`).
 * - **Ownership is `ownedOutfit`**, imported from `./manage` for the reason
 *   its own comment gives: membership, outfit tags and covers all have to ask
 *   the same question, and three private copies of it is how a preview and a
 *   write come to disagree. A stranger's outfit, an outfit that never existed
 *   and a malformed id are one `'not_found'` in one shape (NFR-4.3), and the
 *   outfit is checked **before** the pieces, so an `'item_not_found'` can
 *   never be used to confirm that somebody else's outfit exists.
 * - **An archived piece is a piece the user owns** (FR-8.2). There is no
 *   `archived_at` predicate anywhere in this file, and that absence is the
 *   requirement: an archived piece stays in its outfits, still counts towards
 *   the floor, and can still be *added* to one — an outfit is a record of
 *   something that happened, and "restore it, add it, archive it again" must
 *   not be the way to write that record.
 *
 * **The Phase 2 seam:** `addPieces` takes an array. FR-10's outfit-from-a-
 * photograph flow proposes several pieces at once, and nothing here assumes
 * an outfit is only ever assembled one tap at a time. Phase 2 itself is not
 * built (CLAUDE.md), and this is the only concession to it.
 */

export type MembershipRef = {
  userId: string;
  outfitId: string;
};

/**
 * Takes the outfit row's write lock, and that is the point of selecting it
 * rather than trusting `ownedOutfit` in the `where` of each statement.
 *
 * Every function here reads the current membership, decides from it, and
 * writes a whole new position sequence. Two of those running at once on one
 * outfit would interleave read and write and could leave the board holding a
 * sequence neither of them computed — two concurrent adds both appending at
 * the same position, or a removal renumbering around rows another call has
 * just deleted. The outfit row is the natural thing to serialise on: it is
 * one row per outfit, contention is per outfit rather than per account, and
 * `createOutfit` is unaffected because it holds no outfit to lock yet.
 *
 * It is **not** the same lock as `createOutfit`'s `for share` on `items`:
 * that one is about a *piece* being deleted mid-flight, and `addPieces`
 * takes it too, for the same reason and in the same way.
 */
async function lockOutfit(
  tx: Pick<typeof db, "select">,
  input: MembershipRef,
): Promise<boolean> {
  const [row] = await tx
    .select({ id: outfits.id })
    .from(outfits)
    .where(ownedOutfit(input.userId, input.outfitId))
    .for("update");
  return row !== undefined;
}

/**
 * The outfit's pieces in stored order — `position`, then `item_id` so the
 * order is total even if a sequence has somehow been left with a tie.
 *
 * This is the order every write here builds its new sequence from, which is
 * why it matches `getOutfit`'s: the order a user sees is the order a reorder
 * starts from.
 */
async function currentPieces(
  tx: Pick<typeof db, "select">,
  outfitId: string,
): Promise<string[]> {
  const rows = await tx
    .select({ itemId: outfitItems.itemId })
    .from(outfitItems)
    .where(eq(outfitItems.outfitId, outfitId))
    .orderBy(asc(outfitItems.position), asc(outfitItems.itemId));
  return rows.map((row) => row.itemId);
}

/**
 * **Writes the dense sequence `0 … n-1`** over exactly the given order, in
 * one statement.
 *
 * A `values` list joined into an `update … from`, which is `reorderTagTypes`'
 * idiom and is here for its reasons: one round trip rather than one per
 * piece, and the positions arrive as bound parameters rather than as
 * interpolated text. It **updates only**, and that matters — a row this list
 * names could have been cascaded away by a concurrent `delete from items`,
 * and an upsert would try to recreate it and fail its foreign key, turning
 * somebody else's legitimate deletion into an error here. An update simply
 * matches nothing for that row, and the next write makes the sequence dense
 * again.
 *
 * Scoped by `outfit_id` as well as `item_id`: the same piece is in any
 * number of outfits (FR-9.3), so without it a reorder of one outfit would
 * renumber the piece in all of them.
 */
async function setPositions(
  tx: Pick<typeof db, "execute">,
  outfitId: string,
  orderedItemIds: string[],
): Promise<void> {
  if (orderedItemIds.length === 0) {
    return;
  }

  const rows = sql.join(
    orderedItemIds.map(
      (itemId, position) => sql`(${itemId}::uuid, ${position}::integer)`,
    ),
    sql`, `,
  );
  await tx.execute(
    sql`update ${outfitItems} as oi set position = v.position
        from (values ${rows}) as v(item_id, position)
        where oi.outfit_id = ${outfitId}::uuid and oi.item_id = v.item_id`,
  );
}

export type AddPiecesInput = MembershipRef & {
  itemIds: string[];
};

/**
 * Adds pieces to an outfit that already exists (FR-9.6).
 *
 * **Idempotent, by the primary key and by construction.** A piece already in
 * the outfit is not inserted again and — the part a count alone would not
 * catch — it does not move: the new pieces go after the existing sequence, in
 * the order given, and nothing already on the board is renumbered. That is
 * what makes a builder re-submitting its whole list harmless, which is the
 * shape an optimistic client and a retried request both produce.
 *
 * **No arity check.** Adding cannot take an outfit below FR-9.3's floor, and
 * an outfit already below it (because a piece was deleted for good) is one
 * this must *help* rather than refuse — refusing to add to it would leave
 * the user with an outfit they cannot repair.
 *
 * `'item_not_found'` for every way a piece can be unusable — not there,
 * somebody else's, already deleted, not an id at all — and it never says
 * which id was the problem, nor whether the others were fine. The ownership
 * check takes `for share` inside the transaction for `createOutfit`'s reason:
 * it conflicts with the row lock `delete from items` needs, so a piece cannot
 * be deleted between being verified and being referenced.
 */
export async function addPieces(
  input: AddPiecesInput,
): Promise<Result<void, "not_found" | "item_not_found">> {
  if (!isUuid(input.outfitId)) {
    return err("not_found");
  }
  // Order-preserving dedupe, `createOutfit`'s: the first mention is the one
  // that counts, and the same piece named twice is one piece rather than a
  // primary-key violation escaping as a 500.
  const itemIds = [...new Set(input.itemIds)];
  // Decided before any statement, so no `uuid` cast can raise SQLSTATE 22P02.
  if (!itemIds.every(isUuid)) {
    return err("item_not_found");
  }

  return db.transaction(async (tx) => {
    if (!(await lockOutfit(tx, input))) {
      return err("not_found");
    }

    if (itemIds.length > 0) {
      const owned = await tx
        .select({ id: items.id })
        .from(items)
        .where(and(eq(items.userId, input.userId), inArray(items.id, itemIds)))
        .for("share");
      if (owned.length !== itemIds.length) {
        return err("item_not_found");
      }
    }

    const existing = await currentPieces(tx, input.outfitId);
    const present = new Set(existing);
    const appended = itemIds.filter((itemId) => !present.has(itemId));
    const ordered = [...existing, ...appended];

    if (appended.length > 0) {
      await tx.insert(outfitItems).values(
        appended.map((itemId) => ({
          outfitId: input.outfitId,
          itemId,
          position: ordered.indexOf(itemId),
        })),
      );
    }

    // Unconditionally, even when nothing was added: the sequence the rows
    // were *read* in is the sequence they are written back in, so this is a
    // no-op for a board that was already dense and the repair for one a
    // cascaded deletion left with a gap. It is also why a repeated add does
    // not move anything.
    await setPositions(tx, input.outfitId, ordered);

    return ok(undefined);
  });
}

export type RemovePiecesInput = MembershipRef & {
  itemIds: string[];
};

/**
 * Takes pieces out of an outfit, down to FR-9.3's floor and no further.
 *
 * The floor is computed from **what is actually there**: ids that are not in
 * this outfit are not removals, so they neither count against the floor nor
 * make the call fail. That is what keeps a retried removal a no-op instead of
 * a `'would_leave_too_few'` on an outfit nobody was reducing — and a request
 * that removes nothing is answered `ok` without consulting the floor at all,
 * because an outfit already below it (a piece deleted for good) must not have
 * every no-op refused.
 *
 * **Removing nothing is not the same as removing everything.** The arity is
 * checked against the pieces that would remain, so a request naming every
 * piece is refused as a whole rather than applied until the floor is hit:
 * a partial removal is not what the user asked for.
 *
 * **No `isUuid` over the piece ids, and that is deliberate rather than an
 * omission.** Every other function here guards them because they reach a
 * `uuid` column, where a malformed one raises SQLSTATE 22P02; the only ids
 * this one writes are ids it has just *read back* from `outfit_items`, so a
 * malformed id is excluded by the intersection before any statement can see
 * it. A guard here was measured to be unobservable — no mutation of it could
 * make a test fail — and an unobservable guard is a claim nothing checks. The
 * intersection is what the test holds instead: removing a stranger's piece, a
 * never-issued id and a non-id are each an `ok` no-op, and an implementation
 * that deleted by the *input* ids instead turns that assertion red.
 *
 * `'would_leave_too_few'` is a refusal, not a report — nothing is written.
 */
export async function removePieces(
  input: RemovePiecesInput,
): Promise<Result<void, "not_found" | "would_leave_too_few">> {
  if (!isUuid(input.outfitId)) {
    return err("not_found");
  }
  const itemIds = [...new Set(input.itemIds)];

  return db.transaction(async (tx) => {
    if (!(await lockOutfit(tx, input))) {
      return err("not_found");
    }

    const existing = await currentPieces(tx, input.outfitId);
    const removing = new Set(
      itemIds.filter((itemId) => existing.includes(itemId)),
    );
    if (removing.size === 0) {
      return ok(undefined);
    }

    const remaining = existing.filter((itemId) => !removing.has(itemId));
    if (remaining.length < MIN_PIECES_PER_OUTFIT) {
      return err("would_leave_too_few");
    }

    await tx
      .delete(outfitItems)
      .where(
        and(
          eq(outfitItems.outfitId, input.outfitId),
          inArray(outfitItems.itemId, [...removing]),
        ),
      );
    await setPositions(tx, input.outfitId, remaining);

    return ok(undefined);
  });
}

export type ReorderPiecesInput = MembershipRef & {
  orderedItemIds: string[];
};

/**
 * Sets the order the moodboard composes from (FR-9.6).
 *
 * **The whole order or none of it.** `reorderTagTypes`' rule, for the same
 * reason: a partial order would have to invent positions for the pieces it
 * was not given, and the arrangement the user dragged into place is the thing
 * being saved. Four ways to be incomplete give one `'incomplete_order'` —
 * short, a duplicate standing in for a missing piece (the right length, the
 * wrong set), a piece of somebody else's or one that does not exist, and an
 * id that is not an id — because a refusal that distinguished them would
 * report whether a stranger's piece exists.
 *
 * Nothing here queries by the given ids, so a malformed one is compared in
 * memory and never reaches a `uuid` column.
 */
export async function reorderPieces(
  input: ReorderPiecesInput,
): Promise<Result<void, "not_found" | "incomplete_order">> {
  if (!isUuid(input.outfitId)) {
    return err("not_found");
  }

  return db.transaction(async (tx) => {
    if (!(await lockOutfit(tx, input))) {
      return err("not_found");
    }

    const existing = await currentPieces(tx, input.outfitId);
    const given = new Set(input.orderedItemIds);
    if (
      given.size !== input.orderedItemIds.length ||
      given.size !== existing.length ||
      !existing.every((itemId) => given.has(itemId))
    ) {
      return err("incomplete_order");
    }

    await setPositions(tx, input.outfitId, input.orderedItemIds);

    return ok(undefined);
  });
}

/** One outfit a piece appears in (FR-7.11, FR-8.2, FR-8.4). */
export type OutfitContainingPiece = {
  id: string;
  displayName: string;
  pieceCount: number;
};

/**
 * **Every outfit a piece is in, with how many pieces each holds** (FR-7.11)
 * — the piece screen's "worn with" list, the archive screen's count
 * (FR-8.2), and the numbers FR-8.4's deletion confirmation needs.
 *
 * **Two joins to `outfit_items` under two aliases, and that is deliberate.**
 * One picks the outfits that hold *this* piece; the other counts what each of
 * them holds. The obvious alternative — a correlated `count(*)` subquery over
 * the same table — is the trap `outfit-caps.ts` measured: Drizzle renders a
 * subquery's column references in a way that can bind to the subquery's own
 * `from` instead of the outer row, which is valid SQL that silently counts
 * the wrong thing. Two aliases and a `group by` cannot do that, and both
 * halves of the count are asserted rather than the length alone.
 *
 * `group by outfits.id` with `name` and `created_at` in the select list is
 * Postgres' functional-dependency rule on a grouped primary key, not an
 * accident.
 *
 * **Scoped at one boundary**: `outfits.user_id`. A membership row only ever
 * joins an outfit to a piece of the same account (every writer here checks
 * both), so a stranger asking about this account's piece gets an empty list
 * from the same code path as an id that was never issued — and a malformed id
 * gets it without a statement being issued at all.
 *
 * **No `Result`.** There is no failure here to distinguish: a piece with no
 * outfits, a piece that is not yours and a piece that does not exist are all
 * "no outfits", and an `Err` would be an invitation to say which.
 *
 * Newest first, `outfits_user_id_created_at_id_idx`' order and the library's,
 * so the list a user sees here is in the order they are used to; `id` behind
 * `created_at` because a bulk insert ties every row in it to the microsecond.
 *
 * **Archived pieces are included, and so are they in the counts** (FR-8.2):
 * there is no `archived_at` predicate, and that is the requirement rather
 * than an omission.
 */
export async function outfitsContaining(input: {
  userId: string;
  itemId: string;
}): Promise<OutfitContainingPiece[]> {
  if (!isUuid(input.itemId)) {
    return [];
  }

  const holding = alias(outfitItems, "holding");
  const counted = alias(outfitItems, "counted");

  const rows = await db
    .select({
      id: outfits.id,
      name: outfits.name,
      createdAt: outfits.createdAt,
      pieceCount: sql<string>`count(${counted.itemId})`,
    })
    .from(outfits)
    .innerJoin(
      holding,
      and(eq(holding.outfitId, outfits.id), eq(holding.itemId, input.itemId)),
    )
    .innerJoin(counted, eq(counted.outfitId, outfits.id))
    .where(eq(outfits.userId, input.userId))
    .groupBy(outfits.id)
    .orderBy(desc(outfits.createdAt), desc(outfits.id));

  return rows.map((row) => ({
    id: row.id,
    displayName: outfitDisplayName({
      name: row.name,
      createdAt: row.createdAt,
    }),
    pieceCount: Number(row.pieceCount),
  }));
}
