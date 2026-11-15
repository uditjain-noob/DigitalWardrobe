"use client";

import type {
  FilterVocabulary,
  VocabularyIndex,
} from "../features/query/filter-params";
import type { TagFilter } from "../features/query/filters";
import { type RelaxOffer, useFilters } from "../hooks/useFilters";

import { droppedNotice } from "./FilterChips";
import styles from "./wardrobe.module.css";

/**
 * **Nothing matches — and here is the price of each way out** (FR-7.7).
 *
 * The screen the UI design lists as one of its twelve additions, with the
 * reason: *"an empty result is a dead end without it."* An apology plus a
 * Clear-all button makes the user throw away a filter set they probably
 * wanted most of; a priced offer per filter lets them give up the one that
 * cost them the result.
 *
 * Three things are on it, in this order:
 *
 * 1. **what you do own** — the best offer, said as a fact about the wardrobe
 *    rather than as a button, because that is the sentence that tells the
 *    user whether the filter or the wardrobe is the problem;
 * 2. **one offer per applied filter**, each carrying its own count
 *    (`relaxCounts`, one statement, so no two of these numbers can come from
 *    different snapshots);
 * 3. **Clear all, last** — the blunt instrument, never the first thing
 *    offered.
 *
 * ## Where the numbers come from, and why not from here
 *
 * `relaxCounts` prices dropping *just one* filter, with the search term left
 * applied in every count. So "Without winter — 4 pieces" is exactly what the
 * grid would show after the tap, and an offer can never be worth less than
 * it says. This component computes no count of its own.
 *
 * ## An offer it refuses to make
 *
 * Inside a category the scoped tag is applied as a filter too
 * (`withScopeTags`), and if the URL also names a tag of that same dimension
 * the two arrive as *one* any-of filter. Dropping it would mean leaving the
 * category, which this screen cannot do — the way out of a category is its
 * own back link — and the count would be for dropping both. So an offer that
 * names a scoped id is not shown at all: a missing offer is a smaller lie
 * than a priced one that does something else.
 */
export type NoMatchesProps = {
  vocabulary: FilterVocabulary;
  /**
   * The URL ids the server could not apply, from the request whose result is
   * empty. A deleted tag is the one explanation the user cannot work out
   * from the screen.
   */
  dropped: string[];
  /** The category this screen is inside, if any. */
  scope?: readonly string[];
};

/**
 * Whether two filters are the same dimension's — the relax offers come from
 * the server and the chips from the URL, so they are never the same object
 * even when they say the same thing.
 */
function same(a: TagFilter, b: TagFilter): boolean {
  return a.tagTypeId === b.tagTypeId && "untagged" in a === "untagged" in b;
}

/** "silk", "linen or cotton", "nothing in Season" — values, not dimensions. */
function valuePhrase(filter: TagFilter, index: VocabularyIndex): string {
  const type = index.typesById.get(filter.tagTypeId);
  if ("untagged" in filter) {
    return `nothing in ${type?.name ?? "a removed dimension"}`;
  }
  return filter.tagIds
    .map((id) => index.tagsById.get(id)?.name ?? "a removed tag")
    .join(" or ");
}

function pieces(count: number): string {
  return `${count} ${count === 1 ? "piece" : "pieces"}`;
}

/**
 * The lead sentence: **what you do own**, from the offer that reaches the
 * most pieces.
 *
 * Three shapes, because one phrasing cannot stay honest across them. The
 * ordinary case reads the kept filters as adjectives — "4 silk pieces" —
 * which only works while every kept filter names values; an `untagged` one
 * does not fit there, so that case says the same thing without pretending to
 * be a noun phrase. And when no single filter is the problem, there is
 * nothing to own and the screen says so.
 */
function ownedLine(
  best: RelaxOffer | undefined,
  kept: TagFilter[],
  index: VocabularyIndex,
): string {
  if (best === undefined) {
    return "Nothing in your wardrobe carries any of these, so no single filter is the one to drop.";
  }
  const missing = valuePhrase(best.filter, index);
  const none =
    best.count === 1 ? "but it is not" : "but none of them is";
  if (kept.some((filter) => "untagged" in filter)) {
    return `${pieces(best.count)} match every filter here except ${missing}.`;
  }
  const adjectives = kept
    .map((filter) => valuePhrase(filter, index))
    .join(" ");
  const subject =
    adjectives === ""
      ? pieces(best.count)
      : `${best.count} ${adjectives} ${best.count === 1 ? "piece" : "pieces"}`;
  return `You own ${subject}, ${none} ${missing}.`;
}

/** Offers the best way out first; a dead end is still priced, but inert. */
function sortOffers(offers: RelaxOffer[]): RelaxOffer[] {
  return [...offers].sort((a, b) => b.count - a.count);
}

export function NoMatches({ vocabulary, dropped, scope }: NoMatchesProps) {
  const { filters, index, relax, clearOne, clear } = useFilters({
    vocabulary,
    relax: true,
    scope,
  });

  const scoped = new Set(scope ?? []);
  const offers = sortOffers(
    (relax ?? []).filter(
      (offer) =>
        "untagged" in offer.filter ||
        !offer.filter.tagIds.some((id) => scoped.has(id)),
    ),
  );
  const best = offers.find((offer) => offer.count > 0);
  const kept =
    best === undefined
      ? []
      : filters.filter((filter) => !same(filter, best.filter));
  const notice = droppedNotice(dropped.length);

  return (
    <div className={styles.centred}>
      <div className={styles.mark} aria-hidden="true">
        ∅
      </div>
      <h2>Nothing matches all of these</h2>
      {notice === null ? null : <p className={styles.quiet}>{notice}</p>}
      <p>{ownedLine(best, kept, index)}</p>
      <div className={styles.actions}>
        {offers.map((offer) => (
          <button
            key={`${offer.filter.tagTypeId}:${"untagged" in offer.filter}`}
            className={`${styles.action} ${styles.ghost}`}
            type="button"
            // A way out worth nothing is still worth saying: it tells the
            // user this filter is not the one costing them the result.
            disabled={offer.count === 0}
            onClick={() => clearOne(offer.filter)}
          >
            {offer.count === 0
              ? `Without ${valuePhrase(offer.filter, index)} — still nothing`
              : `Without ${valuePhrase(offer.filter, index)} — ${pieces(
                  offer.count,
                )}`}
          </button>
        ))}
        {filters.length === 0 ? null : (
          <button className={styles.textAction} type="button" onClick={clear}>
            {/* A counted action, per §2.4: the control says the size of what
                it is about to throw away. */}
            Clear all {filters.length}{" "}
            {filters.length === 1 ? "filter" : "filters"}
          </button>
        )}
      </div>
    </div>
  );
}
