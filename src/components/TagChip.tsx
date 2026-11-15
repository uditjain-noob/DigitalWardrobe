"use client";

import { HitArea } from "./HitArea";
import styles from "./filters.module.css";

/**
 * One tappable chip: a value, optionally its count, and whether it is on.
 *
 * **The 44x44 guarantee is `HitArea`'s, not this component's** (NFR-8.2).
 * Chips are drawn ~28px tall by design — §2.3's `999px` radius on a strip
 * that must not eat the screen — so the tap target is a transparent overlay
 * inside the chip rather than a bigger chip. Nothing here re-implements that
 * geometry; a chip that did would measure fine and be a second copy of the
 * rule to keep in step.
 *
 * The count is `aria-hidden` and folded into the accessible name instead:
 * "linen 4" is what a screen reader would otherwise say, and "linen, 4
 * pieces" is what the chip means.
 *
 * A tag with no entry in the facets payload is drawn **uncounted** rather
 * than as a zero. "No pieces" and "not counted yet" are different things,
 * and the sheet shows counts only once it has them.
 */
export type TagChipProps = {
  label: string;
  /** From `facetCounts`. `null`/absent means not counted, not zero. */
  count?: number | null;
  /** `undefined` for a chip that is not a toggle (the active-filter row). */
  pressed?: boolean;
  /** Overrides the accessible name when the label alone is ambiguous. */
  name?: string;
  onClick: () => void;
};

function pieces(count: number): string {
  return `${count} ${count === 1 ? "piece" : "pieces"}`;
}

export function TagChip({ label, count, pressed, name, onClick }: TagChipProps) {
  const counted = typeof count === "number";
  const accessibleName =
    name ?? (counted ? `${label}, ${pieces(count as number)}` : label);

  return (
    <HitArea
      as="button"
      type="button"
      data-chip=""
      className={`${styles.chip}${pressed === true ? ` ${styles.chipOn}` : ""}`}
      aria-pressed={pressed}
      aria-label={accessibleName}
      onClick={onClick}
    >
      <span className={styles.chipLabel} data-chip-label="">
        {label}
      </span>
      {counted ? (
        <span className={styles.chipCount} aria-hidden="true">
          {count}
        </span>
      ) : null}
    </HitArea>
  );
}
