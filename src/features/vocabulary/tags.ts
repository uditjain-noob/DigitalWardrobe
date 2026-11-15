import { and, asc, desc, eq, inArray, ne, sql, type SQL } from "drizzle-orm";

import { db } from "../../db";
import { itemTags, outfitTags, tagTypes, tags } from "../../db/schema";
import { checkTagCap } from "../../lib/limits/vocab-caps";
import { escapeLike } from "../../shared/like";
import { err, ok, type Result } from "../../shared/result";
import type { Tag } from "./types";

/**
 * The tag use cases (FR-5.5, FR-5.6, FR-5.11, FR-5.12).
 *
 * A tag is one value inside a dimension, and these seven functions are the
 * only way the app changes one. The same two rules as `tag-types.ts` hold
 * throughout:
 *
 * - **Every statement is scoped by `userId`**, so a stranger's tag and a tag
 *   that never existed take the same path and return the same `'not_found'`
 *   (NFR-4.3). The same is true of a *type* named in an input: a type owned
 *   by somebody else is `'type_not_found'`, indistinguishable from one that
 *   does not exist.
 * - **Case-insensitive name collisions are the database's verdict**, caught
 *   off the driver error rather than read first in a separate statement. See
 *   `isNameTaken`.
 */

/** The columns that make up a `Tag`, named once. */
const TAG_COLUMNS = {
  id: tags.id,
  userId: tags.userId,
  tagTypeId: tags.tagTypeId,
  name: tags.name,
  description: tags.description,
};

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

// 23505 = unique_violation, 23503 = foreign_key_violation.
const UNIQUE_VIOLATION = "23505";
const FOREIGN_KEY_VIOLATION = "23503";

/** The expression index Task 1 created on `(user_id, tag_type_id, lower(name))`. */
const NAME_UNIQUE_CONSTRAINT = "tags_user_id_tag_type_id_lower_name_unique";

/** The foreign key from `tags.tag_type_id` to `tag_types.id`. */
const TYPE_FOREIGN_KEY = "tags_tag_type_id_tag_types_id_fk";

/**
 * The link in `error`'s cause chain carrying the driver's `code` and
 * `constraint` — Drizzle wraps the `pg` error in a `DrizzleQueryError`, so the
 * chain has to be walked. Both fields are read off the *same* link, so a
 * violation can never be paired with an unrelated constraint name.
 *
 * The third copy of this shape in the project (`registerAccount`,
 * `tag-types.ts`, here). It wants extracting into `src/lib/db/`, which is a
 * three-file edit this task was scoped out of; recorded in the task report.
 */
function driverError(error: unknown): Record<string, unknown> | undefined {
  if (typeof error !== "object" || error === null) {
    return undefined;
  }
  if ("code" in error) {
    return error as Record<string, unknown>;
  }
  if ("cause" in error) {
    return driverError((error as { cause?: unknown }).cause);
  }
  return undefined;
}

/**
 * Whether a failure is "this type already has a tag with this name", case
 * insensitively.
 *
 * **The database is the arbiter, deliberately** — the same argument as
 * `tag-types.ts`' `isNameTaken`: a `select` before the `insert` has a window
 * another request can insert into, and the losing insert then escapes as an
 * unhandled 23505 (a 500 on a form submit) rather than the typed
 * `'name_taken'` the UI can render. Task 1 put a real expression index there
 * so the check does not have to be raced.
 *
 * The constraint *name* is matched as well as the code, because this statement
 * could violate some other unique constraint one day and reporting that as
 * "that name is taken" would be a lie shaped like a validation message.
 */
function isNameTaken(error: unknown): boolean {
  const driver = driverError(error);
  return (
    driver?.code === UNIQUE_VIOLATION &&
    driver.constraint === NAME_UNIQUE_CONSTRAINT
  );
}

/**
 * Whether a failure is "the type this tag was to live in is not there".
 *
 * Both `createTag` and `updateTag` check the destination type's ownership in
 * their own statement first, because a type belonging to somebody else must
 * read as `'type_not_found'` and the foreign key cannot tell owner from
 * stranger. This catches the narrow race *after* that check: the type is
 * deleted between the check and the write, which would otherwise surface as a
 * 500 instead of the same typed answer the user would have got a moment
 * earlier.
 */
