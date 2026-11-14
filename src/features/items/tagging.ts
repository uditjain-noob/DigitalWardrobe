import { and, asc, eq, ne, sql } from "drizzle-orm";

import { db } from "../../db";
import { itemTags, items, tagTypes, tags } from "../../db/schema";
import { err, ok, type Result } from "../../shared/result";
import { isUuid } from "../../shared/uuid";
import type { ItemTagSource, Tag } from "../vocabulary/types";

/**
 * Putting the vocabulary onto a piece, and taking it off again (FR-5.7,
 * FR-5.13, FR-5.14, FR-6.x).
 *
 * Four functions, and the whole file turns on one rule:
 *
 * **A one-value type holds at most one tag, and a second `addItemTag` is
 * refused with `'needs_replace'` rather than silently swapping** (FR-5.7).
 * The user asked to *add* something; quietly removing the Category they set
 * in order to honour that is the app deciding something it was not asked to
 * decide, and it is the failure FR-6.6 and NFR-5.8 both name. `replaceItemTag`
 * is the explicit way to say "make it this instead", and every refusal names
 * it.
 *
 * **The awkward state, which is reachable today.** Task 2 deliberately lets a
 * type be narrowed from several values to one *without* culling the pairs that
 * already exist — deleting somebody's tags because they changed a setting is
 * data loss nobody asked for. So a one-value type can legitimately already
 * hold two tags on a piece, and each function has to answer for it:
 *
 * | | a one-value type already holding two |
 * |---|---|
 * | `addItemTag` | `'needs_replace'` — including for a tag already there, because the piece has a choice outstanding and an `ok` would say it does not |
 * | `replaceItemTag` | collapses to **exactly one** (or to none for `tagId: null`). This is the escape hatch out of the inherited state |
 * | `removeItemTag` | removes the one named link, which is the other way out |
 * | `listItemTags` | returns **both**, because they are really there and a screen that hid one would be lying about the piece |
 *
 * Ownership is decided in exactly one place per function, by `userId`, so a
 * stranger's piece and a piece that never existed take the same path and give
 * the same answer (NFR-4.3). A malformed id is checked before any statement:
 * `uuid` columns raise SQLSTATE 22P02 on one, which escapes a route as a 500
 * rather than as the `not_found` every other miss produces — see
 * `src/shared/uuid.ts`.
 *
 * The two type declarations FR-5.8 and FR-5.4 define are honoured in
 * deliberately different places. **`applies_to_items` is enforced on the
 * write as well as the read** (`ownedTagWithRule`): accepting a tag from an
 * outfit-only dimension and then filtering it out of the read would store a
 * row no screen shows and no user can remove. **`hidden` is enforced on the
 * read only**: hiding is reversible and FR-5.4 promises the data survives it,
 * so a write into a hidden type must still land and reappear when the type
 * comes back.
 */

/** A tag as it sits on a piece (FR-5.13, FR-5.14). */
export type TagOnItem = Tag & {
  tagTypeId: string;
  typeName: string;
  source: ItemTagSource;
};

/** `where items.id = … and items.user_id = …`, the one ownership boundary. */
function ownedItem(userId: string, itemId: string) {
  return and(eq(items.id, itemId), eq(items.userId, userId));
}

/**
 * The piece, locked, or `undefined` if this account does not own one with
 * this id.
 *
 * **The lock is what makes the one-value rule an invariant rather than a
 * hope.** `addItemTag` and `replaceItemTag` both read the type's existing
 * tags and then write, and two concurrent adds into a one-value type would
 * otherwise each see zero and both land — leaving the state FR-5.7 forbids,
 * created by the two functions whose job is to prevent it. Taking
 * `for update` on the *piece* serialises every write to that piece's tags:
 * an `insert into item_tags` takes `for key share` on its parent `items` row
 * (measured on this project at plan 2 Task 9, HARDENING H12), which conflicts
 * with `for update`, so the second caller waits for the first to commit and
 * then sees its row.
 *
 * It costs one row lock per tag edit, held for the two or three statements of
 * one request.
 */
async function lockOwnedItem(
  tx: Pick<typeof db, "select">,
  userId: string,
  itemId: string,
): Promise<string | undefined> {
  const [row] = await tx
    .select({ id: items.id })
    .from(items)
    .where(ownedItem(userId, itemId))
    .for("update");
  return row?.id;
}

