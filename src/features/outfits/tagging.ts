import { and, asc, eq, ne, sql } from "drizzle-orm";

import { db } from "../../db";
import { outfitTags, outfits, tagTypes, tags } from "../../db/schema";
import { err, ok, type Result } from "../../shared/result";
import { isUuid } from "../../shared/uuid";
import type { TagOnItem } from "../items/tagging";

import { ownedOutfit } from "./manage";

/**
 * Putting the vocabulary onto an outfit, and taking it off again (FR-9.5,
 * FR-5.7, FR-5.8, FR-5.12).
 *
 * **The outfit mirror of `src/features/items/tagging.ts`, deliberately and
 * line for line.** One vocabulary with two call sites means the same rules
 * decided twice, and the rules drifting is the failure this file is shaped to
 * avoid: `'needs_replace'` rather than a silent swap, the per-type
 * declarations enforced on the write where they are structural and on the
 * read where they are display, ownership decided in exactly one place per
 * function, and a malformed id refused before any statement reaches a `uuid`
 * column. Where it differs from the item side, it differs for a stated
 * reason:
 *
 * - **`'type_not_for_outfits'` is a distinct refusal**, where the item side
 *   folds `applies_to_items` into its tag predicate and answers
 *   `'tag_not_found'`. The plan's signature asks for it, and the asymmetry
 *   earns its keep: FR-5.8 names Category as the dimension that should not
 *   clutter *outfit* tagging, so refusing a tag the user can see in the
 *   wardrobe's own editor is a rule to explain rather than a value to deny
 *   the existence of. It reveals nothing a stranger could use — the tag has
 *   already been proven to belong to this account before the rule is
 *   consulted, and a tag that is absent, or somebody else's, still answers
 *   `'tag_not_found'`.
 * - **The outfit's own refusal is `'not_found'`**, not `'outfit_not_found'`:
 *   that is the spelling every other function in `./manage.ts` uses.
 *
 * `applies_to_outfits` is enforced on the **write** as well as the read, for
 * `ownedTagWithRule`'s reason: accepting a tag from an items-only dimension
 * and filtering it out of the read would store a row no screen shows and no
 * user can remove, and Task 5's facet counts would then count an outfit by a
 * tag its own editor says it does not carry. `hidden` is enforced on the
 * **read only** — hiding is reversible and FR-5.4 promises the data survives
 * it, so a write into a hidden type must still land and reappear.
 *
 * **The vocabulary is shared by id, which is what makes rename, delete and
 * merge work here for free.** `outfit_tags` holds a tag's id, so plan 2's
 * `updateTag` renames it on every outfit at once, and
 * `outfit_tags.tag_id`'s `on delete cascade` takes the link with the tag.
 * Both are asserted in this task's tests rather than assumed: Task 1 could
 * not discriminate that foreign key, because nothing it wrote deletes a tag.
 * `mergeTags` needed a fix to keep the same promise — see its own note.
 */

/** `where outfits.id = … and outfits.user_id = …`, locked. */
async function lockOwnedOutfit(
  tx: Pick<typeof db, "select">,
  userId: string,
  outfitId: string,
): Promise<string | undefined> {
  const [row] = await tx
    .select({ id: outfits.id })
    .from(outfits)
    .where(ownedOutfit(userId, outfitId))
    .for("update");
  return row?.id;
}

/**
 * The tag and the two things its type declares that matter here, or
 * `undefined` if this account owns no tag with this id.
 *
 * Both tables are scoped by `userId` rather than merely joined, per
 * CLAUDE.md's one-boundary rule: a tag whose type belongs to somebody else is
 * not a tag this account may use, and the answer must be the same
 * `'tag_not_found'` as for a tag that does not exist.
 *
 * `appliesToOutfits` is **returned rather than filtered on**, which is the
 * one place this diverges from `ownedTagWithRule` — the caller needs to tell
 * "no such tag" from "that dimension is not for outfits", and a predicate
 * that excluded the row would collapse the two.
 */
async function ownedTagWithRules(
  tx: Pick<typeof db, "select">,
  userId: string,
  tagId: string,
): Promise<
  { tagTypeId: string; multiValue: boolean; appliesToOutfits: boolean } | undefined