function isTypeMissing(error: unknown): boolean {
  const driver = driverError(error);
  return (
    driver?.code === FOREIGN_KEY_VIOLATION &&
    driver.constraint === TYPE_FOREIGN_KEY
  );
}

/**
 * Surrounding whitespace off, nothing else touched, `null` for a name with no
 * characters left.
 *
 * Trimming is not sanitising: CLAUDE.md forbids stripping characters from
 * names and descriptions, because they are user text that plan 3 places into a
 * provider request where *that adapter* is responsible for escaping
 * (NFR-4.10). What trimming buys is that `"linen"` and `"linen "` are the same
 * value, which is what lets the unique index see the collision at all — it
 * compares `lower(name)`, not `lower(trim(name))`.
 */
function normaliseName(name: string): string | null {
  const trimmed = name.trim();
  return trimmed.length === 0 ? null : trimmed;
}

/**
 * **The one definition of "this account's tag", shared by every function
 * here** — including, and this is the point, by `previewDeleteTag` and
 * `deleteTag`.
 *
 * FR-5.11's confirmation states how many pieces a deletion touches, and a
 * preview that counts a different set from the one the delete removes is worse
 * than no preview: it is a number the user consented to and the app then
 * disregarded. One predicate, no second definition to drift.
 */
function ownedTag(userId: string, tagId: string) {
  return and(eq(tags.id, tagId), eq(tags.userId, userId));
}

/** Whether this account owns a tag type with this id. */
async function ownsType(userId: string, tagTypeId: string): Promise<boolean> {
  if (!UUID.test(tagTypeId)) {
    return false;
  }
  const [row] = await db
    .select({ id: tagTypes.id })
    .from(tagTypes)
    .where(and(eq(tagTypes.id, tagTypeId), eq(tagTypes.userId, userId)));
  return row !== undefined;
}

/**
 * Tags with the number of pieces each sits on, in one statement, ordered.
 *
 * **One statement whatever the vocabulary's size**, which is NFR-2.2's rule
 * ("the cost is in the number of matching items, not the number of tag types
 * defined"): a count per tag is an N+1 that grows with the vocabulary, and it
 * returns identical numbers, so the suite asserts the statement count rather
 * than trusting a reading of this function.
 *
 * `count(item_tags.item_id)` rather than `count(*)`: the `left join` produces
 * one null-extended row for a tag on no piece, which `count(*)` reports as
 * one. Colour, Pattern and General all ship empty and every newly created tag
 * starts there, so zero is the common case rather than an edge. It needs no
 * `distinct` either — `item_tags` is keyed `(item_id, tag_id)`, so one piece
 * cannot carry one tag twice.
 *
 * The order is **total**, not merely sorted: item count descending is the
 * useful ranking (FR-5.11's "most used first"), `lower(name)` breaks a tie,
 * and `id` breaks a tie in that. Without the last two, two tags on the same
 * number of pieces come back in whatever order the heap gives them, which is
 * a test that passes by coin toss — this project has already shipped one of
 * those.
 */
async function tagsWithItemCounts(
  where: SQL | undefined,
  limit?: number,
): Promise<Array<Tag & { itemCount: number }>> {
  const itemCount = sql<string>`count(${itemTags.itemId})`;
  const query = db
    .select({ ...TAG_COLUMNS, itemCount })
    .from(tags)
    .leftJoin(itemTags, eq(itemTags.tagId, tags.id))
    .where(where)
    .groupBy(tags.id)
    .orderBy(desc(itemCount), asc(sql`lower(${tags.name})`), asc(tags.id));

  const rows =
    limit === undefined ? await query : await query.limit(limit);
  return rows.map(({ itemCount: count, ...tag }) => ({
    ...tag,
    itemCount: Number(count),
  }));
}

export type CreateTagInput = {
  userId: string;
  tagTypeId: string;
  name: string;
  description?: string;
};