/**
 * The tag, with the two rules its type declares that matter here.
 *
 * Both tables are scoped by `userId` — not merely joined on
 * `tags.tag_type_id` — per CLAUDE.md's one-boundary rule: a tag whose type
 * row belongs to somebody else is not a tag this account may use, and the
 * answer must be the same `'tag_not_found'` as for a tag that does not exist.
 *
 * **`applies_to_items` is part of the predicate, so a tag from an
 * outfit-only dimension cannot be written onto a piece at all** (FR-5.8).
 * The alternative — accept the write and let `listItemTags` filter the type
 * out — stores a row no screen can show and no user can remove, and plan 2
 * Task 6's filter query would then count pieces by a tag the piece's own
 * editor says it does not carry. The write and the read honour the same
 * declaration.
 *
 * `hidden` is deliberately *not* part of it, and the asymmetry is the point:
 * hiding is a reversible display choice over data FR-5.4 promises to keep,
 * so a write into a hidden type must still land and reappear when the type is
 * unhidden. `applies_to_items` is a statement about where the dimension
 * belongs at all.
 */
async function ownedTagWithRule(
  tx: Pick<typeof db, "select">,
  userId: string,
  tagId: string,
): Promise<{ tagTypeId: string; multiValue: boolean } | undefined> {
  const [row] = await tx
    .select({ tagTypeId: tags.tagTypeId, multiValue: tagTypes.multiValue })
    .from(tags)
    .innerJoin(
      tagTypes,
      and(
        eq(tagTypes.id, tags.tagTypeId),
        eq(tagTypes.userId, userId),
        eq(tagTypes.appliesToItems, true),
      ),
    )
    .where(and(eq(tags.id, tagId), eq(tags.userId, userId)));
  return row;
}

export type AddItemTagInput = {
  userId: string;
  itemId: string;
  tagId: string;
  source?: ItemTagSource;
};

export type AddItemTagError =
  | "item_not_found"
  | "tag_not_found"
  | "needs_replace";

/**
 * Puts one tag on one piece (FR-5.13).
 *
 * **Idempotent for a several-value type**: the pair is the primary key of
 * `item_tags`, so a second add is `on conflict do nothing` rather than a
 * select-then-insert. There is no window for two callers to race, and no
 * second statement that can disagree with the first.
 *
 * `on conflict do nothing` rather than `do update set source` deliberately:
 * re-adding a tag the user set, as autofill, must not relabel it `'auto'`
 * (FR-6.6 — autofill never overwrites what the user set). The opposite
 * direction — the user confirming an autofilled tag, which arguably should
 * promote `'auto'` to `'user'` — is plan 3's review screen to decide, and it
 * is recorded in this task's report rather than guessed at here.
 *
 * **`'needs_replace'` is decided from the piece, not from the input**: the
 * type is one-value *and* the piece already carries a tag of that type other
 * than this one. "Other than this one" is what keeps a repeated add
 * idempotent on a one-value type — re-adding the Category that is already
 * there adds nothing, so there is nothing to refuse. The exception is the
 * inherited two-tag state: the piece then carries another tag of the type
 * whichever of the two is re-added, so every add is refused until a replace
 * resolves it. That is the intended reading — the choice is outstanding, and
 * an `ok` would report that it is not.
 */
export async function addItemTag(
  input: AddItemTagInput,
): Promise<Result<void, AddItemTagError>> {
  if (!isUuid(input.itemId)) {
    return err("item_not_found");
  }
  if (!isUuid(input.tagId)) {
    return err("tag_not_found");
  }

  return db.transaction(async (tx) => {
    if ((await lockOwnedItem(tx, input.userId, input.itemId)) === undefined) {
      return err("item_not_found");
    }

    const tag = await ownedTagWithRule(tx, input.userId, input.tagId);
    if (tag === undefined) {
      return err("tag_not_found");
    }

    if (!tag.multiValue) {
      const [occupied] = await tx
        .select({ tagId: itemTags.tagId })
        .from(itemTags)
        .innerJoin(
          tags,
          and(eq(tags.id, itemTags.tagId), eq(tags.userId, input.userId)),
        )
        .where(
          and(
            eq(itemTags.itemId, input.itemId),
            eq(tags.tagTypeId, tag.tagTypeId),
            ne(itemTags.tagId, input.tagId),
          ),
        )
        .limit(1);

      if (occupied !== undefined) {
        return err("needs_replace");
      }
    }

    await tx
      .insert(itemTags)
      .values({
        itemId: input.itemId,
        tagId: input.tagId,
        source: input.source ?? "user",
      })
      .onConflictDoNothing();

    return ok(undefined);
  });
}

export type ReplaceItemTagInput = {
  userId: string;
  itemId: string;
  tagTypeId: string;
  tagId: string | null;
};

export type ReplaceItemTagError = "item_not_found" | "tag_not_found";

