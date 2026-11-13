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
 */

import { useCallback, useEffect, useRef, useState } from "react";

import type { ItemSummary } from "../features/items/list";

/** What the grid is doing. `error` with items already shown means the *next* page failed. */
export type ItemsState = "loading" | "ready" | "error";

export type UseItems = {
  items: ItemSummary[];
  /** The whole wardrobe's size (FR-7.7), not the number loaded so far. */
  total: number;
  loadMore: () => void;
  hasMore: boolean;
  state: ItemsState;
  /** Start again from the first page. NFR-5.8's "Try again". */
  retry: () => void;
};

const ITEMS_ENDPOINT = "/api/items";

type ItemsPage = {
  items: ItemSummary[];
  nextCursor: string | null;
  total: number;
};

export function useItems(): UseItems {
  const [items, setItems] = useState<ItemSummary[]>([]);
  const [total, setTotal] = useState(0);
  const [hasMore, setHasMore] = useState(false);
  const [state, setState] = useState<ItemsState>("loading");
  const [attempt, setAttempt] = useState(0);

  const cursor = useRef<string | null>(null);
  // One request at a time. Two matter: React's development double-effect
  // would otherwise fetch the first page twice, and a double-tapped "show
  // more" would append the same page twice.
  const inFlight = useRef(false);
  // Bumped whenever the list restarts, so a slow response from a request
  // that has been given up on cannot write into state that has moved on.
  const generation = useRef(0);

  const load = useCallback(async (from: string | null) => {
    if (inFlight.current) return;
    inFlight.current = true;
    const mine = generation.current;
    setState("loading");
    try {
      const url =
        from === null
          ? ITEMS_ENDPOINT
          : `${ITEMS_ENDPOINT}?cursor=${encodeURIComponent(from)}`;
      const response = await fetch(url, {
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
      inFlight.current = false;
    }
  }, []);

  useEffect(() => {
    void load(null);
  }, [load, attempt]);

  const loadMore = useCallback(() => {
    if (inFlight.current || cursor.current === null) return;
    void load(cursor.current);
  }, [load]);

  const retry = useCallback(() => {
    if (inFlight.current) return;
    generation.current += 1;
    cursor.current = null;
    setItems([]);
    setHasMore(false);
    setAttempt((n) => n + 1);
  }, []);

  return { items, total, loadMore, hasMore, state, retry };
}
