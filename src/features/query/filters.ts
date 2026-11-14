import {
  and,
  eq,
  exists,
  inArray,
  notExists,
  sql,
  type SQL,
  type SQLWrapper,
} from "drizzle-orm";
import { alias } from "drizzle-orm/pg-core";

import { db } from "../../db";
import { itemTags, items, tagTypes, tags } from "../../db/schema";
import { escapeLike } from "../../shared/like";
import { isUuid } from "../../shared/uuid";
import { NOT_ARCHIVED } from "../items/list";

/**
 * **FR-7.4's rule, and the only place it exists.** Values within one tag type
 * combine as *any of*; different types combine as *all of*.
 *
 * Every filtering surface in plan 2 and plan 4 reads from here — the grid,
 * the category bands, the filter sheet's facet counts, the nothing-matches
 * screen's relax counts, and plan 4's "outfits containing a piece that is X"
 * — so the rule is one function (`tagFilterCondition`) that turns one filter
 * into one condition, and `itemConditions` which `and`s them together.
 *
 * ## Why `exists`, and not a join
 *
 * One `exists` subquery per filter makes any-of fall out of the `in (…)`
 * inside it and all-of fall out of the `and` between them, with no
 * `group by … having count(*)` trick and — the part that matters — **no row
 * multiplication**. Two states in real data break the join shape:
 *
 * - a several-value type legitimately holding two tags on one piece (two
 *   Colours), and
 * - a **one-value** type holding two, which Task 2 deliberately allows: a
 *   type narrowed from several values to one keeps the pairs that already
 *   exist, because culling them would be data loss triggered by a toggle.
 *
 * Either one makes a join return the piece twice and `count(*)` count it
 * twice. An `exists` asks a yes-or-no question, so it cannot.
 *
 * ## What this engine does *not* decide
 *
 * - **`hidden` is not consulted here.** FR-5.4 hides a type from the
 *   vocabulary surfaces, not from the rows: a piece carrying a hidden type's
 *   tag really does carry it (Task 4 enforces `hidden` on the read only), so
 *   a filter naming that tag answers truthfully. The two places that *do*
 *   honour it are `facetCounts` (which lists the vocabulary a sheet can
 *   offer) and Task 7's `parseFilters` (which validates ids arriving off a
 *   URL against the user's visible vocabulary).
 * - **`applies_to_items` is not consulted here either**, because Task 4
 *   enforces it on the *write*: no piece can be carrying an outfit-only
 *   dimension's tag in the first place.
 *
 * ## A filter the engine cannot make sense of matches nothing
 *
 * A malformed id, an empty `tagIds`, or an `untagged` filter naming a type
 * this account does not own all match **no** piece. The alternative is worse
 * than it looks: `not exists (… tag_type_id = <a type that does not exist>)`
 * is true for every row, so a bookmarked URL whose type was deleted would
 * answer "here is your whole wardrobe, filtered" — the one wrong answer a
 * user cannot tell apart from a working filter. Hence the `exists` on
 * `tag_types` inside the untagged condition; it is uncorrelated, so Postgres
 * evaluates it once per query rather than once per piece.
 */

/**
 * One dimension's worth of filter: *any of* these tags, or **nothing** in
 * this type (FR-7.5, which is how the user finds what still needs
 * describing).
 */
export type TagFilter =
  | { tagTypeId: string; tagIds: string[] }
  | { tagTypeId: string; untagged: true };

/** FR-7.9 — date added and name, each in both directions. */
export type Sort = "newest" | "oldest" | "name_asc" | "name_desc";

export const SORTS = ["newest", "oldest", "name_asc", "name_desc"] as const;

export const DEFAULT_SORT: Sort = "newest";

export function isSort(value: string): value is Sort {
  return (SORTS as readonly string[]).includes(value);
}

/**
 * Everything a filtered read of the wardrobe needs.
 *
 * **This shape is frozen** (CLAUDE.md): plan 4 reuses it for "outfits
 * containing a piece that is X", and Tasks 7, 10, 11 and 14 all build their
 * query by handing one of these over.
 */
export type ItemQuery = {
  userId: string;
  filters: TagFilter[];
  search?: string;
  sort: Sort;
  includeArchived?: boolean;
  limit: number;
  cursor?: string;
};

/**
 * The same question without a page: what `facetCounts` and `relaxCounts`
 * take, so a sheet's counts are always counts of the view behind it.
 */
export type FacetQuery = Omit<ItemQuery, "limit" | "cursor" | "sort">;

export function isUntagged(
  filter: TagFilter,
): filter is { tagTypeId: string; untagged: true } {
  return "untagged" in filter;
}

/** A condition no row satisfies — see "matches nothing" above. */
const MATCHES_NOTHING = sql`false`;

/**
 * The two tables a filter probes, aliased.
 *
 * Aliased rather than referenced directly because `facetCounts` has
 * `item_tags` and `tags` in its *own* `from`, and an unaliased subquery
 * would then read as though it might mean the outer ones. Postgres resolves
 * the inner scope first and would be correct; a reader checking whether the
 * facet counts are right should not have to know that.
 */
