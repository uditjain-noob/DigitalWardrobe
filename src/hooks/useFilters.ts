"use client";

/**
 * **The filter set, held in the URL** (FR-7.12).
 *
 * Nothing here keeps a filter in React state, and that is the whole design:
 * FR-7.12 wants a filtered view to be reachable again by its URL, so the URL
 * is the state and the screen is a function of it. The bookmark, the back
 * button and a link pasted to yourself all then work without a line of code
 * aimed at any of them, and `useItems` beside it reads the same URL rather
 * than being handed the filters by a component that might have a different
 * idea of what is on screen.
 *
 * ## Where the footer's number comes from
 *
 * `matchCount` has no source in the facets payload: `facetCounts` answers
 * with a count per *tag*, which is the number for each chip and not the
 * number of pieces the whole filter set reaches. `queryItems` knows that
 * number — it returns `total` beside the page — so the cheapest honest answer
 * is `GET /api/items?<filters>&limit=1`: one row fetched, the real total, and
 * `queryItems`' signature untouched (CLAUDE.md freezes it, and plan 4 reuses
 * it).
 *
 * ### "counts the result before applying" — reconciled with FR-7.12
 *
 * The plan asks the footer to count the result *before* the filter is
 * applied, which is the right shape for a sheet whose ticks are local and
 * commit on a button. With the state in the URL that sheet does not exist: a
 * tick is applied the moment it is made, the grid behind the sheet has
 * already re-fetched, and the back button already undoes it. So the primary
 * action is a *count plus a dismissal* — "Show 9 pieces" closes the sheet
 * over a grid that is already showing exactly those 9. The number is
 * therefore the count of the filter set as it stands, which is the same
 * number the plan wanted, arrived at without a second, uncommitted copy of
 * the filter state for the two to disagree about.
 *
 * ## When it asks for counts at all
 *
 * Only when something is looking at them: the sheet is open, or the URL
 * carries filters (in which case the filter button shows the live count
 * §2.4 asks for). The default wardrobe open — no filters, sheet shut — costs
 * no request; `useItems` is already fetching the grid beside it.
 *
 * The nothing-matches screen (`relax`) is the one caller that wants the
 * aggregates and **not** the total: its total is zero, which is the reason it
 * is on screen, so it asks the facets route only.
 */

import { usePathname, useRouter, useSearchParams } from "next/navigation";
import { useCallback, useEffect, useMemo, useState } from "react";

import {
  filterQueryOf,
  groupTagFilters,
  hasFilterParams,
  indexVocabulary,
  isTagActive,
  isUntaggedActive,
  withoutFilter,
  withoutFilters,
  withTagToggled,
  withScopeTags,
  withUntaggedToggled,
  type FilterVocabulary,
  type VocabularyIndex,
} from "../features/query/filter-params";
import type { TagFilter } from "../features/query/filters";

/**
 * One priced way out of an empty result (FR-7.7): drop this filter, see this
 * many pieces. `relaxCounts`' answer, as the facets route renames it — in
 * that payload `dropped` already means the URL ids that could not be applied
 * at all.
 */
export type RelaxOffer = {
  filter: TagFilter;
  count: number;
};

export type UseFilters = {
  /** The URL's filters, grouped by dimension (FR-7.4). */
  filters: TagFilter[];
  /** The vocabulary the sheet may offer — hidden and outfit-only dropped. */
  index: VocabularyIndex;
  /** Pieces each tag would still reach given the *other* filters (FR-7.3). */
  facets: Record<string, number> | null;
  /**
   * What dropping each applied filter on its own would give (FR-7.7), or
   * `null` when nobody asked — which is not the same as "no way out".
   */
  relax: RelaxOffer[] | null;
  /** Pieces the whole filter set reaches, or `null` while unknown. */
  matchCount: number | null;
  /**
   * Ids the server could not apply — a bookmark naming a deleted tag
   * (Review Focus 3). Ids, not names: a deleted tag has no name left.
   */
  dropped: string[];
  isTagActive: (tagId: string) => boolean;
  isUntaggedActive: (tagTypeId: string) => boolean;
  toggle: (tagTypeId: string, tagId: string) => void;
  toggleUntagged: (tagTypeId: string) => void;
  clear: () => void;
  clearOne: (filter: TagFilter) => void;
};

export type UseFiltersInput = {
  vocabulary: FilterVocabulary;
  /**
   * Whether the caller is showing counts right now. Counts are also fetched
   * whenever the URL carries filters, so this is "the sheet is open", not
   * "counts are wanted at all".
   */
  counts?: boolean;
  /**
   * Whether the caller is drawing the nothing-matches screen and needs the
   * price of each way out. Separate from `counts` because the two surfaces
   * never coexist — a sheet is open over a grid, and this is the grid having
   * nothing in it — and because this one is paid *after* the grid comes back
   * empty rather than on every filtered open.
   */
  relax?: boolean;
  /**
   * Tag ids applied on top of the URL's filters — the category the screen is
   * inside. The same splice `useItems` makes, so the chips and the grid
   * behind them count one wardrobe (`withScopeTags`).
   */
  scope?: readonly string[];
};

const ITEMS_ENDPOINT = "/api/items";
const FACETS_ENDPOINT = "/api/items/facets";

type Counts = {
  /** `null` when the sheet is shut: not counted, which is not the same as all zero. */
  facets: Record<string, number> | null;
  /** `null` when nobody is drawing a way out of an empty result. */
  relax: RelaxOffer[] | null;
  /** `null` when nothing on screen shows a total. */
  total: number | null;
  dropped: string[];
};

