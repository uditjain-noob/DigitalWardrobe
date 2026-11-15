"use client";

import type { TagFilter } from "../features/query/filters";
import type { VocabularyIndex } from "../features/query/filter-params";

import { HitArea } from "./HitArea";
import styles from "./filters.module.css";

/**
 * **The active-filter row** (FR-7.6, §2.4: "removable chips plus one Clear").
 *
 * On the wardrobe screen, not inside the sheet — a filter you cannot see
 * without opening a sheet is a wardrobe that looks wrong for no visible
 * reason, which is the same failure the UI design records for a vanished
 * category band.
 *
 * **One chip per dimension, not per value.** FR-7.4 makes "any Fabric in
 * [linen, cotton]" one filter; splitting it into two chips would offer the
 * user two removals for one thing and leave "cotton" behind looking like a
 * filter they did not set. So a chip reads "Fabric: linen or cotton" — the
 * rule, spelled out — and removing it removes the dimension's whole filter.
 *
 * ## The dropped notice
 *
 * `dropped` is the ids `parseFilters` could not apply, and this is where they
 * reach the screen. Without it, a bookmarked "Fabric = linen" whose tag was
 * deleted months later shows the wardrobe under one fewer chip than the link
 * asked for, which is indistinguishable from a filter that matched more than
 * expected.
 *
 * The copy names nothing. **It cannot:** the commonest reason an id is
 * dropped is that the row is gone, and a deleted tag has no name left (see
 * `parse-filters.ts`). Printing the id instead would put a uuid on a screen,
 * which is not plain language (NFR-5.8). So it says what happened and leaves
 * the rest of the filter visible beside it, which is the actionable part.
 */
export type FilterChipsProps = {
  filters: TagFilter[];
  index: VocabularyIndex;
  dropped: string[];
  onRemove: (filter: TagFilter) => void;
  onClear: () => void;
};

/** "Fabric: linen or cotton", "Style: not tagged" — FR-7.4 in words. */
export function filterLabel(filter: TagFilter, index: VocabularyIndex): string {
  const type = index.typesById.get(filter.tagTypeId);
  const dimension = type?.name ?? "A removed dimension";
  if ("untagged" in filter) {
    return `${dimension}: not tagged`;
  }
  const names = filter.tagIds.map(
    (id) => index.tagsById.get(id)?.name ?? "a removed tag",
  );
  return `${dimension}: ${names.join(" or ")}`;
}

export function droppedNotice(count: number): string | null {
  if (count <= 0) return null;
  return count === 1
    ? "One filter was removed: what it named is no longer in your vocabulary."
    : `${count} filters were removed: what they named is no longer in your vocabulary.`;
}

export function FilterChips({
  filters,
  index,
  dropped,
  onRemove,
  onClear,
}: FilterChipsProps) {
  const notice = droppedNotice(dropped.length);
  if (filters.length === 0 && notice === null) {
    return null;
  }

  return (
    <div className={styles.active}>
      {notice === null ? null : <p className={styles.notice}>{notice}</p>}
      {filters.length === 0 ? null : (
        <div className={styles.activeRow}>
          <ul className={styles.chips} aria-label="Active filters">
            {filters.map((filter) => {
              const label = filterLabel(filter, index);
              return (
                <li key={`${filter.tagTypeId}:${"untagged" in filter}`}>
                  <HitArea
                    as="button"
                    type="button"
                    data-chip=""
                    className={`${styles.chip} ${styles.chipOn}`}
                    aria-label={`Remove ${label}`}
                    onClick={() => onRemove(filter)}
                  >
                    <span className={styles.chipLabel} data-chip-label="">
                      {label}
                    </span>
                    <span className={styles.chipRemove} aria-hidden="true">
                      ×
                    </span>
                  </HitArea>
                </li>
              );
            })}
          </ul>
          {/* One Clear beside the chips, not one per chip. */}
          <button
            className={styles.clear}
            type="button"
            onClick={onClear}
          >
            Clear
          </button>
        </div>
      )}
    </div>
  );
}
