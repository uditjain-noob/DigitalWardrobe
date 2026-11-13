import { and, asc, eq, inArray, sql } from "drizzle-orm";

import { db } from "../../db";
import { itemTags, tagTypes, tags } from "../../db/schema";
import { checkTagTypeCap } from "../../lib/limits/vocab-caps";
import { err, ok, type Result } from "../../shared/result";
import type { TagType, TagTypeRules } from "./types";

/**
 * The tag type use cases (FR-5.3, FR-5.4, FR-5.7–FR-5.9, FR-5.16).
 *
 * A tag type is a dimension — Category, Fabric, Season — and these eight
 * functions are the only way the app changes one. Two things are deliberate
 * throughout:
 *
 * - **Every statement is scoped by `userId`**, so a stranger's type and a
 *   type that never existed take the same path and return the same
 *   `'not_found'` (NFR-4.3). In particular, ownership is decided *before*
 *   `builtin`, so refusing a delete never confirms a row exists.
 * - **Case-insensitive name collisions are the database's verdict, not
 *   this module's.** See `isNameTaken`.
 */

/**
 * The columns that make up a `TagType`, named once. Every function returns
 * the stored row rather than an echo of its input, so a column with a
 * database-side default (`position`, `builtin`) is never guessed at.
 */
const TYPE_COLUMNS = {
  id: tagTypes.id,
  userId: tagTypes.userId,
  name: tagTypes.name,
  description: tagTypes.description,
  builtin: tagTypes.builtin,
  hidden: tagTypes.hidden,
  position: tagTypes.position,
  multiValue: tagTypes.multiValue,
  appliesToItems: tagTypes.appliesToItems,
  appliesToOutfits: tagTypes.appliesToOutfits,
  autofillSuggest: tagTypes.autofillSuggest,
  autofillInvent: tagTypes.autofillInvent,
};

const RULE_KEYS = [
  "multiValue",
  "appliesToItems",
  "appliesToOutfits",
  "autofillSuggest",
  "autofillInvent",
] as const satisfies ReadonlyArray<keyof TagTypeRules>;

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

// 23505 = unique_violation.
const UNIQUE_VIOLATION = "23505";

/** The expression index Task 1 created: `btree (user_id, lower(name))`. */
const NAME_UNIQUE_CONSTRAINT = "tag_types_user_id_lower_name_unique";

/**
 * The link in `error`'s cause chain carrying the driver's `code` and
 * `constraint` — Drizzle wraps the `pg` error in a `DrizzleQueryError`, so
 * the chain has to be walked. Both fields are read off the *same* link, so a
 * unique violation can never be paired with an unrelated constraint name.
 * (Same shape as `registerAccount`'s; a shared helper is worth extracting
 * when a third caller appears.)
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
 * Whether a failure is "a type with this name already exists for this
 * account", case-insensitively.
 *
 * **The database is the arbiter, deliberately.** The obvious alternative — a
 * `select ... where lower(name) = lower($1)` followed by an insert — has a
 * window between the two statements in which another request can insert the
 * same name, and a losing insert then escapes as an unhandled 23505 (a 500
 * on a form submit) instead of the typed `'name_taken'` the UI knows how to
 * render. Task 1 put a real expression index there precisely so the check
 * does not have to be raced:
 * `create unique index ... on tag_types (user_id, lower(name))`.
 *
 * Matching on the constraint *name* rather than on 23505 alone matters for
 * the same reason it does in `registerAccount`: this statement could in
 * principle violate some other unique constraint later, and reporting that
 * to the user as "that name is taken" would be a lie that looks like a
 * validation message.
 */
function isNameTaken(error: unknown): boolean {
  const driver = driverError(error);
  return (
    driver?.code === UNIQUE_VIOLATION &&
    driver.constraint === NAME_UNIQUE_CONSTRAINT
  );
}

/**
 * Surrounding whitespace off, nothing else touched, `null` for a name with
 * no characters left.
 *
 * Trimming is not sanitising: CLAUDE.md forbids stripping characters from
 * names and descriptions, because they are user text that plan 3 places into
 * a provider request where *that adapter* is responsible for escaping
 * (NFR-4.10). What trimming buys is that `"Fit"` and `"Fit "` are the same
 * dimension, which is what makes the unique index able to see a collision at
 * all — the index compares `lower(name)`, not `lower(trim(name))`.
 */
function normaliseName(name: string): string | null {
  const trimmed = name.trim();
  return trimmed.length === 0 ? null : trimmed;
}

