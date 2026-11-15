import { and, eq, inArray } from "drizzle-orm";

import { db } from "../../db";
import { tagTypes, tags } from "../../db/schema";
import { isUuid } from "../../shared/uuid";
import {
  SEARCH_PARAM,
  SORT_PARAM,
  TAG_PARAM,
  UNTAGGED_PARAM,
} from "./filter-params";
import {
  DEFAULT_SORT,
  isSort,
  type Sort,
  type TagFilter,
} from "./filters";

/**
 * **A filter set, from a URL** (FR-7.12: "a filtered view can be reached
 * again by its URL, so a filter the user relies on is not retyped").
 *
 * The query string this reads:
 *
 * | parameter | repeatable | means |
 * |---|---|---|
 * | `tag` | yes | a tag id. Ids of one type collapse into one *any-of* filter; different types stay separate, which is FR-7.4's all-of |
 * | `untagged` | yes | a tag **type** id: pieces with nothing in that dimension (FR-7.5) |
 * | `sort` | no | one of `newest`, `oldest`, `name_asc`, `name_desc` (FR-7.9) |
 * | `q` | no | the search term (FR-7.8) |
 *
 * ## Review Focus 3 — a bookmarked URL naming a tag that is gone
 *
 * This will happen: FR-7.12 makes filters addressable, so a user bookmarks
 * "Fabric = linen", deletes the tag (or hides the whole dimension) months
 * later, and comes back to the link. The behaviour, in three parts:
 *
 * 1. **the unknown part is dropped**, not applied;
 * 2. **the rest of the filter still applies**;
 * 3. **the caller is told what was dropped**, so the screen can say so.
 *
 * Part 3 is what makes parts 1 and 2 safe. Dropping silently leaves two
 * indistinguishable screens — a filter that was removed, and a filter that
 * matched more than the user expected — and the UI design is explicit about
 * the cost of that ("with filters on, a vanished band reads as a bug").
 *
 * Dropping *here* rather than in the engine is the other half of the stance
 * Task 6 took. There, "a filter the engine cannot make sense of matches
 * **nothing**, never everything", because `not exists (… a type that does not
 * exist)` is true of every row and would answer a dead bookmark with the
 * whole wardrobe under a filter chip. That is the right answer for an engine
 * that cannot ask the user anything. It is the wrong answer for a *screen*,
 * which can show the wardrobe it still has and say which part of the link it
 * could not honour — so the id never reaches the engine at all.
 *
 * ## This is the boundary that honours `hidden` and `applies_to_items`
 *
 * Task 6's engine deliberately consults neither: a piece carrying a hidden
 * type's tag really does carry it (FR-5.4 hides a dimension from the
 * vocabulary surfaces, not from the rows), and `applies_to_items` is enforced
 * on the write by `addItemTag`. An id arriving off a URL has no such
 * provenance, so it is checked against the vocabulary the user can actually
 * see: a hidden dimension's tag, an outfit-only dimension's tag, another
 * account's tag and a deleted tag are all one answer — dropped — and none of
 * them is distinguishable from another, which is what keeps "dropped" from
 * confirming that somebody else's row exists (NFR-4.3).
 *
 * ## What it does not do
 *
 * - **it does not validate `sort` into `dropped`.** An unrecognised sort
 *   falls back to `newest` silently, because nothing is *missing* from the
 *   answer — the wardrobe is all there, in a different order. A dropped
 *   filter changes which pieces are on the screen; a dropped sort does not.
 * - **it does not touch the search term.** `q` is passed through exactly as
 *   typed (CLAUDE.md forbids sanitising user text); `searchItems` and
 *   `searchCondition` are where `%`, `_` and `\` become literals.
 * - **it does not read `limit` or `cursor`.** Those belong to the route, and
 *   a cursor is only meaningful under the sort that issued it.
 */

export type ParsedFilters = {
  filters: TagFilter[];
  sort: Sort;
  search?: string;
  /**
   * The raw parameter values that could not be applied, in the order the URL
   * gave them, each named once.
   *
   * **Ids, not names**, and that is forced rather than chosen: the commonest
   * reason an id is dropped is that the row is gone, and a deleted tag has no
   * name left to report. A screen's copy is therefore "a filter was removed"
   * rather than "linen was removed"; `listBands`' `droppedNames` is the other
   * case, where the vocabulary row still exists and can be named.
   */
  dropped: string[];
};