export type CreateTagError =
  | "name_taken"
  | "invalid_name"
  | "type_not_found"
  | "tag_cap_reached";

/**
 * A new value in a dimension (FR-5.5).
 *
 * `position` is left at its default: it carries the *shipped* order of a
 * built-in type's values, and user-created tags are ranked by use
 * (`tagsWithItemCounts`) rather than by when they were typed.
 *
 * This is `checkTagCap`'s only caller — NFR-7.3's tag half exists to keep
 * NFR-2.2's promise falsifiable at the scale NFR-6.1 names, and a cap nothing
 * calls is not a cap. Note what is *not* capped: renaming, moving and merging
 * never increase the count, so none of them consults it.
 */
export async function createTag(
  input: CreateTagInput,
): Promise<Result<Tag, CreateTagError>> {
  const name = normaliseName(input.name);
  if (name === null) {
    return err("invalid_name");
  }

  if (!(await ownsType(input.userId, input.tagTypeId))) {
    return err("type_not_found");
  }

  const cap = await checkTagCap(input.userId);
  if (!cap.ok) {
    return err(cap.error);
  }

  try {
    const [row] = await db
      .insert(tags)
      .values({
        userId: input.userId,
        tagTypeId: input.tagTypeId,
        name,
        description: input.description ?? null,
      })
      .returning(TAG_COLUMNS);
    return ok(row);
  } catch (error) {
    if (isNameTaken(error)) {
      return err("name_taken");
    }
    if (isTypeMissing(error)) {
      return err("type_not_found");
    }
    throw error;
  }
}

export type UpdateTagInput = {
  userId: string;
  tagId: string;
  patch: { name?: string; description?: string | null; tagTypeId?: string };
};

export type UpdateTagError =
  | "not_found"
  | "name_taken"
  | "invalid_name"
  | "type_not_found";

/**
 * Renames a tag, re-describes it, or moves it to another dimension — any
 * subset, in **one statement** (FR-5.11, FR-5.12).
 *
 * One statement is what makes "renames across every piece at once" and "moves
 * on every piece" true rather than aspirational: `item_tags` holds the tag's
 * *id*, so there is exactly one row carrying its name and its type, and every
 * piece reads through it. A move implemented as "create the tag in the new
 * type, delete it from the old" would silently drop every link.
 *
 * A patch that only sets `description` leaves the name alone, and
 * `description: null` clears it — which is why the patch type distinguishes
 * `undefined` (leave it) from `null` (clear it).
 */
export async function updateTag(
  input: UpdateTagInput,
): Promise<Result<Tag, UpdateTagError>> {
  if (!UUID.test(input.tagId)) {
    return err("not_found");
  }

  const { patch } = input;
  const set: Record<string, unknown> = {};

  if (patch.name !== undefined) {
    const name = normaliseName(patch.name);
    if (name === null) {
      return err("invalid_name");
    }
    set.name = name;
  }
  if (patch.description !== undefined) {
    set.description = patch.description;
  }
  if (patch.tagTypeId !== undefined) {
    // Checked here rather than left to the foreign key, because the key
    // cannot distinguish a type that does not exist from one belonging to
    // somebody else — and the user must not be able to tell either.
    if (!(await ownsType(input.userId, patch.tagTypeId))) {
      return err("type_not_found");
    }
    set.tagTypeId = patch.tagTypeId;
  }

  // An empty patch is a read, not an `update` with no `set` clause (which is
  // a syntax error).
  if (Object.keys(set).length === 0) {
    const [row] = await db
      .select(TAG_COLUMNS)
      .from(tags)
      .where(ownedTag(input.userId, input.tagId));
    return row === undefined ? err("not_found") : ok(row);
  }

  try {
    const [row] = await db
      .update(tags)
      .set(set)
      .where(ownedTag(input.userId, input.tagId))
      .returning(TAG_COLUMNS);
    return row === undefined ? err("not_found") : ok(row);
  } catch (error) {
    if (isNameTaken(error)) {
      return err("name_taken");
    }
    if (isTypeMissing(error)) {
      return err("type_not_found");
    }
    throw error;
  }
}