const link = alias(itemTags, "filter_link");
const linkTag = alias(tags, "filter_tag");

const ONE = sql`1`;

/**
 * `select 1` from the links of one type on **this** piece — the correlated
 * core of every tag filter.
 *
 * Scoped by `tags.user_id`, which is what makes another account's tag id
 * match nothing rather than matching by accident, and restricted to the
 * filter's own `tag_type_id`, so "any Category in [black]" is the
 * unsatisfiable thing it says it is.
 */
function linksOfType(
  userId: string,
  tagTypeId: string,
  tagIds?: string[],
): SQLWrapper {
  const conditions = [
    eq(link.itemId, items.id),
    eq(linkTag.tagTypeId, tagTypeId),
  ];
  if (tagIds !== undefined) {
    conditions.push(inArray(link.tagId, tagIds));
  }
  // Returned as the builder rather than as `SQL`: `exists()` interpolates
  // what it is given, and an already-rendered `SQL` is inlined *without*
  // parentheses — `exists select 1 from …`, a syntax error. A query builder
  // is wrapped. (Verified by rendering, not by reading.)
  return db
    .select({ one: ONE })
    .from(link)
    .innerJoin(
      linkTag,
      and(eq(linkTag.id, link.tagId), eq(linkTag.userId, userId)),
    )
    .where(and(...conditions));
}

/** One filter, as one condition on an `items` row. */
export function tagFilterCondition(userId: string, filter: TagFilter): SQL {
  if (!isUuid(filter.tagTypeId)) {
    return MATCHES_NOTHING;
  }

  if (isUntagged(filter)) {
    const ownsType = db
      .select({ one: ONE })
      .from(tagTypes)
      .where(
        and(eq(tagTypes.id, filter.tagTypeId), eq(tagTypes.userId, userId)),
      );
    return sql`(${exists(ownsType)} and ${notExists(
      linksOfType(userId, filter.tagTypeId),
    )})`;
  }

  // A non-uuid can equal no `uuid` column value, so dropping it changes no
  // answer — it only keeps the id out of a statement that would raise
  // SQLSTATE 22P02 on the cast and escape as a 500.
  const tagIds = filter.tagIds.filter(isUuid);
  if (tagIds.length === 0) {
    return MATCHES_NOTHING;
  }
  return exists(linksOfType(userId, filter.tagTypeId, tagIds));
}

/**
 * FR-7.8's text match, as a *narrowing* of the same query: a piece matches
 * when its own name does, or when any tag on it matches by name or by the
 * user's own description of that tag.
 *
 * Returns `null` for an empty or whitespace-only string, which is a no-op
 * rather than a filter matching nothing — otherwise clearing the search box
 * would empty the grid.
 *
 * Task 7's `searchItems` is the *other* half of FR-7.8 and does not replace
 * this one: it reports which field matched, for the search screen's "why
 * this row is here" label. This one only narrows, which is what a filtered
 * grid, the bands and the facet counts need.
 */
export function searchCondition(userId: string, raw: string): SQL | null {
  const term = raw.trim();
  if (term === "") {
    return null;
  }
  // `%`, `_` and `\` are the user's literal characters (Review Focus 5).
  const pattern = `%${escapeLike(term.toLowerCase())}%`;
  const matchingTag = db
    .select({ one: ONE })
    .from(link)
    .innerJoin(
      linkTag,
      and(eq(linkTag.id, link.tagId), eq(linkTag.userId, userId)),
    )
    .where(
      and(
        eq(link.itemId, items.id),
        sql`(lower(${linkTag.name}) like ${pattern} escape '\\' or lower(${linkTag.description}) like ${pattern} escape '\\')`,
      ),
    );
  return sql`(lower(${items.name}) like ${pattern} escape '\\' or ${exists(
    matchingTag,
  )})`;
}

/**
 * Every condition on an `items` row for one query — ownership, FR-8.2's
 * archive rule, the filters, the search.
 *
 * Returned as an array so the page query and the `count(*)` beside it are
 * built from **one** expression. That is not tidiness: Task 9 measured the
 * half-fix (the page excludes archived pieces, the total does not) and it
 * shows as 11 tiles under the word 12, which reads as a bug in archiving
 * rather than in the count.
 */
export function itemConditions(
  query: Pick<
    ItemQuery,
    "userId" | "filters" | "search" | "includeArchived"
  >,
): SQL[] {
  const conditions: SQL[] = [eq(items.userId, query.userId)];
  if (query.includeArchived !== true) {
    conditions.push(NOT_ARCHIVED);
  }
  for (const filter of query.filters) {
    conditions.push(tagFilterCondition(query.userId, filter));
  }
  if (query.search !== undefined) {
    const matching = searchCondition(query.userId, query.search);
    if (matching !== null) {
      conditions.push(matching);
    }
  }
  return conditions;
}
