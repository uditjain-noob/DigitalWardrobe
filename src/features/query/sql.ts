import { and, asc, desc, eq, sql, type SQL } from "drizzle-orm";

import { db } from "../../db";
import { itemTags, items, photos, tagTypes, tags } from "../../db/schema";
import { isUuid } from "../../shared/uuid";
import {
  ISO_CREATED_AT,
  itemSummaryColumns,
  type ItemsPage,
  MAX_PAGE_SIZE,
  NOT_ARCHIVED,
  toItemSummary,
} from "../items/list";
import {
  type FacetQuery,
  type ItemQuery,
  itemConditions,
  searchCondition,
  type Sort,
  type TagFilter,
  tagFilterCondition,
} from "./filters";

/**
 * The three reads every filtering surface in plans 2 and 4 goes through.
 *
 * | | |
 * |---|---|
 * | `queryItems` | one page of the wardrobe under a filter set, plus how many match |
 * | `facetCounts` | per tag, how many pieces it would still reach **given the other filters** — what makes a filter sheet honest about what is left |
 * | `relaxCounts` | per applied filter, how many pieces dropping *just that one* would give — the "nothing matches, here is the way out" screen |
 *
 * The rule they share lives in `./filters.ts`; this file is the SQL around
 * it: the summary projection, the four sorts and their cursors, and the two
 * aggregates.
 *
 * `queryItems` with no filters **is** the wardrobe grid (FR-7.1). There is
 * deliberately no second function for that case: plan 1's `listItems` was
 * replaced by this one rather than left beside it, because two list paths is
 * how the grid and the filtered view come to disagree about what the
 * wardrobe contains — one level up from the page-versus-total drift Task 9
 * had to fix.
 */

/**
 * The cursor's timestamp half, formatted by Postgres rather than by the
 * driver.
 *
 * `to_char` rather than `::text` so the string does not depend on the
 * session's `DateStyle` or `TimeZone`, and `.US` so all six digits survive —
 * `created_at` is microsecond-precision. Reading the column as a JS `Date`
 * instead would silently round it to a millisecond, and a cursor built from
 * the rounded value stops excluding the row it was taken from: measured
 * against this Postgres, `('…10:00:00.123456+00', id) < ('…10:00:00.123+00',
 * id)` is false, so that row comes back on the next page. The payload's own
 * `createdAt` may round — it is only displayed — but the cursor may not.
 *
 * It is `ISO_CREATED_AT` rather than a second spelling of it because Task 7's
 * `searchItems` and `listBands` need the identical expression for a different
 * reason (a raw `db.execute` never reaches drizzle's `Date` mapper), and two
 * copies of a format string is how one of them loses its microseconds.
 */
const CURSOR_TIMESTAMP = ISO_CREATED_AT;

/** The shape `CURSOR_TIMESTAMP` emits, checked before it reaches Postgres. */
const CURSOR_TIMESTAMP_SHAPE =
  /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{6}Z$/;

/**
 * The name sort's key (FR-7.9).
 *
 * `lower(…)` because a wardrobe sorted by name must not put every
 * capitalised name before every lowercase one, and `coalesce(…, '')` because
 * a piece with no name still has to have a place in the order — it takes the
 * empty string, so unnamed pieces lead ascending and trail descending.
 *
 * **It sorts on `items.name`, not on `displayName`** — so a wardrobe of
 * unnamed pieces sorts by name as one undifferentiated block, in id order,
 * even though the grid now labels every tagged one of them (FR-2.5). Task 5
 * put the derivation in this statement's *select list*, so sorting on it is
 * no longer the "deriving the name twice, in two languages" this comment used
 * to rule out: it would be `order by coalesce(<the category subquery>, …)`,
 * one more sort key over two correlated subqueries, and a cursor built from
 * a value that changes when the user retags a piece. Recorded in HARDENING
 * rather than done here, because what the name sort should do with a derived
 * name is a question for the Sorting screen (plan 2 Task 13) and not for this
 * expression.
 *
 * The cursor compares against this same expression, so the comparison and
 * the `order by` share one collation — two spellings here would page wrongly
 * under any non-C collation and look like a flaky cursor.
 */