/**
 * **The one definition of "the tags in this type", shared by the preview and
 * the delete.**
 *
 * FR-5.3 requires the confirmation to state what deletion costs, and a
 * preview that counts a different set from the one the delete removes is
 * worse than no preview: it would be a number the user consented to and the
 * app then disregarded. Both read this predicate, so there is no second
 * definition to drift. `userId` is part of it — not only `tagTypeId` — so a
 * stray tag row pointing at this type but owned by somebody else is outside
 * the set for both.
 */
function tagsOfType(userId: string, tagTypeId: string) {
  return and(eq(tags.userId, userId), eq(tags.tagTypeId, tagTypeId));
}

/** `where id = … and user_id = …`, the only way a single type is addressed. */
function ownedType(userId: string, tagTypeId: string) {
  return and(eq(tagTypes.id, tagTypeId), eq(tagTypes.userId, userId));
}

export type CreateTagTypeInput = {
  userId: string;
  name: string;
  description?: string;
  rules: TagTypeRules;
};

export type CreateTagTypeError =
  | "name_taken"
  | "invalid_name"
  | "type_cap_reached";

/**
 * A new dimension of the user's own (FR-5.5).
 *
 * `position` comes from a subquery over the account's existing types rather
 * than from a count passed in, so a new type lands after the ones already
 * there without a read-then-write of its own.
 */
export async function createTagType(
  input: CreateTagTypeInput,
): Promise<Result<TagType, CreateTagTypeError>> {
  const name = normaliseName(input.name);
  if (name === null) {
    return err("invalid_name");
  }

  const cap = await checkTagTypeCap(input.userId);
  if (!cap.ok) {
    return err(cap.error);
  }

  const rules = Object.fromEntries(
    RULE_KEYS.map((key) => [key, input.rules[key]]),
  ) as TagTypeRules;

  try {
    const [row] = await db
      .insert(tagTypes)
      .values({
        userId: input.userId,
        name,
        description: input.description ?? null,
        builtin: false,
        position: sql<number>`(select coalesce(max(${tagTypes.position}), -1) + 1 from ${tagTypes} where ${tagTypes.userId} = ${input.userId}::uuid)`,
        ...rules,
      })
      .returning(TYPE_COLUMNS);
    return ok(row);
  } catch (error) {
    if (isNameTaken(error)) {
      return err("name_taken");
    }
    throw error;
  }
}

export type UpdateTagTypeInput = {
  userId: string;
  tagTypeId: string;
  patch: Partial<Pick<TagType, "name" | "description"> & TagTypeRules>;
};

export type UpdateTagTypeError = "not_found" | "name_taken" | "invalid_name";

/**
 * Renames a type, re-describes it, or changes its rules (FR-5.7–FR-5.9) —
 * any subset, in one statement, so a patch that only sets `multiValue` leaves
 * the name alone and vice versa.
 *
 * **Narrowing `multiValue` from several to one is allowed and changes no
 * data** (Review Focus 1). A piece already carrying two Colour tags keeps
 * both: the rule is a declaration about what may be *added next*, which
 * Task 4's `addItemTag` enforces by refusing a second value and asking for a
 * replace. The alternative — deleting one of the user's two tags to make the
 * setting true retroactively — is data loss nobody asked for, triggered by a
 * toggle, and it is not recoverable from the UI.
 *
 * A built-in type may be renamed and re-ruled like any other (NFR-9.3):
 * `builtin` guards only the hard delete.
 */