/**
 * What deleting this tag would cost (FR-5.11): how many pieces lose it.
 *
 * Counted from `ownedTag`, the same predicate `deleteTag` deletes by. The
 * `left join` is what makes the zero case a `0` rather than no row at all,
 * which is every tag that has just been created.
 *
 * **Reduced fidelity, deliberately:** outfits do not exist until plan 4, so
 * this returns the item half. Plan 4 adds `outfitsAffected` to the same shape,
 * so the confirmation gains a number rather than a redesign — the same
 * treatment plan 2 gives FR-8.4's `affectedOutfits`.
 */
export async function previewDeleteTag(input: {
  userId: string;
  tagId: string;
}): Promise<Result<{ itemsAffected: number }, "not_found">> {
  if (!UUID.test(input.tagId)) {
    return err("not_found");
  }

  const [row] = await db
    .select({
      itemsAffected: sql<string>`count(distinct ${itemTags.itemId})`,
    })
    .from(tags)
    .leftJoin(itemTags, eq(itemTags.tagId, tags.id))
    .where(ownedTag(input.userId, input.tagId))
    .groupBy(tags.id);

  return row === undefined
    ? err("not_found")
    : ok({ itemsAffected: Number(row.itemsAffected) });
}

/**
 * Removes a tag from every piece that carries it, keeping the pieces
 * (FR-5.11).
 *
 * One statement: `item_tags.tag_id` references `tags` with
 * `on delete cascade`, so the links go with the row. An explicit
 * `delete from item_tags` first would be **undiscriminable by any test** —
 * removing it leaves the suite green, because the foreign key does the same
 * work — which is a gap Task 2 recorded about its own copy of that statement.
 * The outcome is what the suite asserts: the links are gone, the pieces and
 * every other tag are not.
 */
export async function deleteTag(input: {
  userId: string;
  tagId: string;
}): Promise<Result<void, "not_found">> {
  if (!UUID.test(input.tagId)) {
    return err("not_found");
  }
  const [row] = await db
    .delete(tags)
    .where(ownedTag(input.userId, input.tagId))
    .returning({ id: tags.id });
  return row === undefined ? err("not_found") : ok(undefined);
}

export type MergeTagsError = "not_found" | "same_tag" | "different_types";

/**
 * Absorbs one tag into another: every piece tagged with `absorbTagId` ends up
 * tagged with `keepTagId`, and the absorbed tag is gone (FR-5.12).
 *
 * **The whole difficulty is the piece that already had both.** `item_tags` is
 * keyed `(item_id, tag_id)`, so re-pointing that row at the kept tag is a
 * primary-key violation, and a merge written as an `update` would crash on the
 * most ordinary data there is. This re-points by inserting the absorbed tag's
 * rows under the kept tag's id `on conflict do nothing` — an `update` has no
 * such clause in Postgres — and then deletes the absorbed tag, whose remaining
 * links go with it by cascade. The piece that had both keeps the link it
 * already had, with the `source` it already had.
 *
 * **`outfit_tags` is re-pointed by the same statement shape, and must be**
 * (plan 4 Task 3). The vocabulary is one vocabulary (FR-9.5), so a merge is a
 * merge wherever the absorbed tag sits; `outfit_tags.tag_id` cascades, which
 * handles `deleteTag` correctly but is exactly wrong here — on its own it
 * would *drop* every outfit's link to the absorbed tag instead of moving it,
 * silently un-tagging outfits as the price of tidying the vocabulary. That is
 * FR-5.12's promise broken on the outfit side, and it is invisible from the
 * item side: plan 4's own plan text assumed the cascade was enough. Measured
 * — the assertion failed before this statement existed.
 *
 * `itemsAfter` is the count that proves it: the fixture's two sides hold 11
 * and 9 pieces overlapping on 5, so a merge that double-counted would say 20
 * and one that crashed would say nothing. 15 is the union.
 *
 * **One transaction**, because a half-merged vocabulary — the links moved and
 * the absorbed tag still there, or the tag gone and the links with it — is
 * worse than a refused merge. Both rows are locked `for update` for the same
 * reason: between reading them and writing, a concurrent merge or delete of
 * either one would otherwise be lost.
 *
 * Two refusals, both before anything is written: `'same_tag'` (a merge into
 * itself would delete the tag it was told to keep) and `'different_types'`
 * ("linen" the Fabric and "linen" the Style are not the same value, and
 * merging them would move a garment-level value into an outfit dimension).
 */