const NAME_KEY = sql<string>`lower(coalesce(${items.name}, ''))`;

type SortPlan = {
  /** The cursor's key half, as Postgres formats it. */
  key: SQL<string>;
  orderBy: SQL[];
  /** The row-value comparison that excludes everything up to the cursor. */
  after: (key: string, id: string) => SQL;
  /** Rejects a key half this sort could not have issued. */
  validKey: (key: string) => boolean;
};

/**
 * One plan per sort, and **each one needs its own correct cursor** — three
 * hazards, all of them already paid for by plan 1 Task 13:
 *
 * - **never an `offset`.** An offset addresses a position in a result set,
 *   so an insert between two page reads shifts every later row down one: the
 *   row at the boundary comes back twice and, over a full walk, one row is
 *   never returned at all. A cursor addresses a *row*.
 * - **the id is in the comparison.** `created_at` is not unique and not by
 *   accident: `defaultNow()` is the *transaction* timestamp, so every row
 *   written by one bulk insert carries the identical value. A tied block
 *   without a tiebreak repeats forever. Names tie for the more ordinary
 *   reason that two pieces can be called the same thing.
 * - **both halves of the comparison move together.** A row-value comparison
 *   applies exactly the lexicographic order the `order by` does, which is
 *   also why both keys descend together or ascend together: a mixed
 *   ordering (`created_at desc, id asc`) cannot be served by any single
 *   index in either direction.
 */
const SORT_PLANS: Record<Sort, SortPlan> = {
  newest: {
    key: CURSOR_TIMESTAMP,
    orderBy: [desc(items.createdAt), desc(items.id)],
    after: (key, id) =>
      sql`(${items.createdAt}, ${items.id}) < (${key}::timestamptz, ${id}::uuid)`,
    validKey: (key) => CURSOR_TIMESTAMP_SHAPE.test(key),
  },
  oldest: {
    key: CURSOR_TIMESTAMP,
    orderBy: [asc(items.createdAt), asc(items.id)],
    after: (key, id) =>
      sql`(${items.createdAt}, ${items.id}) > (${key}::timestamptz, ${id}::uuid)`,
    validKey: (key) => CURSOR_TIMESTAMP_SHAPE.test(key),
  },
  name_asc: {
    key: NAME_KEY,
    orderBy: [asc(NAME_KEY), asc(items.id)],
    after: (key, id) =>
      sql`(${NAME_KEY}, ${items.id}) > (${key}::text, ${id}::uuid)`,
    // A name is arbitrary user text and reaches Postgres as a `text`
    // parameter, so unlike a timestamp there is no cast that could fail and
    // nothing to check.
    validKey: () => true,
  },
  name_desc: {
    key: NAME_KEY,
    orderBy: [desc(NAME_KEY), desc(items.id)],
    after: (key, id) =>
      sql`(${NAME_KEY}, ${items.id}) < (${key}::text, ${id}::uuid)`,
    validKey: () => true,
  },
};

/**
 * Falls back to the default ordering rather than throwing on a `sort` that
 * is not one — the same posture as an unusable cursor. TypeScript keeps
 * every in-tree caller honest; this is for the one that arrives as a query
 * string before Task 7's `parseFilters` validates it.
 */
function sortPlan(sort: Sort): SortPlan {
  return Object.prototype.hasOwnProperty.call(SORT_PLANS, sort)
    ? SORT_PLANS[sort]
    : SORT_PLANS.newest;
}

const UUID_SHAPE =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * `sort|id|key`, base64url.
 *
 * The sort is in the cursor because a cursor is only meaningful under the
 * ordering that issued it: a timestamp key compared as a name would silently
 * truncate the list. The key goes **last** because a name may contain any
 * character, `|` included, while the two fields before it have fixed shapes.
 */
function encodeCursor(sort: Sort, id: string, key: string): string {
  return Buffer.from(`${sort}|${id}|${key}`, "utf8").toString("base64url");
}

/**
 * Decodes a cursor issued by this function under this sort, or returns
 * `null` for anything else.
 *
 * Every half is shape-checked before the query, because each reaches
 * Postgres as a typed literal: `'banana'::timestamptz` raises SQLSTATE 22007
 * and a malformed uuid raises 22P02, and either would escape as a 500 — on a
 * path that is just a query string anyone can type. An unusable cursor is
 * treated as no cursor, which restarts the list; the only way to hold one is
 * to have typed it, since every cursor the app hands out round-trips.
 */