export async function updateTagType(
  input: UpdateTagTypeInput,
): Promise<Result<TagType, UpdateTagTypeError>> {
  if (!UUID.test(input.tagTypeId)) {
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
  for (const key of RULE_KEYS) {
    if (patch[key] !== undefined) {
      set[key] = patch[key];
    }
  }

  // An empty patch is a read, not a no-op `update` with no `set` clause
  // (which is a syntax error).
  if (Object.keys(set).length === 0) {
    const [row] = await db
      .select(TYPE_COLUMNS)
      .from(tagTypes)
      .where(ownedType(input.userId, input.tagTypeId));
    return row === undefined ? err("not_found") : ok(row);
  }

  try {
    const [row] = await db
      .update(tagTypes)
      .set(set)
      .where(ownedType(input.userId, input.tagTypeId))
      .returning(TYPE_COLUMNS);
    return row === undefined ? err("not_found") : ok(row);
  } catch (error) {
    if (isNameTaken(error)) {
      return err("name_taken");
    }
    throw error;
  }
}

/**
 * Writes the display order of every one of the account's types (FR-5.3).
 *
 * `orderedIds` must be a permutation of exactly the types the account owns —
 * hidden ones included, since they come back when unhidden and would
 * otherwise carry stale positions. A partial list is refused rather than
 * applied to its prefix, because "the order I dragged things into" is only
 * meaningful as a whole; a prefix would leave the omitted types interleaved
 * at whatever position they happened to hold.
 *
 * **The write is one statement**, an `update … from (values …)`, so a reorder
 * is atomic by construction: there is no moment at which half the list has
 * the new positions. A loop of five updates inside a transaction would also
 * roll back as a unit, but it would also be five round trips for a drag.
 */
export async function reorderTagTypes(input: {
  userId: string;
  orderedIds: string[];
}): Promise<Result<void, "incomplete_order">> {
  return db.transaction(async (tx) => {
    const owned = await tx
      .select({ id: tagTypes.id })
      .from(tagTypes)
      .where(eq(tagTypes.userId, input.userId));

    const ownedIds = new Set(owned.map((row) => row.id));
    const givenIds = new Set(input.orderedIds);

    // Three ways to be incomplete, one answer: a duplicate (which means
    // something else is missing), a length mismatch, and an id this account
    // does not own — including another user's, which must not be
    // distinguishable from a typo.
    if (
      givenIds.size !== input.orderedIds.length ||
      givenIds.size !== ownedIds.size ||
      !input.orderedIds.every((id) => ownedIds.has(id))
    ) {
      return err("incomplete_order");
    }

    if (input.orderedIds.length === 0) {
      return ok(undefined);
    }

    const rows = sql.join(
      input.orderedIds.map(
        (id, index) => sql`(${id}::uuid, ${index}::integer)`,
      ),
      sql`, `,
    );
    await tx.execute(
      sql`update ${tagTypes} as t set position = v.position
          from (values ${rows}) as v(id, position)
          where t.id = v.id and t.user_id = ${input.userId}::uuid`,
    );

    return ok(undefined);
  });
}

/**
 * FR-5.4: a type the user does not want stops appearing, with its tags and
 * every piece they sit on left exactly as they are. This is the answer
 * offered when `deleteTagType` refuses a built-in, and it is almost always
 * what was meant — "I don't use Pattern" is not "destroy my pattern tags".
 */
export async function setTagTypeHidden(input: {
  userId: string;
  tagTypeId: string;
  hidden: boolean;
}): Promise<Result<void, "not_found">> {
  if (!UUID.test(input.tagTypeId)) {
    return err("not_found");
  }
  const [row] = await db
    .update(tagTypes)
    .set({ hidden: input.hidden })
    .where(ownedType(input.userId, input.tagTypeId))
    .returning({ id: tagTypes.id });
  return row === undefined ? err("not_found") : ok(undefined);
}

/**
 * What deleting this type would cost (FR-5.3): how many tags disappear, and
 * how many pieces lose at least one.
 *
 * Counted from `tagsOfType`, the same predicate `deleteTagType` deletes by.
 * Both counts are `distinct`, and that is the whole difficulty: a plain
 * `count(*)` over the join would count *links*, so a piece carrying two of
 * this type's tags would be reported as two pieces, and `tagsRemoved` would
 * exclude a tag that sits on nothing. The preview would then be wrong in two
 * directions at once on the most ordinary data there is.
 *
 * One statement, and the `left join`s are what make the empty cases right: a
 * type with no tags reports `{ 0, 0 }` rather than no row at all, which is
 * the common case for three of the five shipped types.
 *
 * **Reduced fidelity, deliberately:** FR-5.3's confirmation says how many
 * items *and outfits* a deletion affects, and outfits do not exist until
 * plan 4. This returns the item half; plan 4 adds `outfitsAffected` to the
 * same shape, so the confirmation UI gains a number rather than a redesign
 * — the same treatment plan 2 gives FR-8.4's `affectedOutfits`.
 */
export async function previewDeleteTagType(input: {
  userId: string;
  tagTypeId: string;
}): Promise<Result<{ tagsRemoved: number; itemsAffected: number }, "not_found">> {
  if (!UUID.test(input.tagTypeId)) {
    return err("not_found");
  }

  const [row] = await db
    .select({
      tagsRemoved: sql<string>`count(distinct ${tags.id})`,
      itemsAffected: sql<string>`count(distinct ${itemTags.itemId})`,
    })
    .from(tagTypes)
    .leftJoin(tags, tagsOfType(input.userId, input.tagTypeId))
    .leftJoin(itemTags, eq(itemTags.tagId, tags.id))
    .where(ownedType(input.userId, input.tagTypeId))
    .groupBy(tagTypes.id);

  if (row === undefined) {
    return err("not_found");
  }
  return ok({
    tagsRemoved: Number(row.tagsRemoved),
    itemsAffected: Number(row.itemsAffected),
  });
}

/**
 * Removes a user-created type, its tags, and the links those tags have to
 * pieces — in one transaction, so the vocabulary is never half-deleted
 * (FR-5.3).
 *
 * A built-in is refused with `'builtin'` and `setTagTypeHidden` offered
 * instead (FR-5.4). Ownership is checked first and `'not_found'` wins, so the
 * `'builtin'` answer never tells a stranger that somebody else's row exists.
 *
 * The three deletes are written out rather than left to the schema's
 * `on delete cascade`, for two reasons: they delete exactly `tagsOfType`'s
 * set, which is what the preview counted, and the pieces themselves are
 * never in any of the statements — a reader can see that deleting a
 * dimension cannot reach a photograph.
 */
export async function deleteTagType(input: {
  userId: string;
  tagTypeId: string;
}): Promise<Result<void, "not_found" | "builtin">> {
  if (!UUID.test(input.tagTypeId)) {
    return err("not_found");
  }

  return db.transaction(async (tx) => {
    const [type] = await tx
      .select({ builtin: tagTypes.builtin })
      .from(tagTypes)
      .where(ownedType(input.userId, input.tagTypeId))
      // The row is read and then deleted, so it is locked for the gap:
      // without this a concurrent rename or re-rule could be lost, and a
      // concurrent delete would make the second caller's deletes no-ops
      // reported as success.
      .for("update");

    if (type === undefined) {
      return err("not_found");
    }
    if (type.builtin) {
      return err("builtin");
    }

    const scope = tagsOfType(input.userId, input.tagTypeId);
    const doomedTags = tx.select({ id: tags.id }).from(tags).where(scope);

    await tx.delete(itemTags).where(inArray(itemTags.tagId, doomedTags));
    await tx.delete(tags).where(scope);
    await tx
      .delete(tagTypes)
      .where(ownedType(input.userId, input.tagTypeId));

    return ok(undefined);
  });
}

/**
 * The account's types in display order, each with how many tags it holds
 * (FR-5.15, and FR-5.13's tagging screen).
 *
 * **One statement, whatever the vocabulary's size.** `tagCount` is an
 * aggregate over a `left join`, not a count per type: a count per type is an
 * N+1 whose cost grows with the number of types defined, which is precisely
 * what NFR-2.2 forbids ("the cost is in the number of matching items, not the
 * number of tag types defined"). It is also invisible — the returned numbers
 * are identical either way — so the suite asserts the statement count rather
 * than trusting a reading of this function.
 *
 * `count(tags.id)` rather than `count(*)`: on a type with no tags the join
 * still produces one null-extended row, which `count(*)` would report as a
 * tag. Three of the five shipped types start empty, so that is the usual
 * case and not an edge.
 *
 * Hidden types are omitted unless asked for (FR-5.4): the vocabulary screen
 * needs them to offer unhiding, the tagging and filter surfaces must not show
 * them.
 */
export async function listTagTypes(input: {
  userId: string;
  includeHidden?: boolean;
}): Promise<Array<TagType & { tagCount: number }>> {
  const owned = eq(tagTypes.userId, input.userId);
  const rows = await db
    .select({
      ...TYPE_COLUMNS,
      tagCount: sql<string>`count(${tags.id})`,
    })
    .from(tagTypes)
    // Scoped on both sides rather than on `tag_type_id` alone, per
    // CLAUDE.md's one-boundary rule: the count must not be able to include a
    // row this account does not own.
    .leftJoin(
      tags,
      and(eq(tags.tagTypeId, tagTypes.id), eq(tags.userId, input.userId)),
    )
    .where(
      input.includeHidden === true
        ? owned
        : and(owned, eq(tagTypes.hidden, false)),
    )
    .groupBy(tagTypes.id)
    // `position` is the user's order; `id` only breaks a tie, so that a list
    // whose positions collide (two types created in the same transaction)
    // still has one stable order rather than Postgres's heap order.
    .orderBy(asc(tagTypes.position), asc(tagTypes.id));

  return rows.map(({ tagCount, ...type }) => ({
    ...type,
    tagCount: Number(tagCount),
  }));
}