export async function mergeTags(input: {
  userId: string;
  keepTagId: string;
  absorbTagId: string;
}): Promise<Result<{ itemsAfter: number }, MergeTagsError>> {
  // Decided on the inputs alone, so answering it first reveals nothing about
  // what exists.
  if (input.keepTagId === input.absorbTagId) {
    return err("same_tag");
  }
  if (!UUID.test(input.keepTagId) || !UUID.test(input.absorbTagId)) {
    return err("not_found");
  }

  return db.transaction(async (tx) => {
    const rows = await tx
      .select({ id: tags.id, tagTypeId: tags.tagTypeId })
      .from(tags)
      .where(
        and(
          eq(tags.userId, input.userId),
          inArray(tags.id, [input.keepTagId, input.absorbTagId]),
        ),
      )
      .for("update");

    // Either id missing — not there at all, or owned by somebody else — is
    // one answer, and it is the same answer for both halves, so a refusal
    // never says which one the stranger owns.
    if (rows.length !== 2) {
      return err("not_found");
    }
    if (rows[0].tagTypeId !== rows[1].tagTypeId) {
      return err("different_types");
    }

    await tx.execute(
      sql`insert into ${itemTags} (item_id, tag_id, source)
          select item_id, ${input.keepTagId}::uuid, source
          from ${itemTags}
          where tag_id = ${input.absorbTagId}::uuid
          on conflict (item_id, tag_id) do nothing`,
    );

    // The same move on the outfit side. `source` is carried across for the
    // same reason it is above: a merge is not a re-tagging, so a tag the user
    // set stays user-set (FR-5.14, FR-6.6).
    await tx.execute(
      sql`insert into ${outfitTags} (outfit_id, tag_id, source)
          select outfit_id, ${input.keepTagId}::uuid, source
          from ${outfitTags}
          where tag_id = ${input.absorbTagId}::uuid
          on conflict (outfit_id, tag_id) do nothing`,
    );

    // The absorbed row goes, and its description with it: one of the two
    // descriptions has to lose, and the user chose which tag to keep. Task 13
    // shows both before committing, which is where that choice belongs.
    await tx.delete(tags).where(ownedTag(input.userId, input.absorbTagId));

    const [counted] = await tx
      .select({ itemsAfter: sql<string>`count(distinct ${itemTags.itemId})` })
      .from(itemTags)
      .where(eq(itemTags.tagId, input.keepTagId));

    return ok({ itemsAfter: Number(counted.itemsAfter) });
  });
}

/**
 * How close two names are, as an edit distance. Iterative two-row
 * Levenshtein; only ever called on names under twelve characters, so the
 * quadratic shape is bounded by 144 cell computations.
 */
function editDistance(a: string, b: string): number {
  let previous = Array.from({ length: b.length + 1 }, (_, index) => index);
  for (let i = 1; i <= a.length; i++) {
    const current = [i];
    for (let j = 1; j <= b.length; j++) {
      current[j] = Math.min(
        previous[j] + 1,
        current[j - 1] + 1,
        previous[j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1),
      );
    }
    previous = current;
  }
  return previous[b.length];
}

/** How many leading characters two names share. */
function sharedPrefix(a: string, b: string): number {
  const shortest = Math.min(a.length, b.length);
  let shared = 0;
  while (shared < shortest && a[shared] === b[shared]) {
    shared++;
  }
  return shared;
}

/** The plan's two thresholds, named. */
const PREFIX_THRESHOLD = 4;
const DISTANCE_THRESHOLD = 2;
const SHORT_NAME = 12;
const MAX_SUGGESTIONS = 3;

