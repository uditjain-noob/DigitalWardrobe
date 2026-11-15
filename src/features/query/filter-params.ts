import type { TagFilter } from "./filters";

/**
 * **The URL side of a filter set, with no database behind it.**
 *
 * `parseFilters` is the authority on what a query string *means*, and it has
 * to be: it checks every id against the account's own visible vocabulary, so
 * a hidden dimension's tag, another account's tag and a deleted tag are one
 * answer. That check is two statements against Postgres, which is exactly
 * what a chip the user just tapped cannot wait for.
 *
 * So this module is the half that is pure: reading `tag`, `untagged`, `sort`
 * and `q` out of a `URLSearchParams`, grouping the tag ids by type against a
 * vocabulary it is handed, and writing the next URL for a tick, an untick and
 * a clear. It is imported by client components, so **every import here is
 * type-only** — pulling `./filters` in for real would put `db`, `pg` and the
 * whole Drizzle schema into the browser bundle.
 *
 * The client's grouping is deliberately *weaker* than the server's and never
 * the thing that decides what is shown: an id this vocabulary does not know
 * is skipped here and reported by the route's `dropped`, which is what the
 * screen says out loud. The server remains the only thing that validates.
 *
 * ## Why the parameter names live here
 *
 * `parseFilters` imports them from this module rather than declaring its own
 * copies. Four string literals is a small duplication and a total failure if
 * it ever drifts — a sheet writing `tags=` into a URL that reads `tag=`
 * produces a screen where every filter silently does nothing, which is the
 * exact failure mode `dropped` exists to make impossible.
 */

/** Repeatable: a tag id. Ids of one type collapse into one *any-of* filter. */
export const TAG_PARAM = "tag";
/** Repeatable: a tag **type** id — pieces with nothing in it (FR-7.5). */
export const UNTAGGED_PARAM = "untagged";
/** `newest` | `oldest` | `name_asc` | `name_desc` (FR-7.9). */
export const SORT_PARAM = "sort";
/** The search term (FR-7.8). */
export const SEARCH_PARAM = "q";

/**
 * The read half of `URLSearchParams`, which is all anything here needs — and
 * what Next's `useSearchParams()` returns (a `ReadonlyURLSearchParams`, whose
 * `set` and `append` throw).
 */
export type FilterParams = Pick<
  URLSearchParams,
  "get" | "getAll" | "entries"
>;

/** A dimension as the filter surfaces receive it, flags included. */
export type FilterTagType = {
  id: string;
  name: string;
  hidden: boolean;
  appliesToItems: boolean;
};

export type FilterTag = {
  id: string;
  tagTypeId: string;
  name: string;
};

/**
 * One account's vocabulary, as `listTagTypes` and `listTags` return it.
 *
 * Handed down from the server component rather than fetched: `facetCounts`
 * answers with counts per tag id and no names or grouping at all, so the
 * sheet cannot be drawn from the facets payload, and CLAUDE.md forbids a
 * second way to read the vocabulary.
 */
export type FilterVocabulary = {
  types: readonly FilterTagType[];
  tags: readonly FilterTag[];
};

/**
 * The vocabulary a filter may name, indexed — **the one place the sheet's
 * "which dimensions exist" rule lives.**
 *
 * `hidden` (FR-5.4) and `appliesToItems` (FR-5.8) are applied here, matching
 * `parseFilters`' `visibleType` exactly. That is not tidiness: an id outside
 * this set is dropped on the server, so a chip for one would be tappable and
 * then have no effect — a screen that disagrees with the tap that made it.
 */
export type VocabularyIndex = {
  /** Items-applicable, not hidden, in the user's own order. */
  types: readonly FilterTagType[];
  typesById: ReadonlyMap<string, FilterTagType>;
  /** Only tags of a type in `types`. */
  tagsById: ReadonlyMap<string, FilterTag>;
  tagsByType: ReadonlyMap<string, readonly FilterTag[]>;
};

export function indexVocabulary(vocabulary: FilterVocabulary): VocabularyIndex {
  const types = vocabulary.types.filter(
    (type) => !type.hidden && type.appliesToItems,
  );
  const typesById = new Map(types.map((type) => [type.id, type]));
  const tagsById = new Map<string, FilterTag>();
  const tagsByType = new Map<string, FilterTag[]>();
  for (const tag of vocabulary.tags) {
    if (!typesById.has(tag.tagTypeId)) continue;
    tagsById.set(tag.id, tag);
    const siblings = tagsByType.get(tag.tagTypeId);
    if (siblings === undefined) {
      tagsByType.set(tag.tagTypeId, [tag]);
    } else {
      siblings.push(tag);
    }
  }
  return { types, typesById, tagsById, tagsByType };
}

/** First appearance wins, so a repeated id is one filter. */
function unique(values: string[]): string[] {
  return [...new Set(values)];
}

/**
 * The next URL: these filters, and **everything else the URL was carrying**.
 *
 * The catch-all is the point. The sort and the search term are not filters,
 * so they survive a clear and travel with every tick — dropping them would
 * mean ticking a chip silently discarding what the user typed into the search
 * box. And the same argument covers state this task has not met yet: §2.4
 * says the Categories/Everything switch "does not reset active filters", and
 * the converse has to hold too or every chip tap would throw the view away.
 * A builder that enumerated the parameters it knows about would break that
 * the day Task 11 adds one.
 */