function decodeCursor(
  cursor: string,
  sort: Sort,
): { key: string; id: string } | null {
  const decoded = Buffer.from(cursor, "base64url").toString("utf8");
  const firstBreak = decoded.indexOf("|");
  if (firstBreak === -1) {
    return null;
  }
  const secondBreak = decoded.indexOf("|", firstBreak + 1);
  if (secondBreak === -1) {
    return null;
  }
  if (decoded.slice(0, firstBreak) !== sort) {
    return null;
  }
  const id = decoded.slice(firstBreak + 1, secondBreak);
  const key = decoded.slice(secondBreak + 1);
  if (!UUID_SHAPE.test(id) || !sortPlan(sort).validKey(key)) {
    return null;
  }
  return { key, id };
}

/**
 * `limit` arrives from a query string. `limit 0` would silently return an
 * empty wardrobe and `limit -1` raises an error from Postgres, so the clamp
 * is here, at the boundary, rather than only in the route.
 */
function clamp(limit: number): number {
  return Math.min(Math.max(Math.trunc(limit) || 1, 1), MAX_PAGE_SIZE);
}

const EMPTY_PAGE: ItemsPage = { items: [], nextCursor: null, total: 0 };

/**
 * One page of the pieces matching a filter set, plus how many match in
 * total (FR-7.1, FR-7.4, FR-7.5, FR-7.7, FR-7.9).
 *
 * `total` is the number of **matching** pieces, independent of `limit` and
 * of the cursor — FR-7.7's "how many items match the current filters" — so
 * with no filters it is the size of the wardrobe. Archived pieces are in
 * neither the page nor the total unless `includeArchived` (FR-8.2).
 *
 * Scoping is one `where` on `items.user_id`, with the photo join carrying
 * the same condition rather than trusting `primary_photo_id` to point
 * somewhere the user owns. A stranger's call and a brand-new account's call
 * are the same code path and return the same value (NFR-4.3).
 *
 * Two statements rather than one, as plan 1 left it: the page, then the
 * count. Both are built from the one `itemConditions` array, so neither can
 * drift from the other; what they can still do is disagree by one under a
 * concurrent insert (HARDENING H18, cosmetic) and cost a second pass over
 * the matching rows (H17).
 */
export async function queryItems(query: ItemQuery): Promise<ItemsPage> {
  if (!isUuid(query.userId)) {
    return EMPTY_PAGE;
  }
  const plan = sortPlan(query.sort);
  const limit = clamp(query.limit);
  const conditions = itemConditions(query);
  const cursor =
    query.cursor === undefined ? null : decodeCursor(query.cursor, query.sort);

  const rows = await db
    .select({ ...itemSummaryColumns(query.userId), cursorKey: plan.key })
    .from(items)
    .leftJoin(
      photos,
      // Scoped by `userId` here too, per CLAUDE.md's one-boundary rule:
      // `primary_photo_id` is a plain FK that plan 2 writes from user
      // input, so the join states ownership rather than inheriting it.
      and(eq(photos.id, items.primaryPhotoId), eq(photos.userId, query.userId)),
    )
    .where(
      cursor === null
        ? and(...conditions)
        : and(...conditions, plan.after(cursor.key, cursor.id)),
    )
    .orderBy(...plan.orderBy)
    // One row past the page, which is how "is there a next page?" is
    // answered without a second count.
    .limit(limit + 1);

  const [counted] = await db
    .select({ total: sql<string>`count(*)` })
    .from(items)
    .where(and(...conditions));

  const page = rows.slice(0, limit);
  const last = page.at(-1);
  const nextCursor =
    rows.length > limit && last !== undefined
      ? encodeCursor(query.sort, last.id, last.cursorKey)
      : null;

  return {
    items: page.map(toItemSummary),
    nextCursor,
    total: Number(counted.total),
  };
}