> {
  const [row] = await tx
    .select({
      tagTypeId: tags.tagTypeId,
      multiValue: tagTypes.multiValue,
      appliesToOutfits: tagTypes.appliesToOutfits,
    })
    .from(tags)
    .innerJoin(
      tagTypes,
      and(eq(tagTypes.id, tags.tagTypeId), eq(tagTypes.userId, userId)),
    )
    .where(and(eq(tags.id, tagId), eq(tags.userId, userId)));
  return row;
}

export type AddOutfitTagError =
  | "not_found"
  | "tag_not_found"
  | "type_not_for_outfits"
  | "needs_replace";

/**
 * Puts one tag on one outfit (FR-9.5).
 *
 * **Idempotent**: the pair is the primary key of `outfit_tags`, so a second
 * add is `on conflict do nothing` rather than a select-then-insert — no
 * window for two callers to race and no second statement to disagree with the
 * first.
 *
 * **`'needs_replace'` is decided from the outfit, not from the input**: the
 * type is one-value *and* the outfit already carries a tag of that type other
 * than this one. "Other than this one" is what keeps a repeated add
 * idempotent — re-adding the Occasion that is already there adds nothing, so
 * there is nothing to refuse. The refusal names `replaceOutfitTag`, which is
 * the explicit "make it this instead"; swapping silently here is what FR-6.6
 * and NFR-5.8 both forbid.
 *
 * The lock on the outfit row is what makes the one-value rule an invariant
 * rather than a hope, for the reason `lockOwnedItem` records: two concurrent
 * adds into a one-value type would each see zero and both land, leaving the
 * state FR-5.7 forbids, created by the function whose job is to prevent it.
 */
export async function addOutfitTag(input: {
  userId: string;
  outfitId: string;
  tagId: string;
}): Promise<Result<void, AddOutfitTagError>> {
  if (!isUuid(input.outfitId)) {
    return err("not_found");
  }
  if (!isUuid(input.tagId)) {
    return err("tag_not_found");
  }

  return db.transaction(async (tx) => {
    if ((await lockOwnedOutfit(tx, input.userId, input.outfitId)) === undefined) {
      return err("not_found");
    }

    const tag = await ownedTagWithRules(tx, input.userId, input.tagId);
    if (tag === undefined) {
      return err("tag_not_found");
    }
    if (!tag.appliesToOutfits) {
      return err("type_not_for_outfits");
    }

    if (!tag.multiValue) {
      const [occupied] = await tx
        .select({ tagId: outfitTags.tagId })
        .from(outfitTags)
        .innerJoin(
          tags,
          and(eq(tags.id, outfitTags.tagId), eq(tags.userId, input.userId)),
        )
        .where(
          and(
            eq(outfitTags.outfitId, input.outfitId),
            eq(tags.tagTypeId, tag.tagTypeId),
            ne(outfitTags.tagId, input.tagId),
          ),
        )
        .limit(1);

      if (occupied !== undefined) {
        return err("needs_replace");
      }
    }

    await tx
      .insert(outfitTags)
      .values({ outfitId: input.outfitId, tagId: input.tagId })
      .onConflictDoNothing();

    return ok(undefined);
  });
}

export type ReplaceOutfitTagError =
  | "not_found"
  | "tag_not_found"
  | "type_not_for_outfits";

/**
 * Sets what this outfit holds in one dimension to **exactly** the given tag —
 * or, for `tagId: null`, to nothing (FR-5.7, FR-9.5).
 *
 * The only function here that may remove a tag the caller did not name, and
 * that is the point: it is the explicit answer to every `'needs_replace'`.
 * `tagId: null` is how the user clears their only Occasion, which no sequence
 * of adds could express.
 *
 * **Defined as "set to exactly one" for every type, not only one-value
 * types**, exactly as `replaceItemTag` is: on a several-value Style it
 * collapses three values to one, which is a coherent thing for a tagging
 * sheet to ask, and it is the only way out of the state a type narrowed from
 * several values to one leaves behind (plan 2 Task 2 deliberately does not
 * cull the pairs that already exist, because deleting somebody's tags because
 * they changed a setting is data loss nobody asked for).
 *
 * A `tagTypeId` this account does not own is `'tag_not_found'`, and so is a
 * tag that lives in a different type: the caller named a (type, tag) pair and
 * the pair is what is wrong. A type that exists and is this account's but
 * does not apply to outfits is `'type_not_for_outfits'` — the rule, named,
 * for the dimension the user can see in the wardrobe's own editor.
 */
