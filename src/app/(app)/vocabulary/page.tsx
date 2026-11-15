import type { Metadata } from "next";
import { redirect } from "next/navigation";

import { TagTypeForm } from "../../../components/TagTypeForm";
import { TagTypeList } from "../../../components/TagTypeList";
import styles from "../../../components/vocabulary.module.css";
import { listTagTypes } from "../../../features/vocabulary/tag-types";
import { getCurrentUser } from "../../../lib/auth/cookies";

/** `pg` is native, and `getCurrentUser` reaches the database (CLAUDE.md). */
export const runtime = "nodejs";

export const metadata: Metadata = {
  title: "Your tags",
};

/**
 * The whole vocabulary — every dimension, how many tags it holds, whether it
 * came with the app or the user made it, the order they are shown in, and the
 * hidden ones in their own group (FR-5.15, FR-5.3, FR-5.4).
 *
 * **`includeHidden: true` here, and only here.** The filter sheet and the
 * tagging surfaces read `listTagTypes` without it, because FR-5.4's whole
 * point is that a hidden dimension stops cluttering them. This screen is the
 * one place that can bring one back, so omitting them here would strand the
 * user's tags behind a switch with no way to reach it — the data would still
 * be in the database and gone from the app. It is also what the reorder needs:
 * `reorderTagTypes` refuses a partial list.
 *
 * One statement for the whole screen: `listTagTypes` counts each dimension's
 * tags as an aggregate over a join rather than a query per dimension, which is
 * NFR-2.2's rule, and this page adds nothing to it.
 *
 * The session is enforced here, in the page, on the server, exactly as the
 * wardrobe screen does it; that file carries the argument in full, and the
 * half that matters is that a layout is not guaranteed to re-run on a
 * client-side navigation between two pages that share it, so a gate there
 * would be skipped exactly where it is cheapest to skip. A redirect rather
 * than a 404 because the URL names no row and identifies nobody.
 */
export default async function VocabularyPage() {
  const user = await getCurrentUser();
  if (!user) {
    redirect("/signin");
  }

  const all = await listTagTypes({ userId: user.id, includeHidden: true });
  const hidden = all.filter((type) => type.hidden).length;

  return (
    <main className={styles.screen}>
      <h1>Your tags</h1>

      {all.length === 0 ? (
        // §2.5: an empty screen is an invitation to act, never a blank. It is
        // reachable — a user can delete every dimension they own and hide
        // every built-in — and the form below is the way out of it.
        <p className={styles.quiet}>
          You have no dimensions yet. A dimension is one axis you describe
          clothes along — Category, Fabric, Season — and its tags are the
          values inside it.
        </p>
      ) : (
        <>
          <p className={styles.count}>
            {all.length - hidden} in use, {hidden} hidden
          </p>
          <TagTypeList types={all} />
        </>
      )}

      <TagTypeForm />
    </main>
  );
}