/**
 * For every tag the filter sheet can offer, how many pieces it would reach
 * **given the other filters** (FR-7.2, FR-7.3, FR-7.7).
 *
 * Two decisions make the sheet usable rather than merely correct:
 *
 * - **a tag's own type's filter is excluded from its count.** With
 *   "Category = shirt" selected, every other Category would otherwise read
 *   zero, and a sheet whose only non-zero row is the one already ticked
 *   offers no way to change your mind. Expressed as
 *   `tags.tag_type_id = <the filter's type> or <the filter>`, once per
 *   filter, so it holds for an `untagged` filter too.
 * - **every visible tag gets a key, including the ones nothing carries.** A
 *   missing key and a zero are different things to draw: one is a row the
 *   sheet cannot render, the other is a row it renders greyed out. Hence the
 *   left joins.
 *
 * This is the one place in the filter stack that honours `hidden` and
 * `applies_to_items`: it is listing the vocabulary a sheet may show (FR-5.4,
 * FR-5.8), not deciding what a piece is. Counting is
 * `count(items.id)` over an `item_tags` row per pair, so a piece carrying
 * two tags of one type is counted once under each — never twice under one.
 */
export async function facetCounts(
  query: FacetQuery,
): Promise<Record<string, number>> {
  if (!isUuid(query.userId)) {
    return {};
  }

  const matches: SQL[] = [
    eq(items.id, itemTags.itemId),
    eq(items.userId, query.userId),
  ];
  if (query.includeArchived !== true) {
    matches.push(NOT_ARCHIVED);
  }
  for (const filter of query.filters) {
    const condition = tagFilterCondition(query.userId, filter);
    matches.push(
      isUuid(filter.tagTypeId)
        ? sql`(${eq(tags.tagTypeId, filter.tagTypeId)} or ${condition})`
        : // No tag can be in a type whose id is not an id, so there is no
          // own-type exemption to make: the filter simply matches nothing.
          condition,
    );
  }
  if (query.search !== undefined) {
    const matching = searchCondition(query.userId, query.search);
    if (matching !== null) {
      matches.push(matching);
    }
  }

  const rows = await db
    .select({ tagId: tags.id, count: sql<string>`count(${items.id})` })
    .from(tags)
    .innerJoin(
      tagTypes,
      and(
        eq(tagTypes.id, tags.tagTypeId),
        eq(tagTypes.userId, query.userId),
        eq(tagTypes.hidden, false),
        eq(tagTypes.appliesToItems, true),
      ),
    )
    .leftJoin(itemTags, eq(itemTags.tagId, tags.id))
    .leftJoin(items, and(...matches))
    .where(eq(tags.userId, query.userId))
    .groupBy(tags.id);

  return Object.fromEntries(
    rows.map((row) => [row.tagId, Number(row.count)]),
  );
}

/**
 * For each applied filter, how many pieces dropping **just that one** would
 * give (FR-7.7's nothing-matches screen, which prices every way out).
 *
 * One statement, with one scalar subquery per filter: the counts are then
 * all taken from the same snapshot, so they cannot contradict each other,
 * and five filters cost one round trip rather than five.
 *
 * The search is **not** relaxed here — it stays applied in every count.
 * Dropping a filter and dropping the search are two different offers, and
 * the screen makes them one at a time; pricing the search as well is a
 * second return value, not a different number in this one.
 */
export async function relaxCounts(
  query: FacetQuery,
): Promise<Array<{ dropped: TagFilter; count: number }>> {
  if (query.filters.length === 0) {
    return [];
  }
  if (!isUuid(query.userId)) {
    return query.filters.map((dropped) => ({ dropped, count: 0 }));
  }

  const columns = query.filters.map((_, index) => {
    const kept = query.filters.filter((__, other) => other !== index);
    const counted = db
      .select({ count: sql<string>`count(*)` })
      .from(items)
      .where(and(...itemConditions({ ...query, filters: kept })));
    return sql`(${counted}) as ${sql.identifier(`relaxed_${index}`)}`;
  });

  const result = await db.execute(
    sql`select ${sql.join(columns, sql`, `)}`,
  );
  const row = (result.rows[0] ?? {}) as Record<string, unknown>;
  return query.filters.map((dropped, index) => ({
    dropped,
    count: Number(row[`relaxed_${index}`] ?? 0),
  }));
}