export async function replaceOutfitTag(input: {
  userId: string;
  outfitId: string;
  tagTypeId: string;
  tagId: string | null;
}): Promise<Result<void, ReplaceOutfitTagError>> {
  if (!isUuid(input.outfitId)) {
    return err("not_found");
  }
  if (!isUuid(input.tagTypeId)) {
    return err("tag_not_found");
  }
  if (input.tagId !== null && !isUuid(input.tagId)) {
    return err("tag_not_found");
  }

  return db.transaction(async (tx) => {
    if ((await lockOwnedOutfit(tx, input.userId, input.outfitId)) === undefined) {
      return err("not_found");
    }

    const [type] = await tx
      .select({ appliesToOutfits: tagTypes.appliesToOutfits })
      .from(tagTypes)
      .where(
        and(
          eq(tagTypes.id, input.tagTypeId),
          eq(tagTypes.userId, input.userId),
        ),
      );
    if (type === undefined) {
      return err("tag_not_found");
    }
    if (!type.appliesToOutfits) {
      return err("type_not_for_outfits");
    }

    if (input.tagId !== null) {
      const tag = await ownedTagWithRules(tx, input.userId, input.tagId);
      // A tag that exists but lives in another dimension is the same answer
      // as one that does not exist. Its own type's `applies_to_outfits` is
      // not consulted separately: the ids match, so it is the type already
      // checked above.
      if (tag === undefined || tag.tagTypeId !== input.tagTypeId) {
        return err("tag_not_found");
      }
    }

    // Everything of this type currently on the outfit, gone — including the
    // tag about to be written, so the insert below never meets a conflict.
    await tx.execute(
      sql`delete from ${outfitTags}
          where outfit_id = ${input.outfitId}::uuid
            and tag_id in (
              select ${tags.id} from ${tags}
              where ${tags.tagTypeId} = ${input.tagTypeId}::uuid
                and ${tags.userId} = ${input.userId}::uuid
            )`,
    );

    if (input.tagId !== null) {
      await tx
        .insert(outfitTags)
        .values({ outfitId: input.outfitId, tagId: input.tagId });
    }

    return ok(undefined);
  });
}

/**
 * Takes one tag off one outfit (FR-9.5). The tag itself, every other outfit
 * carrying it and every piece carrying it are untouched — that is
 * `deleteTag`'s job, which is a different confirmation with a different cost.
 *
 * One statement, a `delete … using outfits`, so ownership is part of the
 * delete rather than a read before it: there is no window in which the outfit
 * stops being this account's between the check and the write, and
 * `'not_found'` covers a stranger's outfit, an outfit that does not exist and
 * a tag the outfit never carried without distinguishing them.
 *
 * Raw SQL for `removeItemTag`'s reason: Drizzle's builder cannot express
 * `delete … using`, and the alternative — a correlated `exists` inside a
 * single-table delete — renders its column references **unqualified**, so
 * `where "user_id" = "id"` compiles, runs, and silently matches the wrong
 * table. That cost plan 4 Task 2's predecessor an entire cap check. The
 * explicit aliases here mean the rendered SQL says what it means.
 */
export async function removeOutfitTag(input: {
  userId: string;
  outfitId: string;
  tagId: string;
}): Promise<Result<void, "not_found">> {
  if (!isUuid(input.outfitId) || !isUuid(input.tagId)) {
    return err("not_found");
  }

  const deleted = await db.execute(
    sql`delete from ${outfitTags} as ot
        using ${outfits} as o
        where ot.outfit_id = o.id
          and ot.tag_id = ${input.tagId}::uuid
          and o.id = ${input.outfitId}::uuid
          and o.user_id = ${input.userId}::uuid
        returning ot.tag_id`,
  );

  return deleted.rows.length === 0 ? err("not_found") : ok(undefined);
}

