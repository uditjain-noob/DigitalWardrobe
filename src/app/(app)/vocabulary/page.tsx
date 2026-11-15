import type { Metadata } from "next";
import Link from "next/link";
import { redirect } from "next/navigation";

import { TagTypeForm } from "../../../components/TagTypeForm";
import styles from "../../../components/vocabulary.module.css";
import { listTagTypes } from "../../../features/vocabulary/tag-types";
import type { TagType } from "../../../features/vocabulary/types";
import { getCurrentUser } from "../../../lib/auth/cookies";

/** `pg` is native, and `getCurrentUser` reaches the database (CLAUDE.md). */
export const runtime = "nodejs";

export const metadata: Metadata = {
  title: "Your tags",
};

/**
 * The whole vocabulary — every dimension, how many tags it holds, whether it
 * came with the app or the user made it, and the hidden ones in their own
 * group (FR-5.15, FR-5.4).
 *
 * **`includeHidden: true` here, and only here.** The filter sheet and the
 * tagging surfaces read `listTagTypes` without it, because FR-5.4's whole
 * point is that a hidden dimension stops cluttering them. This screen is the
 * one place that can bring one back, so omitting them here would strand the
 * user's tags behind a switch with no way to reach it — the data would still
 * be in the database and gone from the app.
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
  const visible = all.filter((type) => !type.hidden);
  const hidden = all.filter((type) => type.hidden);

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
        <section className={styles.band}>
          <p className={styles.count}>
            {visible.length} in use, {hidden.length} hidden
          </p>
          <ul className={styles.list}>
            {visible.map((type) => (
              <TypeRow key={type.id} type={type} />
            ))}
          </ul>
        </section>
      )}

      {hidden.length === 0 ? null : (
        <section className={styles.band}>
          <h2>Hidden</h2>
          {/*
            FR-5.4's promise, said where the consequence is (§2.5). The tag
            counts are the proof of it: a hidden dimension still holds
            everything it held.
          */}
          <p className={styles.quiet}>
            These do not appear when you tag or filter. Nothing was deleted —
            open one to bring it back.
          </p>
          <ul className={styles.list}>
            {hidden.map((type) => (
              <TypeRow key={type.id} type={type} />
            ))}
          </ul>
        </section>
      )}

      <TagTypeForm />
    </main>
  );
}

/**
 * One dimension, as a row: the whole row is the link, so the 44px target is
 * the row's own height rather than an overlay (NFR-8.2).
 *
 * The meta line is what FR-5.15 asks for, in the order a reader wants it:
 * how much is in it, then whose it is, then the rule that changes what
 * tagging feels like.
 */
function TypeRow({ type }: { type: TagType & { tagCount: number } }) {
  const parts = [
    `${type.tagCount} ${type.tagCount === 1 ? "tag" : "tags"}`,
    type.builtin ? "built in" : "yours",
    type.multiValue ? "several values" : "one value",
  ];
  return (
    <li>
      <Link className={styles.row} href={`/vocabulary/${type.id}`}>
        <span className={styles.rowName}>{type.name}</span>
        <span className={styles.rowMeta}>{parts.join(" · ")}</span>
        {type.description === null ? null : (
          <span className={styles.rowMeta}>{type.description}</span>
        )}
      </Link>
    </li>
  );
}
