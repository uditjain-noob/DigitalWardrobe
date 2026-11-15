"use client";

import { usePathname, useRouter, useSearchParams } from "next/navigation";
import { useState } from "react";

import {
  activeBandOrder,
  activeSort,
  bandOrderChoices,
  sortChoices,
  sortLabel,
  withBandOrder,
  withSort,
  type OrderChoice,
} from "../features/query/filter-params";

import { HitArea } from "./HitArea";
import styles from "./filters.module.css";

/**
 * **The Sorting screen** (FR-7.9, and UI design §6's "Category band
 * ordering") — the order pieces are in, and the order the bands are in,
 * offered side by side as §3 lists them: *"Sorting — pieces and categories"*.
 *
 * ## It is the filter sheet's object, reusing the filter sheet's clothes
 *
 * Same control in the wardrobe bar, same full-height overlay, same stylesheet
 * (`filters.module.css`). That is not laziness about CSS: a sort sheet drawn
 * as a different kind of surface from the filter sheet beside it would say
 * the two do different kinds of thing, and they do not — both narrow or
 * arrange the one wardrobe behind them, and both are reached from the same
 * bar in every wardrobe state (§2.4).
 *
 * ## Both orderings live in the URL, and the builders are not re-written here
 *
 * `withSort` and `withBandOrder` come from `filter-params`, which is where
 * `SORT_PARAM` and `BAND_ORDER_PARAM` are each declared exactly once. A
 * control that assembled the query string itself is how a sort comes to clear
 * the filter set — the converse of the bug `08ae168` fixed — and it is
 * invisible until somebody sorts a filtered wardrobe.
 *
 * The default of each ordering is the *absence* of its parameter, so a link
 * to the wardrobe never carries a value meaning "as it comes".
 *
 * ## Why a radiogroup and not the segmented switch's `aria-pressed`
 *
 * `ViewSwitch` uses two pressed buttons because its two halves are two ways
 * of drawing one thing. Here there are four mutually exclusive answers to
 * one question, which is what a radio group is for — and it is what makes
 * "exactly one is marked" a fact assistive technology can convey, rather than
 * four independent toggles that happen to look right.
 *
 * ## It applies on the tap, and the sheet stays open
 *
 * The same argument `useFilters` makes about the filter sheet: with the state
 * in the URL there is no uncommitted copy to commit, so a tap re-orders the
 * wardrobe behind the sheet immediately and the footer's button is a
 * dismissal. Two orderings can therefore be set in one visit, and the back
 * button undoes each tap.
 */
export function SortSheet() {
  const [open, setOpen] = useState(false);
  const params = useSearchParams();
  const router = useRouter();
  const pathname = usePathname();

  const sort = activeSort(params);
  const bands = activeBandOrder(params);

  const go = (next: URLSearchParams) => {
    const search = next.toString();
    // `push` and `scroll: false`, exactly as a filter tick: each ordering is
    // a step the back button undoes, and the wardrobe is being re-ordered in
    // place rather than navigated to.
    router.push(search === "" ? pathname : `${pathname}?${search}`, {
      scroll: false,
    });
  };

  const group = (
    label: string,
    choices: OrderChoice[],
    current: string,
    apply: (value: string) => void,
  ) => (
    <section className={styles.group} data-group="">
      <h3 className={styles.groupName} data-group-name="">
        {label}
      </h3>
      <div
        className={styles.chips}
        role="radiogroup"
        aria-label={`Order ${label.toLowerCase()} by`}
      >
        {choices.map((choice) => (
          <HitArea
            as="button"
            key={choice.value}
            type="button"
            role="radio"
            data-chip=""
            className={`${styles.chip}${
              choice.value === current ? ` ${styles.chipOn}` : ""
            }`}
            aria-checked={choice.value === current}
            onClick={() => apply(choice.value)}
          >
            {/*
              The label and nothing else. A tick glyph drawn inside the
              option would be read out as part of its name, and the mark is
              already carried by `aria-checked` and by the chip's own state.
            */}
            <span data-chip-label="">{choice.label}</span>
          </HitArea>
        ))}
      </div>
    </section>
  );

  return (
    <>
      <button
        className={styles.filterButton}
        type="button"
        // Says which order it is in rather than only naming the surface
        // (§2.5), and it is the order the *server* used — `activeSort`
        // applies `parseFilters`' own fallback.
        aria-label={`Sort, ${sortLabel(sort)}`}
        aria-expanded={open}
        onClick={() => setOpen(true)}
      >
        <span>Sort</span>
      </button>

      {open ? (
        <div
          className={styles.overlay}
          role="dialog"
          aria-modal="true"
          aria-label="Sort your wardrobe"
        >
          <div className={styles.sheet}>
            <header className={styles.sheetHead}>
              <h2>Sort</h2>
              <HitArea
                as="button"
                type="button"
                className={styles.close}
                aria-label="Close sorting"
                onClick={() => setOpen(false)}
              >
                <span aria-hidden="true">×</span>
              </HitArea>
            </header>

            <div className={styles.groups}>
              {group("Pieces", sortChoices(), sort, (value) =>
                go(withSort(params, value)),
              )}
              {group("Categories", bandOrderChoices(), bands, (value) =>
                go(withBandOrder(params, value)),
              )}
            </div>

            <footer className={styles.sheetFoot}>
              {/*
                A dismissal, not a commit: the wardrobe behind this sheet is
                already in the order the marks show. See `useFilters` for the
                same argument about the filter sheet's footer.
              */}
              <button
                className={styles.primary}
                type="button"
                onClick={() => setOpen(false)}
              >
                Show my wardrobe
              </button>
            </footer>
          </div>
        </div>
      ) : null}
    </>
  );
}
