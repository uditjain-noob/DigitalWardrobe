import type { Metadata } from "next";
import { redirect } from "next/navigation";

import { FilterSheet } from "../../../components/FilterSheet";
import { ItemGrid } from "../../../components/ItemGrid";
import styles from "../../../components/wardrobe.module.css";
import type { FilterVocabulary } from "../../../features/query/filter-params";
import { listTagTypes } from "../../../features/vocabulary/tag-types";
import { listTags } from "../../../features/vocabulary/tags";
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
/**
 * The vocabulary the filter sheet draws itself from (FR-7.3, FR-7.4).
 *
 * **Read here, on the server, and handed down as a prop.** The sheet needs
 * names, grouping and the user's own order, and `GET /api/items/facets`
 * answers with `Record<tagId, number>` — counts, no names, no grouping — so
 * the facets payload cannot draw the sheet by itself. The alternative, a
 * `/api/vocabulary` route, is forbidden: `listTagTypes` and `listTags` are
 * the one way the vocabulary is read (CLAUDE.md), and plan 3's autofill
 * builds its bounded slice on the same two.
 *
 * Both flags travel with the types, and `indexVocabulary` applies them:
 * `hidden` (FR-5.4) and `appliesToItems` (FR-5.8) are exactly the two
 * `parseFilters` enforces on an id arriving off a URL, so the sheet offers
 * precisely what the server will accept. `listTagTypes` already excludes
 * hidden types; `appliesToItems` it does not filter, which is why the flag is
 * sent rather than assumed.
 *
 * Two statements, both bounded by `MAX_TAG_TYPES_PER_ACCOUNT` and
 * `MAX_TAGS_PER_ACCOUNT` (NFR-7.3), issued together.
 */
async function filterVocabulary(userId: string): Promise<FilterVocabulary> {
  const [types, tags] = await Promise.all([
    listTagTypes({ userId }),
    listTags({ userId }),
  ]);
  return {
    // Projected down to what the sheet may use rather than passed whole: a
    // client component's props are serialised into the HTML, and `builtin`
    // in particular must not be there for anything to branch on (FR-5.1).
    types: types.map((type) => ({
      id: type.id,
      name: type.name,
      hidden: type.hidden,
      appliesToItems: type.appliesToItems,
    })),
    tags: tags.map((tag) => ({
      id: tag.id,
      tagTypeId: tag.tagTypeId,
      name: tag.name,
    })),
  };
}

export default async function WardrobePage() {
  const user = await getCurrentUser();
  if (!user) {
    redirect("/signin");
  }

  const vocabulary = await filterVocabulary(user.id);

  return (
    <main className={styles.screen}>
      <h1>My wardrobe</h1>
      <FilterSheet vocabulary={vocabulary} />
      <ItemGrid />
    </main>
  );
}
