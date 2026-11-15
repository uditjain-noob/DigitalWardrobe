import type { Metadata } from "next";
import { notFound, redirect } from "next/navigation";

import { CategoryView } from "../../../../../components/CategoryView";
import { FilterSheet } from "../../../../../components/FilterSheet";
import { SortSheet } from "../../../../../components/SortSheet";
import styles from "../../../../../components/wardrobe.module.css";
import { indexVocabulary } from "../../../../../features/query/filter-params";
import { filterVocabulary } from "../../../../../features/vocabulary/filter-vocabulary";
import { getCurrentUser } from "../../../../../lib/auth/cookies";

/** `pg` is native, and `getCurrentUser` reaches the database (CLAUDE.md). */
export const runtime = "nodejs";

export const metadata: Metadata = {
  title: "A category",
};

/**
 * **Inside a category** (FR-7.2) — the screen a band header opens.
 *
 * **The session is enforced here, in the page, on the server**, exactly as
 * `(app)/wardrobe/page.tsx` does it and for the reasons its doc comment sets
 * out at length: not a layout, which is not guaranteed to re-run on a
 * client-side navigation between two pages that share it, and not middleware,
 * which would need a second, weaker notion of "signed in" than the database
 * lookup every other server entry point uses.
 *
 * **A tag that is not this account's and one that never existed take the same
 * path.** `filterVocabulary` is scoped by `userId`, so a stranger's tag id
 * simply is not in it and both end in the same `notFound()` — nothing here
 * looks the row up and *then* checks who owns it, which is the shape that
 * leaks. A hidden dimension's tag and an outfit-only one are the same answer
 * again, because `indexVocabulary` applies the two flags `parseFilters`
 * applies to an id off a URL: a category whose filter the server would refuse
 * is not a category this screen can honestly draw.
 *
 * The category need not belong to the band dimension. Any visible tag makes a
 * coherent screen here — "everything linen", reached by its own URL — and the
 * code is the same, so nothing restricts it to the deck's own dimension.
 *
 * The filter button and the active-filter row are on this screen too (§2.4:
 * "in the bar in every wardrobe state"), over the whole vocabulary — so a
 * filter set carried in from the deck stays visible and removable. The sort
 * sheet is in that bar as well, because the grid below honours `sort`
 * (`countLine` says which order it is in) and without the control the only
 * way to change the order inside a category would be to leave it.
 *
 * **No search entry point here**, deliberately: search is over the whole
 * wardrobe, and a box on a category screen would read as a search *within*
 * it. The wardrobe's own bar is one tap away.
 */
export default async function CategoryPage({
  params,
}: {
  params: Promise<{ tagId: string }>;
}) {
  const user = await getCurrentUser();
  if (!user) {
    redirect("/signin");
  }

  const { tagId } = await params;
  const vocabulary = await filterVocabulary(user.id);
  const tag = indexVocabulary(vocabulary).tagsById.get(tagId);
  if (tag === undefined) {
    notFound();
  }

  return (
    <main className={styles.screen}>
      <FilterSheet vocabulary={vocabulary}>
        <SortSheet />
      </FilterSheet>
      <CategoryView tagId={tag.id} name={tag.name} vocabulary={vocabulary} />
    </main>
  );
}