function rebuild(
  params: FilterParams,
  tagIds: string[],
  typeIds: string[],
): URLSearchParams {
  const next = new URLSearchParams();
  for (const id of unique(tagIds)) next.append(TAG_PARAM, id);
  for (const id of unique(typeIds)) next.append(UNTAGGED_PARAM, id);
  for (const [key, value] of params.entries()) {
    if (key === TAG_PARAM || key === UNTAGGED_PARAM) continue;
    next.append(key, value);
  }
  return next;
}

/**
 * The four parameters the filtering routes read, in a canonical order and
 * nothing else — no `cursor`, no `limit`, no unrelated parameter a link may
 * be carrying.
 *
 * Canonical because it is a *key*: `useItems` restarts its list when this
 * string changes, so two URLSearchParams describing the same filter set have
 * to render identically or the grid refetches for nothing. And it must not
 * carry a cursor, which is only meaningful under the filter set that issued
 * it.
 */
export function filterQueryOf(params: FilterParams): string {
  const out = new URLSearchParams();
  for (const id of unique(params.getAll(TAG_PARAM))) {
    out.append(TAG_PARAM, id);
  }
  for (const id of unique(params.getAll(UNTAGGED_PARAM))) {
    out.append(UNTAGGED_PARAM, id);
  }
  const sort = params.get(SORT_PARAM);
  if (sort !== null && sort !== "") out.set(SORT_PARAM, sort);
  const search = params.get(SEARCH_PARAM);
  if (search !== null && search.trim() !== "") out.set(SEARCH_PARAM, search);
  return out.toString();
}

/** Whether the URL is asking for anything to be filtered at all. */
export function hasFilterParams(params: FilterParams): boolean {
  return (
    params.getAll(TAG_PARAM).length > 0 ||
    params.getAll(UNTAGGED_PARAM).length > 0
  );
}

/**
 * The URL's filters, grouped the way `parseFilters` groups them — ids of one
 * type into one any-of filter, each type separate (FR-7.4), in the order the
 * URL named them so a round trip is stable.
 *
 * An id the vocabulary does not know is skipped silently *here* because the
 * route it is being sent to reports it in `dropped`, which is what the screen
 * says. Saying it twice, from two sources that can disagree, is worse.
 */
export function groupTagFilters(
  params: FilterParams,
  index: VocabularyIndex,
): TagFilter[] {
  const byType = new Map<string, string[]>();
  for (const id of unique(params.getAll(TAG_PARAM))) {
    const tag = index.tagsById.get(id);
    if (tag === undefined) continue;
    const existing = byType.get(tag.tagTypeId);
    if (existing === undefined) {
      byType.set(tag.tagTypeId, [id]);
    } else {
      existing.push(id);
    }
  }
  const filters: TagFilter[] = [...byType].map(([tagTypeId, tagIds]) => ({
    tagTypeId,
    tagIds,
  }));
  for (const id of unique(params.getAll(UNTAGGED_PARAM))) {
    if (index.typesById.has(id)) {
      filters.push({ tagTypeId: id, untagged: true });
    }
  }
  return filters;
}

/** Whether this tag is one of the URL's. */
export function isTagActive(params: FilterParams, tagId: string): boolean {
  return params.getAll(TAG_PARAM).includes(tagId);
}

/** Whether this dimension's "not tagged" is one of the URL's. */
export function isUntaggedActive(
  params: FilterParams,
  tagTypeId: string,
): boolean {
  return params.getAll(UNTAGGED_PARAM).includes(tagTypeId);
}

/** Ticks a tag if it is not ticked, unticks it if it is. */
export function withTagToggled(
  params: FilterParams,
  tagId: string,
): URLSearchParams {
  const current = params.getAll(TAG_PARAM);
  const next = current.includes(tagId)
    ? current.filter((id) => id !== tagId)
    : [...current, tagId];
  return rebuild(params, next, params.getAll(UNTAGGED_PARAM));
}

/** The same for a dimension's "not tagged" (FR-7.5). */
export function withUntaggedToggled(
  params: FilterParams,
  tagTypeId: string,
): URLSearchParams {
  const current = params.getAll(UNTAGGED_PARAM);
  const next = current.includes(tagTypeId)
    ? current.filter((id) => id !== tagTypeId)
    : [...current, tagTypeId];
  return rebuild(params, params.getAll(TAG_PARAM), next);
}

/**
 * Removes one whole filter — every tag of one dimension, or that dimension's
 * "not tagged". What the active-filter row's chips do (FR-7.6), because a
 * chip there names a dimension's worth of filter rather than one value.
 */
export function withoutFilter(
  params: FilterParams,
  filter: TagFilter,
): URLSearchParams {
  if ("untagged" in filter) {
    return rebuild(
      params,
      params.getAll(TAG_PARAM),
      params.getAll(UNTAGGED_PARAM).filter((id) => id !== filter.tagTypeId),
    );
  }
  const removing = new Set(filter.tagIds);
  return rebuild(
    params,
    params.getAll(TAG_PARAM).filter((id) => !removing.has(id)),
    params.getAll(UNTAGGED_PARAM),
  );
}

/** Every filter off; the sort and the search term kept. */
export function withoutFilters(params: FilterParams): URLSearchParams {
  return rebuild(params, [], []);
}
