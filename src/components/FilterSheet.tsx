"use client";

import { useState, type ReactNode } from "react";

import type { FilterVocabulary } from "../features/query/filter-params";
import { useFilters } from "../hooks/useFilters";

import { FilterChips } from "./FilterChips";
import { HitArea } from "./HitArea";
import { TagChip } from "./TagChip";
import styles from "./filters.module.css";

/**
 * **Filtering, as it appears on the wardrobe screen** (FR-7.3–FR-7.6,
 * FR-7.12): the filter button, the active-filter row under it, and the
 * full-height sheet over the whole vocabulary.
 *
 * All three are one component because all three are one state — the URL —
 * and splitting them would mean three readers of it that can disagree about
 * what is applied. §2.4 lists them as three objects because they are drawn
 * as three; `useFilters` is why they cannot drift.
 *
 * ## The vocabulary arrives as a prop
 *
 * The sheet needs names, grouping and order; `GET /api/items/facets` answers
 * with `Record<tagId, number>` and has none of those. So the wardrobe's
 * server component reads it with `listTagTypes` and `listTags` — the one
 * vocabulary read path (CLAUDE.md) — and hands it down. `indexVocabulary`
 * then drops hidden (FR-5.4) and outfit-only (FR-5.8) dimensions, matching
 * `parseFilters` exactly: a chip outside that set would be tappable and its
 * filter then dropped on the server, which is a screen that disagrees with
 * the tap that made it.
 *
 * ## The logic sentence is a requirement, not decoration
 *
 * "Pick several within a group to widen; across groups to narrow" is FR-7.4
 * made visible. The UI design records it as one of the twelve places the
 * design goes beyond the spec, with the reason: the any-of/all-of rule is
 * invisible and guessed wrong.
 *
 * ## Why every group is drawn, including the empty ones
 *
 * Three of the five shipped dimensions arrive with no values of their own
 * (Colour, Pattern, General). Their "not tagged" chip is still the answer to
 * FR-7.5's question — what have I not described yet — and it is the one
 * filter that is *most* useful on an empty dimension.
 *
 * ## The bar takes passengers
 *
 * §2.4 describes one bar carrying the filter button "in every wardrobe
 * state", and Task 14 put two more controls in it — the search entry point
 * and the sort sheet. They arrive as `children` rather than being imported
 * here, because this component owns the bar and not its contents: the
 * category screen wants a different set, and plan 4's outfit library will
 * want another. The alternative — this file importing `SortSheet` and a link
 * to `/search` — makes the filter sheet the place every later screen's
 * chrome has to be negotiated.
 */
export type FilterSheetProps = {
  vocabulary: FilterVocabulary;
  /** Further controls for the same bar, drawn after the filter button. */
  children?: ReactNode;
};

export function FilterSheet({ vocabulary, children }: FilterSheetProps) {
  const [open, setOpen] = useState(false);
  const {
    filters,
    index,
    facets,
    matchCount,
    dropped,
    isTagActive,
    isUntaggedActive,
    toggle,
    toggleUntagged,
    clear,
    clearOne,
  } = useFilters({ vocabulary, counts: open });

  // §2.4: the filter button shows a live count when filters are on. The
  // number is the matching one — the count of what is on screen — and it is
  // simply absent until known rather than standing in for something else: a
  // badge that sometimes means "pieces" and sometimes "filters" is a badge
  // nobody can read.
  const buttonName =
    matchCount === null
      ? "Filter"
      : `Filter, ${matchCount} ${matchCount === 1 ? "piece" : "pieces"}`;

  return (
    <div className={styles.filters}>
      <div className={styles.bar}>
        <button
          className={styles.filterButton}
          type="button"
          aria-label={buttonName}
          aria-expanded={open}
          onClick={() => setOpen(true)}
        >
          <span>Filter</span>
          {matchCount === null ? null : (
            <span className={styles.badge} aria-hidden="true">
              {matchCount}
            </span>
          )}
        </button>
        {children}
      </div>

      <FilterChips
        filters={filters}
        index={index}
        dropped={dropped}
        onRemove={clearOne}
        onClear={clear}
      />

      {open ? (
        <div
          className={styles.overlay}
          role="dialog"
          aria-modal="true"
          aria-label="Filter your wardrobe"
        >
          <div className={styles.sheet}>
            <header className={styles.sheetHead}>
              <h2>Filter</h2>
              <HitArea
                as="button"
                type="button"
                className={styles.close}
                aria-label="Close filters"
                onClick={() => setOpen(false)}
              >
                <span aria-hidden="true">×</span>
              </HitArea>
            </header>

            <p className={styles.logic}>
              Pick several within a group to widen; across groups to narrow.
            </p>

            <div className={styles.groups}>
              {index.types.map((type) => (
                <section className={styles.group} data-group="" key={type.id}>
                  <h3 className={styles.groupName} data-group-name="">
                    {type.name}
                  </h3>
                  <div className={styles.chips}>
                    <TagChip
                      label="Not tagged"
                      name={`Not tagged in ${type.name}`}
                      pressed={isUntaggedActive(type.id)}
                      onClick={() => toggleUntagged(type.id)}
                    />
                    {(index.tagsByType.get(type.id) ?? []).map((tag) => (
                      <TagChip
                        key={tag.id}
                        label={tag.name}
                        count={facets === null ? null : facets[tag.id] ?? null}
                        pressed={isTagActive(tag.id)}
                        onClick={() => toggle(type.id, tag.id)}
                      />
                    ))}
                  </div>
                </section>
              ))}
            </div>

            <footer className={styles.sheetFoot}>
              {/*
                A counted action, per §2.4 — and a dismissal, not a commit:
                with the filter set in the URL (FR-7.12) every tick is already
                applied, so this closes the sheet over a grid that is already
                showing exactly these pieces. See `useFilters` for why that is
                the same number the plan asked the footer to show.
              */}
              <button
                className={styles.primary}
                type="button"
                onClick={() => setOpen(false)}
              >
                {matchCount === null
                  ? "Show these pieces"
                  : `Show ${matchCount} ${matchCount === 1 ? "piece" : "pieces"}`}
              </button>
              {filters.length === 0 ? null : (
                <button
                  className={styles.ghost}
                  type="button"
                  onClick={clear}
                >
                  Clear all
                </button>
              )}
            </footer>
          </div>
        </div>
      ) : null}
    </div>
  );
}
