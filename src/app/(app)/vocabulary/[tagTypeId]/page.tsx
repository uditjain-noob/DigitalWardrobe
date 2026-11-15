import type { Metadata } from "next";
import Link from "next/link";
import { notFound, redirect } from "next/navigation";

import { TagForm } from "../../../../components/TagForm";
import { TagTypeForm } from "../../../../components/TagTypeForm";
import styles from "../../../../components/vocabulary.module.css";
import {
  listTagTypes,
  previewDeleteTagType,
} from "../../../../features/vocabulary/tag-types";
import { listTags } from "../../../../features/vocabulary/tags";
import { getCurrentUser } from "../../../../lib/auth/cookies";

/** `pg` is native, and `getCurrentUser` reaches the database (CLAUDE.md). */
export const runtime = "nodejs";

export const metadata: Metadata = {
  title: "A dimension",
};

/**
 * One dimension: its name and words, its five rules, its tags, and the two
 * ways to stop using it (FR-5.3, FR-5.4, FR-5.5, FR-5.7–FR-5.9).
 *
 * **A dimension that is not this account's and one that never existed take
 * the same path**: `listTagTypes` is scoped by `userId`, so a stranger's id
 * simply is not in the list and both end in the same `notFound()`. Nothing
 * here looks the row up first and then checks who owns it, which is the
 * shape that leaks.
 *
 * **There is no preview route**, and that is deliberate — the same reasoning
 * `api/items/[itemId]` records. FR-5.3's confirmation reads
 * `previewDeleteTagType`, and this page calls it directly: a route for it
 * would be a second way to read the same count, which is exactly what the
 * preview and the delete sharing one predicate is meant to prevent.
 *
 * Three statements, none of them per-tag: the dimensions with their counts,
 * this one's delete cost, and its tags with theirs.
 */
export default async function TagTypePage({
  params,
}: {
  params: Promise<{ tagTypeId: string }>;
}) {
  const user = await getCurrentUser();
  if (!user) {
    redirect("/signin");
  }

  const { tagTypeId } = await params;
  const types = await listTagTypes({ userId: user.id, includeHidden: true });
  const type = types.find((candidate) => candidate.id === tagTypeId);
  if (type === undefined) {
    notFound();
  }

  const [cost, tagList] = await Promise.all([
    previewDeleteTagType({ userId: user.id, tagTypeId }),
    listTags({ userId: user.id, tagTypeId }),
  ]);

  return (
    <main className={styles.screen}>
      <p className={styles.quiet}>
        <Link className={styles.link} href="/vocabulary">
          Your tags
        </Link>
      </p>
      <h1>{type.name}</h1>

      <TagTypeForm type={type} cost={cost.ok ? cost.value : undefined} />

      <section className={styles.band}>
        <h2>Its tags</h2>
        {tagList.length === 0 ? (
          <p className={styles.quiet}>
            Nothing in this dimension yet. The first tag you add here becomes
            one of the things you can filter by.
          </p>
        ) : (
          <ul className={styles.list}>
            {tagList.map((tag) => (
              <li key={tag.id}>
                {/*
                  The count is here as well as on the tag's own screen
                  because FR-5.11's ranking is by use: the row order is
                  "most used first", and a number beside it is what makes
                  that order legible rather than arbitrary.
                */}
                <Link className={styles.row} href={`/vocabulary/tag/${tag.id}`}>
                  <span className={styles.rowName}>{tag.name}</span>
                  <span className={styles.rowMeta}>
                    {tag.itemCount} {tag.itemCount === 1 ? "piece" : "pieces"}
                  </span>
                  {tag.description === null ? null : (
                    <span className={styles.rowMeta}>{tag.description}</span>
                  )}
                </Link>
              </li>
            ))}
          </ul>
        )}
      </section>

      {/* FR-5.5: the shipped vocabularies are extendable, not fixed. */}
      <TagForm tagTypeId={type.id} types={types} />
    </main>
  );
}
