import type { Metadata } from "next";
import Link from "next/link";
import { redirect } from "next/navigation";

import { SearchHits } from "../../../components/SearchHits";
import styles from "../../../components/rows.module.css";
import { getCurrentUser } from "../../../lib/auth/cookies";

/** `pg` is native, and `getCurrentUser` reaches the database (CLAUDE.md). */
export const runtime = "nodejs";

export const metadata: Metadata = {
  title: "Search",
};

/**
 * **Search** (FR-7.8) — names, tag names, and the descriptions the user wrote
 * for their own tags.
 *
 * The session is enforced here, in the page, on the server, for the reasons
 * `(app)/wardrobe/page.tsx` sets out in full: not a layout, which is not
 * guaranteed to re-run on a client-side navigation between two pages that
 * share it, and not middleware, which does not run on the Node runtime this
 * project's database-backed session check needs. A redirect rather than a 404
 * because the URL names no row and identifies nobody.
 *
 * **It reads nothing.** Unlike the wardrobe, this screen needs no vocabulary
 * handed down: a hit carries its own reason, its own category and its own
 * tag names, so there is nothing here for a server read to supply.
 * `GET /api/search` applies its own 401, so the gate and the data are
 * separate checks.
 *
 * It is its own screen rather than a mode of the wardrobe because the result
 * is a different shape: rows with a reason each, in order of how strong the
 * match is, rather than a grid in the user's chosen order. A *filtered*
 * search — a term applied on top of the chips — is `/wardrobe?q=…`, which
 * runs the same term through the same engine as one more condition.
 */
export default async function SearchPage() {
  const user = await getCurrentUser();
  if (!user) {
    redirect("/signin");
  }

  return (
    <main className={styles.screen}>
      <div className={styles.head}>
        <h1>Search</h1>
        {/* The way back, because this screen is reached from the wardrobe's
            bar rather than from a tab, and the bar is not on it. */}
        <Link className={styles.back} href="/wardrobe">
          My wardrobe
        </Link>
      </div>
      <SearchHits />
    </main>
  );
}
