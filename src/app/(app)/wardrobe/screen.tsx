/*
 * The markup lives beside the page rather than inside it, for the reason
 * `(app)/you/account.tsx` gives: Next 15 rejects a `page.tsx` that exports
 * anything but the route's own fields, and this way the screen can be
 * rendered and inspected directly in a test without awaiting the session and
 * the vocabulary the page resolves for it.
 *
 * That matters here specifically because what needs asserting is *reachability*
 * — "can you get to search, sorting and the archive by tapping?" — and the
 * page proper cannot be rendered in a component test at all.
 */

import Link from "next/link";

import { CategoryBands } from "../../../components/CategoryBands";
import { FilterSheet } from "../../../components/FilterSheet";
import { ItemGrid } from "../../../components/ItemGrid";
import { SortSheet } from "../../../components/SortSheet";
import { ViewSwitch } from "../../../components/ViewSwitch";
import styles from "../../../components/wardrobe.module.css";
import type { FilterVocabulary } from "../../../features/query/filter-params";

/**
 * **The wardrobe** (FR-7.1) — the first screen of the app proper, and the one
 * surface from which every other wardrobe screen is reached.
 *
 * ## Why four controls live in one bar
 *
 * The bottom tabs are Wardrobe, Add and You (UI design §2.4); neither Search
 * nor Sorting nor the Archive is one of them, and rightly — each is a state or
 * a corner of the wardrobe rather than a destination. But a screen nothing
 * links to is not built: `/add` was reachable only from the *empty* wardrobe
 * for sixteen tasks, and the user found that by using the app on a phone. So
 * the bar §2.4 already describes ("the filter button, in the bar in every
 * wardrobe state") carries the search entry point and the sort sheet beside
 * it, and the archive hangs off the title, which is where a secondary view of
 * the same collection belongs.
 *
 * The archive is a link rather than a sheet because it is a different screen
 * over different rows — archived pieces are *not* in this wardrobe (FR-8.2) —
 * while filtering and sorting arrange the wardrobe that is already here.
 */
export function WardrobeScreen({
  vocabulary,
}: {
  vocabulary: FilterVocabulary;
}) {
  return (
    <main className={styles.screen}>
      <div className={styles.head}>
        <h1>My wardrobe</h1>
        {/* FR-8.3's screen, which otherwise has no way in: nothing in the
            app links to it and it is not a tab. */}
        <Link className={styles.headLink} href="/archived">
          Archived
        </Link>
      </div>
      {/*
        The filter button and the active-filter row sit above the switch and
        belong to every wardrobe state (§2.4), which is why they are outside
        it: a filter set survives the switch, and a control that moved with
        the view would read as though it did not. Search and sorting are in
        the same bar for the same reason — a term and an order both survive it.
      */}
      <FilterSheet vocabulary={vocabulary}>
        <Link className={styles.barLink} href="/search">
          Search
        </Link>
        <SortSheet />
      </FilterSheet>
      <ViewSwitch
        categories={<CategoryBands vocabulary={vocabulary} />}
        everything={<ItemGrid vocabulary={vocabulary} />}
      />
    </main>
  );
}
