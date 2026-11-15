import type { Metadata } from "next";
import Link from "next/link";
import { redirect } from "next/navigation";

import { ArchivedPieces } from "../../../components/ArchivedPieces";
import styles from "../../../components/rows.module.css";
import { getCurrentUser } from "../../../lib/auth/cookies";

/** `pg` is native, and `getCurrentUser` reaches the database (CLAUDE.md). */
export const runtime = "nodejs";

export const metadata: Metadata = {
  title: "Archived pieces",
};

/**
 * **Archived pieces** (FR-8.3) — what has left the wardrobe, and the way back
 * in for each of them.
 *
 * The session is enforced here, in the page, on the server, for the reasons
 * `(app)/wardrobe/page.tsx` sets out in full. A redirect rather than a 404:
 * the URL names no row and identifies nobody, so answering honestly confirms
 * nothing about anyone. `GET /api/items/archived` applies its own 401, so
 * reaching past this page loads nobody else's pieces.
 *
 * **The rows are fetched in the browser**, not rendered here, for the reason
 * `useItems` gives about the grid (NFR-1.4): a list against a JSON API is
 * what a service worker can later cache, and the restore and delete on this
 * screen write through the same routes the rest of the app uses. It also
 * means this page needs no `listArchived` call of its own — one way to read
 * the archive, not two.
 */
export default async function ArchivedPage() {
  const user = await getCurrentUser();
  if (!user) {
    redirect("/signin");
  }

  return (
    <main className={styles.screen}>
      <div className={styles.head}>
        <h1>Archived</h1>
        <Link className={styles.back} href="/wardrobe">
          My wardrobe
        </Link>
      </div>
      <ArchivedPieces />
    </main>
  );
}
