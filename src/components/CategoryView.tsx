"use client";

import Link from "next/link";
import { useMemo } from "react";

import type { FilterVocabulary } from "../features/query/filter-params";
import { useFilters } from "../hooks/useFilters";

import { ItemGrid } from "./ItemGrid";
import { TagChip } from "./TagChip";
import styles from "./wardrobe.module.css";

/**
 * **Inside a category** (FR-7.2): one band's pieces, with the quick filters
 * that are worth offering *here*.
 *
 * ## The category is in the path, and applied as a filter
 *
 * `/wardrobe/category/[tagId]` names it, and `withScopeTags` splices it into
 * every request this screen makes — the grid's page, the facet counts behind
 * the quick filters, and the prices on the nothing-matches screen. One splice
 * at the hooks rather than three appends at three call sites, so these three
 * can never be looking at different wardrobes.
 *
 * It is deliberately **not** an active-filter chip: a chip offers removal,
 * and removing this one would mean leaving the screen. The way out is the
 * named link back, which is the first thing on the screen.
 *
 * ## "Quick filters are the tags these pieces actually carry"
 *
 * From `facetCounts`, scoped to the category, kept where the count is above
 * zero. The zero is the whole point: that payload gives **every** visible tag
 * a key, including the ones nothing carries, because a missing key and a zero
 * are different things to draw. A strip built from the keys would offer silk
 * inside a category with no silk in it, and tapping it would empty the
 * screen — the dead end FR-7.7 exists to clean up after.
 *
 * The category's own dimension is excluded, and that is correctness rather
 * than tidiness: values of one dimension combine as FR-7.4's *any of*, so a
 * "Dresses" chip inside Shirts would *widen* the result to both. The way to
 * another category is the link back.
 */
export type CategoryViewProps = {
  /** The tag the category is. */
  tagId: string;
  /** Its name, read on the server, so the heading needs no fetch. */
  name: string;
  vocabulary: FilterVocabulary;
};

export function CategoryView({ tagId, name, vocabulary }: CategoryViewProps) {
  const scope = useMemo(() => [tagId], [tagId]);
  const { index, facets, isTagActive, toggle } = useFilters({
    vocabulary,
    counts: true,
    scope,
  });

  const bandTypeId = index.tagsById.get(tagId)?.tagTypeId;
  const quick = index.types
    .filter((type) => type.id !== bandTypeId)
    .flatMap((type) =>
      (index.tagsByType.get(type.id) ?? [])
        .filter((tag) => (facets?.[tag.id] ?? 0) > 0)
        .map((tag) => ({ type, tag, count: facets?.[tag.id] ?? 0 })),
    );

  return (
    <>
      <p className={styles.back}>
        <Link href="/wardrobe">All categories</Link>
      </p>
      <h1>{name}</h1>
      {quick.length === 0 ? null : (
        <div className={styles.quickFilters} aria-label="Quick filters">
          {quick.map(({ type, tag, count }) => (
            <TagChip
              key={tag.id}
              label={tag.name}
              count={count}
              pressed={isTagActive(tag.id)}
              onClick={() => toggle(type.id, tag.id)}
            />
          ))}
        </div>
      )}
      <ItemGrid vocabulary={vocabulary} scope={scope} />
    </>
  );
}
