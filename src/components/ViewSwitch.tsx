"use client";

import { usePathname, useRouter, useSearchParams } from "next/navigation";
import type { ReactNode } from "react";

import { isEverything, withView } from "../features/query/filter-params";

import styles from "./wardrobe.module.css";

/**
 * **Categories ↔ Everything** (§2.4's segmented switch), and the wardrobe
 * underneath it.
 *
 * It renders the view as well as the control, because the two are one piece
 * of state — `view` in the URL — and a switch that only announced a change
 * would leave somebody else to decide what it meant. Both sides arrive as
 * elements and only the chosen one is rendered, so the deck and the grid
 * never both fetch.
 *
 * **"Does not reset active filters"** is the requirement §2.4 states, and the
 * reason it is free here: `withView` keeps every parameter it does not own,
 * and `view` is deliberately outside `filterQueryOf`, so flipping the switch
 * changes neither the filter set nor the list the grid has already loaded.
 *
 * The default is Categories (FR-7.1's landing state), expressed as the
 * *absence* of the parameter rather than `view=categories`: a link to the
 * wardrobe should not carry a value that means "as it comes".
 */
export type ViewSwitchProps = {
  categories: ReactNode;
  everything: ReactNode;
};

export function ViewSwitch({ categories, everything }: ViewSwitchProps) {
  const params = useSearchParams();
  const router = useRouter();
  const pathname = usePathname();
  const all = isEverything(params);

  const go = (wantEverything: boolean) => {
    if (wantEverything === all) return;
    const search = withView(params, wantEverything).toString();
    // `scroll: false`: the wardrobe is being redrawn in place, and jumping to
    // the top loses the user's place — the same call `useFilters` makes.
    router.push(search === "" ? pathname : `${pathname}?${search}`, {
      scroll: false,
    });
  };

  return (
    <>
      <div
        className={styles.switch}
        role="group"
        aria-label="How to show your wardrobe"
      >
        {/*
          Two buttons with `aria-pressed`, not tabs: there is one wardrobe and
          these are two ways of drawing it, and a tab list would promise
          panels that can be stepped through with the arrow keys.
        */}
        <button
          className={`${styles.segment}${all ? "" : ` ${styles.segmentOn}`}`}
          type="button"
          aria-pressed={!all}
          onClick={() => go(false)}
        >
          Categories
        </button>
        <button
          className={`${styles.segment}${all ? ` ${styles.segmentOn}` : ""}`}
          type="button"
          aria-pressed={all}
          onClick={() => go(true)}
        >
          Everything
        </button>
      </div>
      {all ? everything : categories}
    </>
  );
}
