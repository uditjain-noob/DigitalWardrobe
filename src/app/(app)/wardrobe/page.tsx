import type { Metadata } from "next";
import { redirect } from "next/navigation";

import { CategoryBands } from "../../../components/CategoryBands";
import { FilterSheet } from "../../../components/FilterSheet";
import { ItemGrid } from "../../../components/ItemGrid";
import { ViewSwitch } from "../../../components/ViewSwitch";
import styles from "../../../components/wardrobe.module.css";
import { filterVocabulary } from "../../../features/vocabulary/filter-vocabulary";
import { getCurrentUser } from "../../../lib/auth/cookies";

/** `pg` is native, and `getCurrentUser` reaches the database (CLAUDE.md). */
export const runtime = "nodejs";

export const metadata: Metadata = {
  title: "My wardrobe",
};

/**
 * The wardrobe (FR-7.1) — the first screen of the app proper.
 *
 * **The session is enforced here, in the page, on the server.** Three
 * candidates were weighed:
 *
 * - *A layout for the `(app)` group.* The obvious place for "everything
 *   under here needs a session", and the wrong one: a layout is not
 *   guaranteed to re-run on a client-side navigation between two pages that
 *   share it, so the check would be skipped exactly where it is cheapest to
 *   skip it. A layout is for chrome, not for a gate.
 * - *Middleware.* Would catch every route at the edge of the app, but this
 *   project's session check is a database lookup (`validateSessionToken`)
 *   and middleware does not run on the Node runtime by default — making it a
 *   gate here would mean a second, weaker notion of "signed in" built on
 *   whatever the cookie says, which is precisely the thing not to have two
 *   of.
 * - *The page.* One `await getCurrentUser()`, the same validation path every
 *   other server entry point uses, in the file whose data is being
 *   protected.
 *
 * This is a redirect rather than a 404 because the URL names no row and
 * identifies nobody: unlike Task 12's photo route, answering honestly here
 * confirms nothing about anyone. `GET /api/items` applies its own 401
 * independently, so the grid cannot be made to load somebody else's pieces
 * by reaching past this page — the gate and the data are not the same check.
 *
 * Calling `cookies()` makes this page dynamic, which is also what keeps a
 * private screen from being prerendered into a build artefact.
 */
export default async function WardrobePage() {
  const user = await getCurrentUser();
  if (!user) {
    redirect("/signin");
  }

  const vocabulary = await filterVocabulary(user.id);

  return (
    <main className={styles.screen}>
      <h1>My wardrobe</h1>
      {/*
        The filter button and the active-filter row sit above the switch and
        belong to every wardrobe state (§2.4), which is why they are outside
        it: a filter set survives the switch, and a control that moved with
        the view would read as though it did not.
      */}
      <FilterSheet vocabulary={vocabulary} />
      <ViewSwitch
        categories={<CategoryBands vocabulary={vocabulary} />}
        everything={<ItemGrid vocabulary={vocabulary} />}
      />
    </main>
  );
}
