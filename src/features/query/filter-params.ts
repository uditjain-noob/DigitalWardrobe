import type { Sort, TagFilter } from "./filters";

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
 * Which wardrobe the screen is drawing: the band deck, or one flat grid
 * (§2.4's segmented switch). `all` means Everything; absent means Categories,
 * which is the landing state (FR-7.1).
 *
 * **Deliberately not part of `filterQueryOf`.** It changes which component
 * draws the wardrobe, not which pieces are in it, so flipping the switch must
 * not restart the grid's list or re-issue a count. It survives a filter
 * change for free, because `rebuild` carries every parameter it does not
 * recognise.
 */
export const VIEW_PARAM = "view";
const EVERYTHING = "all";
/**
 * Which order the **band deck** is in — UI design §6's "Category band
 * ordering" ("eight bands in a fixed order is a layout call the user is
 * better placed to make").
 *
 * A second parameter rather than another value of `sort`, for two reasons
 * that both bite: the two orderings are independent decisions the Sorting
 * screen offers side by side, and `sort` is read by the *server* out of
 * `filterQueryOf` while this one is never sent anywhere. Folding them
 * together would mean either a band order the server has to ignore or a
 * piece sort that re-orders the deck.
 *
 * **Deliberately not part of `filterQueryOf`**, for the reason `view` is not:
 * it changes the order bands are drawn in, not which pieces are in them, so
 * flipping it must not restart the grid's list or re-issue a count. The deck
 * already holds every band it has — `listBands` is unpaginated and carries
 * each band's own count — so the re-order is exact without a second request.
 */
export const BAND_ORDER_PARAM = "bands";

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

/**
 * How many filters the URL is *asking* for — which is the number `dropped`
 * is measured against.
 *
 * A screen needs the difference. "Nothing matches your filters" is the wrong
 * thing to say when every id in the link was dropped, because then nothing
 * was filtered at all and an empty result means an empty wardrobe. One count
 * here and one `dropped.length` from the route is the whole test.
 */
export function countFilterParams(params: FilterParams): number {
  return (
    unique(params.getAll(TAG_PARAM)).length +
    unique(params.getAll(UNTAGGED_PARAM)).length
  );
}

/**
 * The same filter query with one or more tag ids **always applied** — the
 * category a screen is inside, which lives in the *path* rather than the
 * query string (`/wardrobe/category/[tagId]`).
 *
 * It is spliced in here, at the one place both hooks build their query, so
 * the grid, the facet counts and the relax counts inside a category are
 * necessarily looking at the same wardrobe. The alternative — each component
 * appending the category to its own request — is three places for one of
 * them to forget.
 *
 * It goes through `filterQueryOf` again rather than being concatenated, so
 * the result stays the canonical, de-duplicated string `useItems` compares
 * by value: the scope id may also be in the URL, and the same filter set
 * written two ways would refetch the grid for nothing.
 *
 * **It widens, within a dimension.** A scoped Category tag and a Category
 * tag from the URL combine as FR-7.4's any-of, so inside "shirts" a URL
 * naming "dresses" asks for both. The screens avoid producing that — a
 * category's quick filters exclude the band's own dimension — and
 * `NoMatches` refuses to price a way out it cannot honestly offer.
 */
export function withScopeTags(
  query: string,
  scope?: readonly string[],
): string {
  if (scope === undefined || scope.length === 0) {
    return query;
  }
  const merged = new URLSearchParams();
  for (const id of scope) merged.append(TAG_PARAM, id);
  for (const [key, value] of new URLSearchParams(query)) {
    merged.append(key, value);
  }
  return filterQueryOf(merged);
}

/**
 * How the count line names the order it is in (FR-7.9).
 *
 * `Record<Sort, string>` with a **type-only** import of `Sort`: a fifth sort
 * added to `./filters` is a compile error here rather than a count line that
 * quietly keeps saying "newest first". The import is erased, so none of
 * `filters.ts` — `db`, `pg`, the Drizzle schema — reaches the browser bundle
 * that imports this module.
 */
const SORT_LABELS: Record<Sort, string> = {
  newest: "newest first",
  oldest: "oldest first",
  name_asc: "by name, A to Z",
  name_desc: "by name, Z to A",
};

/**
 * The label for a raw `sort` parameter, with the same fallback `parseFilters`
 * applies: an unrecognised sort is `newest`, silently, because the wardrobe
 * is all there in a different order.
 *
 * `newest` is spelled out rather than imported from `DEFAULT_SORT`, which is
 * a runtime value in `./filters` and cannot be pulled into a client bundle.
 * The two must agree; this is the only place that copy exists.
 */
const FALLBACK_SORT: Sort = "newest";

export function sortLabel(raw: string | null | undefined): string {
  return raw !== null && raw !== undefined && raw in SORT_LABELS
    ? SORT_LABELS[raw as Sort]
    : SORT_LABELS[FALLBACK_SORT];
}

/**
 * **One parameter set or dropped, everything else carried through** — the
 * shape every single-value control on these screens needs (the view switch,
 * the piece sort, the band order).
 *
 * `null` *removes* the parameter, which is how a default leaves no trace in a
 * link: a URL should not carry `sort=newest` or `view=categories` to mean "as
 * it comes". And the catch-all is the same one `rebuild` makes above, for the
 * same reason — a builder that enumerated the parameters it knows about is
 * how a sort comes to clear the filter set (`08ae168` fixed the converse,
 * where a filter change dropped the sort).
 */
function withOneParam(
  params: FilterParams,
  key: string,
  value: string | null,
): URLSearchParams {
  const next = new URLSearchParams();
  for (const [existing, carried] of params.entries()) {
    if (existing === key) continue;
    next.append(existing, carried);
  }
  if (value !== null) next.set(key, value);
  return next;
}

/** Whether the URL is asking for the flat grid rather than the band deck. */
export function isEverything(params: FilterParams): boolean {
  return params.get(VIEW_PARAM) === EVERYTHING;
}

/**
 * The next URL for the segmented switch: this view, **every filter kept**
 * (§2.4). The default view is the absence of the parameter, so Categories
 * leaves no trace in a link.
 */
export function withView(
  params: FilterParams,
  everything: boolean,
): URLSearchParams {
  return withOneParam(params, VIEW_PARAM, everything ? EVERYTHING : null);
}

/**
 * One ordering the Sorting screen offers, as a control needs it: the value
 * that goes in the URL and the words on screen.
 */
export type OrderChoice = {
  value: string;
  label: string;
};

/**
 * **The four piece orderings** (FR-7.9), from the same declaration the count
 * line reads.
 *
 * Derived from `SORT_LABELS` rather than listed again, so a fifth sort added
 * to `Sort` appears on the sheet and in the count line together — the
 * alternative is a sort the server honours and no control offers, which is
 * indistinguishable from a broken sheet.
 */
export function sortChoices(): OrderChoice[] {
  return Object.entries(SORT_LABELS).map(([value, label]) => ({
    value,
    label,
  }));
}

/**
 * The sort the screen is **actually in**, with the same fallback
 * `parseFilters` applies: an unrecognised or missing `sort` is `newest`,
 * because the wardrobe is all there in a different order.
 *
 * It is this rather than `params.get(SORT_PARAM)` that a control marks, so
 * the mark is on the order the server used rather than on nothing at all.
 */
export function activeSort(params: FilterParams): string {
  const raw = params.get(SORT_PARAM);
  return raw !== null && raw in SORT_LABELS ? raw : FALLBACK_SORT;
}

/** This ordering, every filter and the view kept. */
export function withSort(
  params: FilterParams,
  sort: string,
): URLSearchParams {
  return withOneParam(
    params,
    SORT_PARAM,
    sort === FALLBACK_SORT ? null : sort,
  );
}

/**
 * The two band orders, and the labels the sheet shows.
 *
 * `vocabulary` is the user's own order — `listBands` returns the bands by
 * `tags.position`, which is the order the Your-tags screen lets them set — so
 * it is the default and says so in those terms rather than as "default".
 */
const BAND_ORDER_LABELS = {
  vocabulary: "my own order",
  count_desc: "most pieces first",
} as const;

export type BandOrder = keyof typeof BAND_ORDER_LABELS;

const FALLBACK_BAND_ORDER: BandOrder = "vocabulary";

export function bandOrderChoices(): OrderChoice[] {
  return Object.entries(BAND_ORDER_LABELS).map(([value, label]) => ({
    value,
    label,
  }));
}

export function activeBandOrder(params: FilterParams): BandOrder {
  const raw = params.get(BAND_ORDER_PARAM);
  return raw !== null && raw in BAND_ORDER_LABELS
    ? (raw as BandOrder)
    : FALLBACK_BAND_ORDER;
}

/** This band order, everything else kept. */
export function withBandOrder(
  params: FilterParams,
  order: string,
): URLSearchParams {
  return withOneParam(
    params,
    BAND_ORDER_PARAM,
    order === FALLBACK_BAND_ORDER ? null : order,
  );
}

/**
 * The bands in the order the URL asks for.
 *
 * Here rather than in `bands.ts` because it is the *same decision* as the
 * label beside it — a sheet that says "most pieces first" over a deck sorted
 * some other way is a screen caught lying — and because it needs no database:
 * the deck holds every band, each carrying its own `count`, so this re-order
 * is exact and costs no request.
 *
 * `count` descending, then the vocabulary's own order as the tiebreak, which
 * `Array.prototype.sort`'s stability gives for free. Without that second key
 * two bands of equal size would swap places between renders.
 */
export function orderBands<T extends { count: number }>(
  bands: readonly T[],
  order: BandOrder,
): T[] {
  if (order !== "count_desc") return [...bands];
  return [...bands].sort((left, right) => right.count - left.count);
}