/**
 * Sets what this piece holds in one dimension to **exactly** the given tag —
 * or, for `tagId: null`, to nothing (FR-5.7, FR-5.13).
 *
 * This is the only function that may remove a tag the caller did not name,
 * and that is the point: it is the explicit "make it this instead" that every
 * `'needs_replace'` asks for. `tagId: null` is how the user clears their only
 * Category, which no sequence of adds and this function with a tag could
 * express.
 *
 * **Defined as "set to exactly one" for every type, not only one-value
 * types.** On a several-value Colour it collapses three colours to one, which
 * is a coherent thing for an editing screen to ask for, and on the inherited
 * two-tags-in-a-one-value-type state it is the escape hatch — the state
 * cannot be resolved by adding, because adding is exactly what is refused.
 *
 * `tagTypeId` naming a type this account does not own answers
 * `'tag_not_found'`, and so does a tag that lives in a different type. The
 * signature has no `'type_not_found'`, and inventing one here would make the
 * tag side of this call distinguishable from the type side for no caller's
 * benefit; both are "the value you named is not available", and neither
 * confirms whether somebody else's row exists.
 *
 * `hidden` is not consulted. Hiding a type preserves its data (FR-5.4), and a
 * write that refused on it would make unhiding unable to restore what was
 * there; the *read* is what honours it.
 */
export async function replaceItemTag(
  input: ReplaceItemTagInput,
): Promise<Result<void, ReplaceItemTagError>> {
  if (!isUuid(input.itemId)) {
    return err("item_not_found");
  }
  if (!isUuid(input.tagTypeId)) {
    return err("tag_not_found");
  }
  if (input.tagId !== null && !isUuid(input.tagId)) {
    return err("tag_not_found");
  }

  return db.transaction(async (tx) => {
    if ((await lockOwnedItem(tx, input.userId, input.itemId)) === undefined) {
      return err("item_not_found");
    }

    const [type] = await tx
      .select({ id: tagTypes.id })
      .from(tagTypes)
      .where(
        and(
          eq(tagTypes.id, input.tagTypeId),
          eq(tagTypes.userId, input.userId),
          // The same declaration `ownedTagWithRule` reads, for the same
          // reason: a dimension that does not apply to items has nothing to
          // set or clear on one (FR-5.8).
          eq(tagTypes.appliesToItems, true),
        ),
      );
    if (type === undefined) {
      return err("tag_not_found");
    }

    if (input.tagId !== null) {
      const tag = await ownedTagWithRule(tx, input.userId, input.tagId);
      // A tag that exists but lives in another dimension is the same answer
      // as one that does not exist: the caller named a (type, tag) pair, and
      // the pair is what is wrong.
      if (tag === undefined || tag.tagTypeId !== input.tagTypeId) {
        return err("tag_not_found");
      }
    }

    // Everything of this type currently on the piece, gone — including the
    // tag about to be written, so the insert below never meets a conflict and
    // `source` is the one this call asked for rather than whatever was there.
    await tx.execute(
      sql`delete from ${itemTags}
          where item_id = ${input.itemId}::uuid
            and tag_id in (
              select ${tags.id} from ${tags}
              where ${tags.tagTypeId} = ${input.tagTypeId}::uuid
                and ${tags.userId} = ${input.userId}::uuid
            )`,
    );

    if (input.tagId !== null) {
      await tx.insert(itemTags).values({
        itemId: input.itemId,
        tagId: input.tagId,
        source: "user",
      });
    }

    return ok(undefined);
  });
}

/**
 * Takes one tag off one piece (FR-5.13). The tag itself, and every other
 * piece carrying it, are untouched — that is `deleteTag`'s job, which is a
 * different confirmation with a different cost.
 *
 * One statement, a `delete … using items`, so ownership is part of the delete
 * rather than a read before it: there is no window in which the piece stops
 * being this account's between the check and the write, and `not_found`
 * covers a stranger's piece, a piece that does not exist and a tag the piece
 * never carried without distinguishing them.
 *
 * Written as raw SQL because Drizzle's builder cannot express
 * `delete … using`, and the alternative — a correlated `exists` inside a
 * single-table delete — is the shape that cost Task 2 an entire cap check:
 * inside a single-table statement Drizzle renders column references
 * **unqualified**, so `where "user_id" = "id"` compiled, ran, and silently
 * matched the wrong table. Explicit aliases here mean the rendered SQL says
 * what it means. (Verified by printing it.)
 *
 * The tag's own `user_id` is not in the statement, and does not need to be:
 * every writer of `item_tags` above checks both sides, so a link on a piece
 * this account owns carries a tag it owns.
 */
