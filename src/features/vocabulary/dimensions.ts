import { sql, type SQL } from "drizzle-orm";

import { tagTypes } from "../../db/schema";
import type { TagType } from "./types";

/**
 * **Which dimension says what kind of thing a piece is, and which one
 * describes it** — the question FR-2.5 ("a name derived from its Category and
 * Colour tags") and FR-7.1's band deck both have to answer.
 *
 * ## Why not by name
 *
 * The obvious reading of FR-2.5 is `where lower(name) = 'category'`. This
 * file deliberately does not do that, for the reason plan 2 Task 8 already
 * recorded in `bandDimension` and NFR-9.3 states: the shipped vocabulary is
 * **seed data, not schema**, a built-in type is the same kind of record as a
 * user-created one, and the user may rename, extend, hide or re-rule any of
 * it (FR-5.3, FR-5.4). Matching on the name makes two promises the app cannot
 * keep:
 *
 * - renaming Category to "Garment" would make every unnamed piece in the
 *   wardrobe silently revert to "Piece added 3 November 2026", breaking
 *   FR-2.5's actual requirement — *no item is nameless in a list* — through a
 *   rename the user had every right to make;
 * - a wardrobe built from the user's own dimensions, or one seeded in another
 *   language, would never derive a name at all.
 *
 * So the dimensions are identified by **what they are declared to be**, in
 * the user's own display order:
 *
 * | | |
 * |---|---|
 * | the **kind** | the first visible, items-applicable, **one-value** dimension — Category in the shipped vocabulary (FR-5.2) |
 * | the **qualifier** | the first visible, items-applicable, **several-value** dimension — Colour |
 *
 * `multi_value` is the clause doing the work in both. A dimension that holds
 * at most one value per piece is a statement about *what the piece is* — it
 * is also the only kind that can partition a wardrobe, which is why the band
 * deck picks the same one — and a dimension that holds several is a set of
 * descriptions. That is exactly the Category/Colour distinction FR-2.5's
 * example ("Beige overshirt") turns on, expressed in the declarations the
 * user controls rather than in a string they can change.
 *
 * The two are disjoint by construction, so the qualifier can never be the
 * kind. Where the vocabulary has been reordered the answer follows the
 * reorder — a user who leads with Pattern gets "Beige striped" — which is a
 * derived name that still describes the garment, and is what a
 * user-reorderable vocabulary means.
 *
 * ## Why the rule is spelled twice
 *
 * `kindDimension`/`qualifierDimension` are for callers that already hold the
 * vocabulary (`listTagTypes` — the one vocabulary read path, CLAUDE.md), and
 * `kindDimensionId`/`qualifierDimensionId` are the same rule as a scalar
 * subquery, for the statements that must not spend a round trip on it
 * (`derivedNameColumns`, in every statement that draws a tile).
 *
 * Two spellings of one rule is how the two drift apart, so
 * `tests/features/items/derived-name.test.ts` asserts they pick the **same
 * id** over a vocabulary that has been hidden, re-ruled and reordered. Change
 * one half and that test fails.
 */

/** The declarations both dimensions must satisfy, in TypeScript. */
function usable(type: TagType): boolean {
  // `listTagTypes` already excludes hidden types unless asked for them, so
  // `hidden` is checked here too rather than assumed: this predicate has to
  // mean the same thing as the SQL below, which has no such caller.
  return !type.hidden && type.appliesToItems;
}

/**
 * The dimension that says what kind of thing a piece is — Category in the
 * shipped vocabulary. `undefined` for an account whose every one-value
 * dimension is hidden or outfit-only, which is a wardrobe with no kind to
 * name pieces by and no band deck either.
 *
 * `types` is expected in the user's display order, which is the order
 * `listTagTypes` returns (`position`, then `id`).
 */
export function kindDimension(types: TagType[]): TagType | undefined {
  return types.find((type) => usable(type) && !type.multiValue);
}

/**
 * The dimension that describes a piece — Colour in the shipped vocabulary.
 */
