"use client";

/**
 * The wardrobe's data, read from `GET /api/items` in the browser.
 *
 * **This is deliberately a client-side fetch rather than a server-rendered
 * list** (NFR-1.4). The grid against a JSON API is what a service worker can
 * later cache and replay offline; a server-rendered list has nothing to
 * cache but HTML that was already stale when it was sent, and would have to
 * be rebuilt as an API the first time offline mattered. The payload is
 * designed for it too: `ItemSummary.thumbnailUrl` is a stable app URL, never
 * a signed storage URL with five minutes left on it.
 *
 * ## It reads the filter set off the URL
 *
 * FR-7.12 puts the filter set in the query string, so the grid takes it from
 * there rather than from a prop. That is what makes the sheet and the grid
 * impossible to disagree: there is one filter set, the browser holds it, and
 * both read it. The alternative — the sheet handing the grid its filters —
 * has two copies and a wardrobe that can be showing one thing under a chip
 * that says another.
 *
 * **A filter change restarts the list.** It has to: a cursor is only
 * meaningful under the filter set and sort that issued it, so continuing from
 * one across a change would page through a list that no longer exists.
 */

import { useSearchParams } from "next/navigation";
import { useCallback, useEffect, useRef, useState } from "react";

import {
  filterQueryOf,
  withScopeTags,
} from "../features/query/filter-params";
import type { ItemSummary } from "../features/items/list";

/** What the grid is doing. `error` with items already shown means the *next* page failed. */
export type ItemsState = "loading" | "ready" | "error";

export type UseItems = {
  items: ItemSummary[];
  /** The matching count (FR-7.7), not the number loaded so far. */
  total: number;
  /**
   * The ids in the URL the server could not apply — a bookmark naming a tag
   * that has since been deleted (Review Focus 3).
   *
   * **Task 10 left this off deliberately** and said Task 11 would add it back
   * *with the screen that shows it*, which is what happened. The screen is
   * `NoMatches`, and it needs this from *here* rather than from `useFilters`:
   * the grid's own request is the one whose result is on screen, and the
   * decision it drives — "nothing matches your filters" versus "nothing in
   * here yet" — is wrong whenever every id in the link was dropped, because
   * then nothing was filtered and an empty result is an empty wardrobe.
   */
  dropped: string[];
  loadMore: () => void;
  hasMore: boolean;
  state: ItemsState;
  /** Start again from the first page. NFR-5.8's "Try again". */
  retry: () => void;
};

export type UseItemsInput = {
  /**
   * Tag ids applied on top of the URL's filters — the category a screen is
   * *inside*, which lives in the path (`/wardrobe/category/[tagId]`). See
   * `withScopeTags`.
   */
  scope?: readonly string[];
};

const ITEMS_ENDPOINT = "/api/items";

type ItemsPage = {
  items: ItemSummary[];
  nextCursor: string | null;
  total: number;
  dropped?: string[];
};

/** `/api/items`, carrying the URL's filters and, for a later page, a cursor. */
function endpointFor(query: string, cursor: string | null): string {
  const params = new URLSearchParams(query);
  if (cursor !== null) {
    params.set("cursor", cursor);
  }
  const search = params.toString();
  return search === "" ? ITEMS_ENDPOINT : `${ITEMS_ENDPOINT}?${search}`;
}

export function useItems(input: UseItemsInput = {}): UseItems {
  const [items, setItems] = useState<ItemSummary[]>([]);
  const [total, setTotal] = useState(0);
  const [dropped, setDropped] = useState<string[]>([]);
  const [hasMore, setHasMore] = useState(false);
  const [state, setState] = useState<ItemsState>("loading");
  const [attempt, setAttempt] = useState(0);

  // `tag`, `untagged`, `sort` and `q` only, in a canonical order, so this is
  // a value the effect below can compare: two `URLSearchParams` describing
  // the same filter set are different objects on every render. A `cursor` in
  // the URL is deliberately *not* here — paging is this hook's own state.
  // The scope — the category this screen is inside — is spliced in by
  // `withScopeTags`, so it travels with the list and a change of category
  // restarts it exactly as a change of filter does.
  const query = withScopeTags(filterQueryOf(useSearchParams()), input.scope);
  // Read by `loadMore`, which fires from a click long after the render that
  // set it, and must continue the list the user is actually looking at.
  const liveQuery = useRef(query);
  liveQuery.current = query;

  const cursor = useRef<string | null>(null);
  // One request at a time. Two cases matter: a double-tapped "show more"
  // would otherwise append the same page twice, and React's development
  // double-effect would fetch the first page twice.
  const inFlight = useRef(false);
  // Bumped whenever the list restarts, so a slow response from a request
  // that has been given up on cannot write into state that has moved on.
  // This is what keeps a filter change safe: the previous filter set's page
  // may still be in flight, and it must not land on top of the new one.
  const generation = useRef(0);

  const load = useCallback(
    async (from: string | null, forQuery: string, mine: number) => {
      inFlight.current = true;
      setState("loading");
      try {
        const response = await fetch(endpointFor(forQuery, from), {
          headers: { accept: "application/json" },
          // The route answers a signed-out request with 401, so the cookie
          // has to go with it. Same-origin is the default; it is stated
          // because this is the one thing that makes the request the user's.
          credentials: "same-origin",
        });
        if (!response.ok) {
          throw new Error(`GET ${ITEMS_ENDPOINT} answered ${response.status}`);
        }
        const page = (await response.json()) as ItemsPage;
        if (mine !== generation.current) return;
        setItems((before) =>
          from === null ? page.items : [...before, ...page.items],
        );
        setTotal(page.total);
        setDropped(page.dropped ?? []);
        cursor.current = page.nextCursor;
        setHasMore(page.nextCursor !== null);
        setState("ready");
      } catch {
        // Nothing from the failure reaches the screen: a status code or a
        // `TypeError: Failed to fetch` is not plain language (NFR-5.8), and
        // the designed screen says what to do instead. Swallowed rather than
        // logged — this runs on every wardrobe open.
        if (mine !== generation.current) return;
        setState("error");
      } finally {
        // Only the current generation owns the flag. A response from an
        // abandoned filter set arriving late must not clear the one the live
        // request is holding.
        if (mine === generation.current) {
          inFlight.current = false;
        }
      }
    },
    [],
  );

  // One token for "which list is this": the filter set, plus the retry
  // counter so "Try again" restarts even when nothing in the URL moved.
  const wanted = `${attempt} ${query}`;
  const loaded = useRef<string | null>(null);

  useEffect(() => {
    // React's development double-effect invokes this twice with the same
    // token; without this the first page would be fetched twice on every
    // wardrobe open. A *changed* token is a real restart and always proceeds,
    // in-flight request or not — the generation bump below is what makes
    // abandoning one safe.
    if (loaded.current === wanted) return;
    loaded.current = wanted;
    generation.current += 1;
    // A cursor is only meaningful under the filter set and sort that issued
    // it, so it goes with the list it belongs to.
    cursor.current = null;
    setItems([]);
    // Belongs to the filter set that is being abandoned: a notice about a
    // deleted tag must not outlive the link that named it.
    setDropped([]);
    setHasMore(false);
    void load(null, query, generation.current);
  }, [wanted, query, load]);

  const loadMore = useCallback(() => {
    if (inFlight.current || cursor.current === null) return;
    void load(cursor.current, liveQuery.current, generation.current);
  }, [load]);

  const retry = useCallback(() => {
    if (inFlight.current) return;
    setAttempt((n) => n + 1);
  }, []);

  return { items, total, dropped, loadMore, hasMore, state, retry };
}