export async function removeItemTag(input: {
  userId: string;
  itemId: string;
  tagId: string;
}): Promise<Result<void, "not_found">> {
  if (!isUuid(input.itemId) || !isUuid(input.tagId)) {
    return err("not_found");
  }

  const deleted = await db.execute(
    sql`delete from ${itemTags} as it
        using ${items} as i
        where it.item_id = i.id
          and it.tag_id = ${input.tagId}::uuid
          and i.id = ${input.itemId}::uuid
          and i.user_id = ${input.userId}::uuid
        returning it.tag_id`,
  );

  return deleted.rows.length === 0 ? err("not_found") : ok(undefined);
}

/**
 * Everything on one piece, grouped by dimension (FR-5.13, FR-5.14).
 *
 * **Keyed by tag type id, and every visible type that applies to items is a
 * key** — including the ones the piece has no tags in, whose value is an
 * empty array. The editing screen shows an empty Season group so the user can
 * see the dimension exists and fill it; a response that omitted it would make
 * the screen have to fetch the vocabulary separately and decide the union
 * itself.
 *
 * **One statement, whatever the vocabulary's size.** NFR-2.2's rule is that
 * the cost is in the matching rows, not in the number of tag types defined,
 * and a query per type returns *identical values* — so the suite counts the
 * statements rather than trusting a reading of this function, the same device
 * `listTagTypes` and `listTags` are pinned with.
 *
 * The shape of that one statement, and why each join is the kind it is:
 *
 * - `items` is the **driving** table, scoped by `ownedItem`, so ownership is
 *   decided once. It is also what makes `'item_not_found'` answerable: no row
 *   at all means no such piece for this account.
 * - `tag_types` is a `left join`, not an inner one. An account that has
 *   hidden every type must still get `{}` for a piece it owns rather than
 *   `'item_not_found'` — with an inner join the two are indistinguishable,
 *   and the answer would be that the user's own piece does not exist.
 * - the tags are a `left join` onto a **joined pair** (`item_tags ⋈ tags`),
 *   so a type with nothing on this piece yields one null-extended row and
 *   becomes an empty group. Joining `item_tags` and `tags` separately would
 *   multiply the type rows by every link on the piece and leave the filtering
 *   to application code.
 *
 * Hidden types and types that do not apply to items are omitted (FR-5.4,
 * FR-5.8). Order is total and deliberate: types by `position` then `id`, the
 * same order `listTagTypes` uses, and tags within a type by `position`, then
 * `lower(name)`, then `id`.
 *
 * Every one of those keys earns its place, and `position` is the one that is
 * easy to think is redundant. It is not: every user-created tag takes the
 * same default, and every type seeded for an account is written in one
 * transaction, where `created_at` is the *transaction* timestamp and
 * therefore identical to the microsecond. So ties are the normal case rather
 * than an edge, and behind a tie there is only the `id` — a random uuid.
 * Measured rather than reasoned: with the `lower(name)` key removed, a test
 * written against randomly generated ids detected it on only **two runs out
 * of three**, so the two ordering tests now pin the ids they depend on and
 * fail 3 of 3. This project has now shipped four assertions of that shape.
 */
export async function listItemTags(input: {
  userId: string;
  itemId: string;
}): Promise<Result<Record<string, TagOnItem[]>, "item_not_found">> {
  if (!isUuid(input.itemId)) {
    return err("item_not_found");
  }

  const tagged = db
    .select({
      itemId: itemTags.itemId,
      source: itemTags.source,
      id: tags.id,
      userId: tags.userId,
      tagTypeId: tags.tagTypeId,
      name: tags.name,
      description: tags.description,
      position: tags.position,
    })
    .from(itemTags)
    .innerJoin(tags, eq(tags.id, itemTags.tagId))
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
    .from(items)
    .leftJoin(
      tagTypes,
      and(
        eq(tagTypes.userId, items.userId),
        eq(tagTypes.hidden, false),
        eq(tagTypes.appliesToItems, true),
      ),
    )
    .leftJoin(
      tagged,
      and(
        eq(tagged.tagTypeId, tagTypes.id),
        eq(tagged.itemId, items.id),
        eq(tagged.userId, items.userId),
      ),
    )
    .where(ownedItem(input.userId, input.itemId))
    .orderBy(
      asc(tagTypes.position),
      asc(tagTypes.id),
      asc(tagged.position),
      asc(sql`lower(${tagged.name})`),
      asc(tagged.id),
    );

  if (rows.length === 0) {
    return err("item_not_found");
  }

  const grouped: Record<string, TagOnItem[]> = {};
  for (const row of rows) {
    // The one null-extended row an account with no visible type produces.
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