export type ParseFiltersInput = {
  userId: string;
  params: URLSearchParams;
};

/*
 * The four parameter names come from `./filter-params`, which is the pure
 * half of this file and is what the filter sheet writes URLs with. Four
 * string literals is a small duplication and a total failure if it drifts: a
 * sheet writing `tags=` into a URL that reads `tag=` gives a screen where
 * every chip silently does nothing, which is the one failure mode `dropped`
 * cannot report.
 */

/**
 * The vocabulary a filter may name: this account's own, not hidden, and
 * applying to pieces (FR-5.4, FR-5.8).
 */
function visibleType(userId: string) {
  return and(
    eq(tagTypes.userId, userId),
    eq(tagTypes.hidden, false),
    eq(tagTypes.appliesToItems, true),
  );
}

export async function parseFilters(
  input: ParseFiltersInput,
): Promise<ParsedFilters> {
  const rawTagIds = unique(input.params.getAll(TAG_PARAM));
  const rawTypeIds = unique(input.params.getAll(UNTAGGED_PARAM));

  const rawSort = input.params.get(SORT_PARAM);
  const sort = rawSort !== null && isSort(rawSort) ? rawSort : DEFAULT_SORT;

  const rawSearch = input.params.get(SEARCH_PARAM);
  const search =
    rawSearch !== null && rawSearch.trim() !== "" ? rawSearch : undefined;

  // A malformed id is dropped before any statement is built, never passed
  // through: a non-uuid compared against a `uuid` column raises SQLSTATE
  // 22P02, which would escape as a 500 from a query string anyone can type.
  // A malformed `userId` has the same effect on every id at once.
  const owner = isUuid(input.userId) ? input.userId : null;
  const tagIds = owner === null ? [] : rawTagIds.filter(isUuid);
  const typeIds = owner === null ? [] : rawTypeIds.filter(isUuid);

  // **Two statements at most, whatever the URL holds** (NFR-2.2): one for
  // every tag id and one for every type id, never one per parameter.
  const foundTags =
    owner === null || tagIds.length === 0
      ? []
      : await db
          .select({ id: tags.id, tagTypeId: tags.tagTypeId })
          .from(tags)
          .innerJoin(tagTypes, and(eq(tagTypes.id, tags.tagTypeId), visibleType(owner)))
          .where(and(eq(tags.userId, owner), inArray(tags.id, tagIds)));

  const foundTypes =
    owner === null || typeIds.length === 0
      ? []
      : await db
          .select({ id: tagTypes.id })
          .from(tagTypes)
          .where(and(visibleType(owner), inArray(tagTypes.id, typeIds)));

  const typeOfTag = new Map(foundTags.map((row) => [row.id, row.tagTypeId]));
  const knownTypes = new Set(foundTypes.map((row) => row.id));

  // Grouped in the order the URL named them, so a URL round trip is stable:
  // the chips the user sees come back in the order they were applied.
  const byType = new Map<string, string[]>();
  const dropped: string[] = [];
  for (const id of rawTagIds) {
    const tagTypeId = typeOfTag.get(id);
    if (tagTypeId === undefined) {
      dropped.push(id);
      continue;
    }
    const existing = byType.get(tagTypeId);
    if (existing === undefined) {
      byType.set(tagTypeId, [id]);
    } else {
      existing.push(id);
    }
  }

  const filters: TagFilter[] = [...byType].map(([tagTypeId, ids]) => ({
    tagTypeId,
    tagIds: ids,
  }));

  for (const id of rawTypeIds) {
    if (knownTypes.has(id)) {
      // A type named by both `tag` and `untagged` yields both filters, which
      // the engine combines as all-of and so matches nothing. That is the
      // honest reading of a URL asking for "any Fabric in [linen]" *and* "no
      // Fabric at all", and it is a state only a hand-edited URL reaches.
      filters.push({ tagTypeId: id, untagged: true });
    } else {
      dropped.push(id);
    }
  }

  return { filters, sort, search, dropped };
}

/** First appearance wins, so a repeated id is one filter and one report. */
function unique(values: string[]): string[] {
  return [...new Set(values)];
}