type FacetsPayload = {
  facets?: Record<string, number>;
  relax?: RelaxOffer[];
  dropped?: string[];
};
type PagePayload = { total?: number; dropped?: string[] };

function withQuery(endpoint: string, query: string): string {
  return query === "" ? endpoint : `${endpoint}?${query}`;
}

export function useFilters(input: UseFiltersInput): UseFilters {
  const params = useSearchParams();
  const router = useRouter();
  const pathname = usePathname();

  const index = useMemo(
    () => indexVocabulary(input.vocabulary),
    [input.vocabulary],
  );

  // A string, so the effect below compares by value: two `URLSearchParams`
  // describing the same filter set are different objects every render.
  const query = withScopeTags(filterQueryOf(params), input.scope);
  const filtered = hasFilterParams(params);
  // The per-tag counts are two aggregate statements and are only drawn on the
  // open sheet, so they are asked for only when it is open. The *total* is
  // also what the filter button's live count shows (§2.4), and it is one
  // `count(*)` — so it is asked for whenever the URL carries filters.
  const wantFacets = input.counts === true;
  // The relax counts come from the same route as the facets, so wanting
  // either is what issues that request.
  const wantRelax = input.relax === true;
  const wantAggregates = wantFacets || wantRelax;
  // Nothing-matches already knows its total: it is zero, which is why that
  // screen is on. Asking for it again would be a round trip to be told so.
  const wantTotal = wantFacets || (filtered && !wantRelax);
  const wanted = wantAggregates || wantTotal;

  const [counts, setCounts] = useState<Counts | null>(null);

  const filters = useMemo(
    () => groupTagFilters(params, index),
    [params, index],
  );

  useEffect(() => {
    if (!wanted) {
      setCounts(null);
      return;
    }
    // Not a cancelled request — `fetch` is left to finish — but a flag that
    // stops a response from the previous filter set writing into state that
    // has moved on, which is the same guarantee `useItems`' generation
    // counter gives its list.
    let live = true;
    void (async () => {
      try {
        const page = new URLSearchParams(query);
        // One row: only `total` is wanted, and asking for a default page of
        // summaries to read one number off it is a page nobody renders.
        page.set("limit", "1");
        const ask = (endpoint: string, search: string) =>
          fetch(withQuery(endpoint, search), {
            headers: { accept: "application/json" },
            credentials: "same-origin",
          });
        const [pageResponse, facetsResponse] = await Promise.all([
          wantTotal ? ask(ITEMS_ENDPOINT, page.toString()) : null,
          wantAggregates ? ask(FACETS_ENDPOINT, query) : null,
        ]);
        if (pageResponse?.ok === false || facetsResponse?.ok === false) {
          throw new Error("counts unavailable");
        }
        const pageBody = ((await pageResponse?.json()) ?? {}) as PagePayload;
        const facetsBody = ((await facetsResponse?.json()) ??
          {}) as FacetsPayload;
        if (!live) return;
        setCounts({
          facets: wantFacets ? facetsBody.facets ?? {} : null,
          relax: wantRelax ? facetsBody.relax ?? [] : null,
          total: wantTotal ? pageBody.total ?? 0 : null,
          // Either route answers with it and they cannot disagree: they parse
          // the same query string through the same `parseFilters`.
          dropped: pageBody.dropped ?? facetsBody.dropped ?? [],
        });
      } catch {
        // No count rather than a wrong one. The sheet's primary action then
        // says "Show these pieces" instead of a number it cannot stand
        // behind, and the grid shows NFR-5.8's own failure state — this is
        // not the place to report a dropped connection twice.
        if (live) setCounts(null);
      }
    })();
    return () => {
      live = false;
    };
  }, [query, wanted, wantFacets, wantRelax, wantAggregates, wantTotal]);

  const go = useCallback(
    (next: URLSearchParams) => {
      const search = next.toString();
      // `push`, not `replace`: each tick is a step the back button undoes,
      // which is the behaviour FR-7.12's addressable filters imply.
      // `scroll: false` because the grid behind the sheet is being filtered,
      // not navigated — jumping to the top loses the user's place.
      router.push(search === "" ? pathname : `${pathname}?${search}`, {
        scroll: false,
      });
    },
    [router, pathname],
  );

  return {
    filters,
    index,
    facets: counts?.facets ?? null,
    relax: counts?.relax ?? null,
    matchCount: counts?.total ?? null,
    dropped: counts?.dropped ?? [],
    isTagActive: useCallback((tagId) => isTagActive(params, tagId), [params]),
    isUntaggedActive: useCallback(
      (tagTypeId) => isUntaggedActive(params, tagTypeId),
      [params],
    ),
    // `tagTypeId` is part of the signature the plan froze and is not needed
    // to write the URL — a tag id identifies its own dimension. It is kept
    // because plan 4's outfit filtering calls the same hook, and a caller
    // that has to look a tag's type up to tick it is a caller that can get
    // it wrong.
    toggle: useCallback(
      (_tagTypeId: string, tagId: string) => go(withTagToggled(params, tagId)),
      [go, params],
    ),
    toggleUntagged: useCallback(
      (tagTypeId: string) => go(withUntaggedToggled(params, tagTypeId)),
      [go, params],
    ),
    clear: useCallback(() => go(withoutFilters(params)), [go, params]),
    clearOne: useCallback(
      (filter: TagFilter) => go(withoutFilter(params, filter)),
      [go, params],
    ),
  };
}