export function qualifierDimension(types: TagType[]): TagType | undefined {
  return types.find((type) => usable(type) && type.multiValue);
}

/**
 * **Where a tag invented mid-tagging lands** — General in the shipped
 * vocabulary (FR-5.2, FR-5.10).
 *
 * FR-5.10 is the requirement this answers: "an inline tag with no type chosen
 * lands in **General**, and can be given a type and a description later.
 * Speed of capture never requires a decision about taxonomy." So the tag
 * picker's create row needs *a* destination, decided without asking.
 *
 * **This one is matched by name, and the two above are deliberately not.**
 * The argument at the top of this file — a built-in is seed data, nothing may
 * branch on its name — is about what happens when the user exercises their
 * right to rename. Weigh the two cases:
 *
 * | | if the user renames it |
 * |---|---|
 * | the kind dimension | every unnamed piece in the wardrobe silently reverts to "Piece added 3 November 2026" — FR-2.5 broken by a rename, invisibly |
 * | the landing dimension | the next inline tag lands in a different free-form dimension, which the create row **names on screen before it is used** and which `updateTag` moves in one statement across the whole wardrobe (FR-5.12) |
 *
 * The first is a silent breakage of a requirement; the second is a visible,
 * one-tap-to-correct default. And unlike the kind and the qualifier, the
 * landing dimension **cannot** be identified from the declarations: in the
 * shipped vocabulary Style and General carry byte-identical rules (several
 * values, items and outfits, suggest but not invent), so no predicate over
 * `TagTypeRules` can separate them. Position cannot do it either — a
 * dimension the user creates later takes a higher `position` than General and
 * would silently steal the landing place.
 *
 * The honest fix is a declared landing flag on the type, or a per-account
 * setting; both are schema, and this task is not the one to add a column.
 * Recorded for HARDENING rather than guessed at.
 *
 * The fallback is the **last** usable dimension in display order, for an
 * account that has renamed or hidden General: the newest dimension is the
 * likeliest free-form one, and the create row says which it is either way.
 * `undefined` only for an account with no items-applicable dimension visible
 * at all, where there is nowhere to put a tag and the create row says so.
 */
export function landingDimension(types: TagType[]): TagType | undefined {
  const usableTypes = types.filter(usable);
  return (
    usableTypes.find((type) => type.name.toLowerCase() === "general") ??
    usableTypes[usableTypes.length - 1]
  );
}

/**
 * The same two picks as a scalar subquery, returning the type's id or null.
 *
 * **Scoped on the caller's own `userId` as a parameter, never on the outer
 * row's `user_id`** — and that is a performance property, not a style
 * choice. A subquery correlated on `items.user_id` is a `SubPlan` that
 * Postgres re-runs for every row of the page: forty pieces, forty scans of
 * the vocabulary. Written against a parameter it is uncorrelated, which
 * Postgres hoists into an `InitPlan` and evaluates **once per statement**
 * whatever the page holds. Measured, and pinned by a test that reads
 * `Actual Loops` out of `EXPLAIN (ANALYZE)` — because both shapes return
 * identical names.
 *
 * The ordering is `position` then `id`: every type seeded for an account is
 * written in one transaction, so `created_at` is identical to the microsecond
 * and could not order them, and `position` ties for any two types the user
 * created without reordering. `id` behind it is a random uuid, so it is a
 * tiebreak rather than a meaning — the same total order `listTagTypes`
 * returns, which is what makes the two spellings agree.
 */
function dimensionId(userId: string, multiValue: boolean): SQL<string | null> {
  return sql<string | null>`(
    select dimension.id
    from ${tagTypes} dimension
    where dimension.user_id = ${userId}::uuid
      and dimension.hidden = false
      and dimension.applies_to_items = true
      and dimension.multi_value = ${multiValue}
    order by dimension.position, dimension.id
    limit 1
  )`;
}

export function kindDimensionId(userId: string): SQL<string | null> {
  return dimensionId(userId, false);
}

export function qualifierDimensionId(userId: string): SQL<string | null> {
  return dimensionId(userId, true);
}