/**
 * Everything on one outfit, grouped by dimension (FR-9.5).
 *
 * **Keyed by tag type id, and every visible type that applies to outfits is a
 * key** — including the ones this outfit has nothing in, whose value is an
 * empty array. The tagging sheet shows an empty Occasion group so the user
 * can see the dimension exists and fill it; a response that omitted it would
 * make the screen fetch the vocabulary separately and compute the union
 * itself, which is the second way to read the vocabulary CLAUDE.md forbids.
 *
 * **One statement, whatever the vocabulary's size** (NFR-2.2) — the suite
 * counts the statements rather than trusting a reading of this function, the
 * device `listItemTags`, `listTagTypes` and `listTags` are all pinned with.
 * The shape, and why each join is the kind it is, is `listItemTags`': the
 * owned `outfits` row drives, so ownership is decided once and `'not_found'`
 * is answerable; `tag_types` is a `left join` so an account that has hidden
 * every type gets `{}` for its own outfit rather than `'not_found'`; and the
 * tags are a `left join` onto a **joined pair** (`outfit_tags ⋈ tags`), so a
 * type with nothing on this outfit yields one null-extended row and becomes
 * an empty group instead of multiplying the type rows by every link.
 *
 * Hidden types and types that do not apply to outfits are omitted (FR-5.4,
 * FR-5.8). Order is total and deliberate: types by `position` then `id`, the
 * same order `listTagTypes` uses, and tags within a type by `position`, then
 * `lower(name)`, then `id` — every key earns its place, because every
 * user-created tag takes the same default `position` and every seeded row is
 * written in one transaction where `created_at` is identical to the
 * microsecond, so ties are the normal case rather than an edge.
 */
export async function listOutfitTags(input: {
  userId: string;
  outfitId: string;
}): Promise<Result<Record<string, TagOnItem[]>, "not_found">> {
  if (!isUuid(input.outfitId)) {
    return err("not_found");
  }

  const tagged = db
    .select({
      outfitId: outfitTags.outfitId,
      source: outfitTags.source,
      id: tags.id,
      userId: tags.userId,
      tagTypeId: tags.tagTypeId,
      name: tags.name,
      description: tags.description,
      position: tags.position,
    })
    .from(outfitTags)
    .innerJoin(tags, eq(tags.id, outfitTags.tagId))
    .as("tagged");

  const rows = await db
    .select({
      typeId: tagTypes.id,
      typeName: tagTypes.name,
      tagId: tagged.id,
      tagUserId: tagged.userId,
      tagTypeId: tagged.tagTypeId,
      tagName: tagged.name,
      description: tagged.description,
      source: tagged.source,
    })
    .from(outfits)
    .leftJoin(
      tagTypes,
      and(
        eq(tagTypes.userId, outfits.userId),
        eq(tagTypes.hidden, false),
        eq(tagTypes.appliesToOutfits, true),
      ),
    )
    .leftJoin(
      tagged,
      and(
        eq(tagged.tagTypeId, tagTypes.id),
        eq(tagged.outfitId, outfits.id),
        eq(tagged.userId, outfits.userId),
      ),
    )
    .where(ownedOutfit(input.userId, input.outfitId))
    .orderBy(
      asc(tagTypes.position),
      asc(tagTypes.id),
      asc(tagged.position),
      asc(sql`lower(${tagged.name})`),
      asc(tagged.id),
    );

  if (rows.length === 0) {
    return err("not_found");
  }

  const grouped: Record<string, TagOnItem[]> = {};
  for (const row of rows) {
    // The one null-extended row an account with no visible outfit type
    // produces.
    if (row.typeId === null || row.typeName === null) {
      continue;
    }
    const group = (grouped[row.typeId] ??= []);
    if (
      row.tagId === null ||
      row.tagUserId === null ||
      row.tagTypeId === null ||
      row.tagName === null ||
      row.source === null
    ) {
      continue;
    }
    group.push({
      id: row.tagId,
      userId: row.tagUserId,
      tagTypeId: row.tagTypeId,
      name: row.tagName,
      description: row.description,
      typeName: row.typeName,
      source: row.source,
    });
  }

  return ok(grouped);
}