/**
 * Plausible duplicates of one tag, within its own type (FR-5.12's "merge two
 * tags that mean the same thing").
 *
 * **What "plausible" means here, and why.** Two cheap rules, both case
 * insensitive, either of which qualifies a candidate:
 *
 * - **a shared prefix of four or more characters** — "linen" and "linen
 *   blend", the way a vocabulary actually fragments: somebody types a
 *   qualifier onto a value that already exists;
 * - **an edit distance of 2 or less, on names under twelve characters** —
 *   "linen" and "linnen", a typo. The length gate is what keeps it cheap and
 *   what keeps it sane: a distance of 2 between two twenty-character phrases
 *   is a much weaker signal than between two five-letter words.
 *
 * Ranked by **how many pieces are at stake** (then name, then id, for a total
 * order), and capped at three. That is the same ordering rule
 * `tagsWithItemCounts` gives `listTags`, used once rather than twice: among
 * candidates that are all already plausible, the one sitting on forty pieces
 * is the one the user needs to decide about, and the one they will keep.
 *
 * Nothing fuzzier than this, deliberately. Nobody goes looking for
 * duplicates, so this only has to surface the obvious case when the user
 * happens to be editing the tag — a trigram index, a similarity threshold to
 * tune, or a provider call would all be real cost for a feature nobody opens
 * on purpose. It is also why this returns a plain array rather than a
 * `Result`: a missing or foreign tag has nothing to suggest, which is the same
 * answer as a tag with no neighbours, and no screen has anything different to
 * do with it.
 *
 * Two statements: the subject, then its type's other tags with their counts.
 * Bounded by the tags in one type, which `MAX_TAGS_PER_ACCOUNT` bounds.
 */
export async function suggestMerges(input: {
  userId: string;
  tagId: string;
}): Promise<Array<Tag & { itemCount: number }>> {
  if (!UUID.test(input.tagId)) {
    return [];
  }

  const [subject] = await db
    .select({ id: tags.id, name: tags.name, tagTypeId: tags.tagTypeId })
    .from(tags)
    .where(ownedTag(input.userId, input.tagId));
  if (subject === undefined) {
    return [];
  }

  const candidates = await tagsWithItemCounts(
    and(
      eq(tags.userId, input.userId),
      eq(tags.tagTypeId, subject.tagTypeId),
      ne(tags.id, subject.id),
    ),
  );

  const name = subject.name.toLowerCase();
  return candidates
    .filter((candidate) => {
      const other = candidate.name.toLowerCase();
      if (sharedPrefix(name, other) >= PREFIX_THRESHOLD) {
        return true;
      }
      return (
        name.length < SHORT_NAME &&
        other.length < SHORT_NAME &&
        editDistance(name, other) <= DISTANCE_THRESHOLD
      );
    })
    .slice(0, MAX_SUGGESTIONS);
}

/**
 * The account's tags, optionally within one type and optionally matching a
 * prefix, each with how many pieces carry it (FR-5.13's tagging sheet,
 * FR-5.15's vocabulary screen, and plan 3's bounded slice of the vocabulary).
 *
 * **One statement, and the ranking is item count first** — see
 * `tagsWithItemCounts` for both. `prefix` is matched on `lower(name)` with
 * `%`, `_` and `\` escaped to literals, so a search for `50%` finds the tag
 * called `50%_cotton` rather than everything.
 */
export async function listTags(input: {
  userId: string;
  tagTypeId?: string;
  prefix?: string;
  limit?: number;
}): Promise<Array<Tag & { itemCount: number }>> {
  // A type id that is not an id at all, or not this account's, has no tags —
  // the same answer as an empty type, and never a thrown cast error.
  if (input.tagTypeId !== undefined && !UUID.test(input.tagTypeId)) {
    return [];
  }

  const conditions = [eq(tags.userId, input.userId)];
  if (input.tagTypeId !== undefined) {
    conditions.push(eq(tags.tagTypeId, input.tagTypeId));
  }
  if (input.prefix !== undefined) {
    const pattern = `${escapeLike(input.prefix.toLowerCase())}%`;
    conditions.push(
      sql`lower(${tags.name}) like ${pattern} escape '\\'`,
    );
  }

  return tagsWithItemCounts(and(...conditions), input.limit);
}
