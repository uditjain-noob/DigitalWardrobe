"use client";

import { useSearchParams } from "next/navigation";

import {
  countFilterParams,
  sortLabel,
  SORT_PARAM,
  type FilterVocabulary,
} from "../features/query/filter-params";
import { useItems } from "../hooks/useItems";

import { EmptyWardrobe } from "./EmptyWardrobe";
import { ItemTile } from "./ItemTile";
import { LoadFailed } from "./LoadFailed";
import { NoMatches } from "./NoMatches";
import styles from "./wardrobe.module.css";

/** "1,000 pieces", not "1000 pieces". */
const COUNT = new Intl.NumberFormat("en-GB");

/**
 * FR-7.7's count — the *matching* count since plan 2, which is the same
 * sentence with a different number — and the order it is in (FR-7.9).
 *
 * **The order is read, not assumed.** This line said "newest first"
 * unconditionally while nothing could change the sort; Task 10 made `sort`
 * reachable from the URL, at which point a label nobody had revisited became
 * a sentence the screen could be caught lying in. `sortLabel` applies the
 * same fallback `parseFilters` does, so an unrecognised sort reads "newest
 * first" *because that is the order the server used*.
 */
export function countLine(total: number, sort?: string | null): string {
  const pieces = total === 1 ? "piece" : "pieces";
  return `${COUNT.format(total)} ${pieces}, ${sortLabel(sort)}`;
}

/**
 * The wardrobe, as a grid of pieces (FR-7.1) — Swatch Deck's "Everything",
 * and the body of every category screen.
 *
 * Five states, all of them designed: loading, the grid, a load failure, the
 * empty wardrobe, and nothing-matches.
 *
 * **The last two are not interchangeable, and `dropped` is what separates
 * them.** "Nothing matches your filters" over an empty wardrobe is a lie
 * about the cause; so is "nothing in here yet" under three active chips. The
 * awkward case is a bookmarked link whose tags have since been deleted: the
 * URL still carries filters, the server applied none of them, and the honest
 * screen is the empty wardrobe. So the test is what the server *applied* —
 * the URL's filters minus the ones it dropped — plus the category this grid
 * may be scoped to.
 */
export type ItemGridProps = {
  /**
   * The vocabulary, for the one state that has to name a filter: the
   * nothing-matches screen prices dropping each one, and a price needs the
   * tag's name. Handed down from the server component that already read it
   * (`filterVocabulary`), because CLAUDE.md allows exactly one way to read
   * the vocabulary and it is not a client fetch.
   */
  vocabulary: FilterVocabulary;
  /** The category this grid is inside, if any — see `withScopeTags`. */
  scope?: readonly string[];
};

export function ItemGrid({ vocabulary, scope }: ItemGridProps) {
  const params = useSearchParams();
  const { items, total, dropped, loadMore, hasMore, state, retry } = useItems({
    scope,
  });

  // A first load that failed has nothing to show behind the message.
  if (items.length === 0) {
    if (state === "error") return <LoadFailed onRetry={retry} />;
    if (state === "loading") {
      return <p className={styles.quiet}>Opening your wardrobe…</p>;
    }
    const applied = countFilterParams(params) - dropped.length;
    return applied > 0 || (scope?.length ?? 0) > 0 ? (
      <NoMatches vocabulary={vocabulary} dropped={dropped} scope={scope} />
    ) : (
      <EmptyWardrobe />
    );
  }

  const remaining = Math.max(total - items.length, 0);

  return (
    <>
      <p className={styles.count}>
        {countLine(total, params.get(SORT_PARAM))}
      </p>
      <ul className={styles.grid}>
        {items.map((item) => (
          <ItemTile key={item.id} item={item} />
        ))}
      </ul>
      {/*
        A failure *after* the first page keeps what was already loaded on
        screen — throwing away forty tiles because the forty-first page did
        not arrive would be the app losing the user's place over a dropped
        connection.
      */}
      {state === "error" ? <LoadFailed onRetry={retry} /> : null}
      {hasMore && state !== "error" ? (
        <div className={styles.actions}>
          <button
            className={`${styles.action} ${styles.ghost}`}
            type="button"
            onClick={loadMore}
            disabled={state === "loading"}
          >
            {/* A counted action, per the design system: the control says the
                size of what it is about to do. */}
            {state === "loading"
              ? "Fetching…"
              : `Show ${COUNT.format(remaining)} more`}
          </button>
        </div>
      ) : null}
    </>
  );
}
