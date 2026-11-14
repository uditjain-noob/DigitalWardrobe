import { NextResponse } from "next/server";

import { DEFAULT_PAGE_SIZE } from "../../features/items/list";
import type { Sort, TagFilter } from "../../features/query/filters";
import { parseFilters } from "../../features/query/parse-filters";

/**
 * **What the four filtering routes share**, and nothing else.
 *
 * Not a route itself: Next routes `route.ts` and `page.tsx`, so a plain module
 * inside `src/app/api/` is reachable only by import — the same arrangement
 * `api/items/upload/failure.ts` already uses. It sits at the `api/` root
 * rather than under `items/` because `GET /api/search` is one of its callers.
 *
 * `src/lib/` would be the other candidate and is the wrong one: `lib/*` is
 * infrastructure behind an interface (`ObjectStore`, `Mailer`, images, jobs),
 * and this reads a *feature* (`parseFilters`). Pointing `lib` at `features`
 * inverts the one layering rule the plans rely on.
 *
 * What is deliberately **not** here: any decision about which pieces exist.
 * Every one of those lives in `src/features/query/`, where it is tested
 * against the database directly. This file turns a `URLSearchParams` into the
 * argument those functions already take, and turns the answer into JSON.
 */

/**
 * One user's private data, revalidated on every use.
 *
 * `private` keeps it out of any shared cache; `max-age=0, must-revalidate`
 * still lets the browser (and the service worker NFR-1.4 anticipates) *store*
 * it, which is only sound because the payload carries no signed storage URLs
 * — see `ItemSummary` (NFR-3.6).
 */
export const CACHE_CONTROL = "private, max-age=0, must-revalidate";

/**
 * **401, not 404**, on every route here.
 *
 * Task 12's photo route answers each refusal with an identical 404 because its
 * URL carries a photo id and a distinguishable answer would confirm that id
 * exists. None of these URLs names a row — the wardrobe, its bands and its
 * facets exist for every account — so nothing about the status is identifying,
 * and the honest answer is the one that tells the client to sign in.
 */
export function unauthorized(): NextResponse {
  return NextResponse.json({ error: "unauthorized" }, { status: 401 });
}

/**
 * A filter set from a URL, plus the page controls that are not part of it.
 *
 * `dropped` travels with it rather than being swallowed: it is the ids
 * `parseFilters` could not apply, and **every route that accepts filters
 * returns it**. A bookmarked link whose tag was deleted months ago shows the
 * wardrobe it still has (Review Focus 3), and the only thing standing between
 * that and a screen that silently shows the wrong result is this array
 * reaching the client.
 */
export type WardrobeRequest = {
  userId: string;
  filters: TagFilter[];
  sort: Sort;
  search?: string;
  limit: number;
  cursor?: string;
  dropped: string[];
};

/**
 * `tag`, `untagged`, `sort` and `q` — validated against the user's own
 * visible vocabulary — plus `limit` and `cursor` (FR-7.12).
 *
 * `limit`: absent, empty, non-numeric or non-positive all mean "no
 * preference". Anything positive is passed through and clamped to
 * `MAX_PAGE_SIZE` inside `queryItems`, so the ceiling lives in one place.
 *
 * `cursor` is opaque and only ever comes from a previous page's `nextCursor`;
 * `queryItems` treats one it did not issue as no cursor at all.
 *
 * **No `includeArchived` parameter.** FR-8.3 gives the archive its own screen
 * and its own route (`GET /api/items/archived`), so there is no query string
 * that quietly mixes archived pieces back into the wardrobe.
 */
export async function readWardrobeQuery(
  userId: string,
  params: URLSearchParams,
): Promise<WardrobeRequest> {
  const parsed = await parseFilters({ userId, params });
  const requested = Number(params.get("limit"));
  return {
    userId,
    filters: parsed.filters,
    sort: parsed.sort,
    search: parsed.search,
    limit:
      Number.isFinite(requested) && requested > 0
        ? requested
        : DEFAULT_PAGE_SIZE,
    cursor: params.get("cursor") ?? undefined,
    dropped: parsed.dropped,
  };
}

/**
 * The same question without a page — what `facetCounts`, `relaxCounts` and
 * `listBands` take, so a deck, a sheet and the grid behind them can never be
 * counting different things.
 */
export function facetQueryOf(request: WardrobeRequest): {
  userId: string;
  filters: TagFilter[];
  search?: string;
} {
  return {
    userId: request.userId,
    filters: request.filters,
    search: request.search,
  };
}
