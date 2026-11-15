import type { Metadata } from "next";
import Link from "next/link";
import { notFound, redirect } from "next/navigation";

import { MergeTags } from "../../../../../components/MergeTags";
import { TagForm } from "../../../../../components/TagForm";
import styles from "../../../../../components/vocabulary.module.css";
import { DEFAULT_SORT } from "../../../../../features/query/filters";
import { queryItems } from "../../../../../features/query/sql";
import { listTagTypes } from "../../../../../features/vocabulary/tag-types";
import {
  previewDeleteTag,
  suggestMerges,
  updateTag,
} from "../../../../../features/vocabulary/tags";
import { getCurrentUser } from "../../../../../lib/auth/cookies";

/** `pg` is native, and `getCurrentUser` reaches the database (CLAUDE.md). */
export const runtime = "nodejs";

export const metadata: Metadata = {
  title: "A tag",
};

/**
 * One tag: rename it, say what it means, move it to another dimension, reach
 * the pieces carrying it, delete it, and merge a duplicate into it (FR-5.6,
 * FR-5.11, FR-5.12, FR-5.15).
 *
 * **This is the only place a merge is ever reached, and that is why
 * `suggestMerges` is on this screen.** Nobody opens a screen to go looking
 * for duplicates; they open the tag they were already thinking about. So the
 * suggestion has to be where they already are, or merge is a feature that
 * exists and never runs.
 *
 * **Reading the tag through `updateTag` with an empty patch is deliberate**,
 * not a trick. The feature module has no single-tag read of its own and
 * documents that path explicitly ("an empty patch is a read"), it is scoped
 * by `userId` like everything else there, and it returns the same
 * `'not_found'` for a stranger's id as for one that was never issued. The
 * alternative — a `getTag` added here, or `listTags` scanned for one row —
 * would be a second way to read the vocabulary, which CLAUDE.md forbids for
 * exactly the reason it matters here: two readers drift, and one of them
 * forgets the scope.
 *
 * `itemsAfter` for each suggestion is the **union** of the two tags' pieces,
 * which is what the survivor ends up carrying and the number `mergeTags`
 * returns afterwards. It is `queryItems` with an any-of filter over both tags
 * — the engine that already means "any of these, within one dimension"
 * (FR-7.4) — with `includeArchived` on, because `mergeTags` counts links and
 * does not know about the archive. Without that flag the preview would be
 * short by every archived piece and the result would contradict it.
 */
export default async function TagPage({
  params,
}: {
  params: Promise<{ tagId: string }>;
}) {
  const user = await getCurrentUser();
  if (!user) {
    redirect("/signin");
  }

  const { tagId } = await params;
  const found = await updateTag({ userId: user.id, tagId, patch: {} });
  if (!found.ok) {
    notFound();
  }
  const tag = found.value;

  const [types, cost, suggestions] = await Promise.all([
    listTagTypes({ userId: user.id, includeHidden: true }),
    previewDeleteTag({ userId: user.id, tagId }),
    suggestMerges({ userId: user.id, tagId }),
  ]);

  // The same count the delete button states, used as the merge panel's "now"
  // figure: one read, so the two numbers on this screen cannot disagree.
  const itemCount = cost.ok ? cost.value.itemsAffected : 0;
  const type = types.find((candidate) => candidate.id === tag.tagTypeId);

  const merges = await Promise.all(
    suggestions.map(async (candidate) => ({
      candidate,
      itemsAfter: (
        await queryItems({
          userId: user.id,
          filters: [
            { tagTypeId: tag.tagTypeId, tagIds: [tag.id, candidate.id] },
          ],
          sort: DEFAULT_SORT,
          includeArchived: true,
          limit: 1,
        })
      ).total,
    })),
  );

  return (
    <main className={styles.screen}>
      <p className={styles.quiet}>
        <Link className={styles.link} href="/vocabulary">
          Your tags
        </Link>
        {type === undefined ? null : (
          <>
            {" · "}
            <Link className={styles.link} href={`/vocabulary/${type.id}`}>
              {type.name}
            </Link>
          </>
        )}
      </p>
      <h1>{tag.name}</h1>

      {/*
        FR-5.15's "and reach the matching items from it". The URL is the
        wardrobe's own `tag=` parameter, which is what the filter sheet
        produces too — one notion of "the pieces that are X", not a second
        listing built here.
      */}
      <p>
        <Link className={styles.link} href={`/wardrobe?tag=${tag.id}`}>
          Show the {itemCount} {itemCount === 1 ? "piece" : "pieces"} carrying
          it
        </Link>
      </p>

      <TagForm
        tag={tag}
        types={types}
        cost={cost.ok ? cost.value : undefined}
      />

      {merges.length === 0 ? null : (
        <section className={styles.band}>
          <h2>Possible duplicates</h2>
          <p className={styles.quiet}>
            These are close enough in name that they may mean the same thing.
            Merging moves every piece onto one of them.
          </p>
          {merges.map(({ candidate, itemsAfter }) => (
            <MergeTags
              key={candidate.id}
              subject={{
                id: tag.id,
                name: tag.name,
                description: tag.description,
                itemCount,
              }}
              candidate={{
                id: candidate.id,
                name: candidate.name,
                description: candidate.description,
                itemCount: candidate.itemCount,
              }}
              itemsAfter={itemsAfter}
            />
          ))}
        </section>
      )}
    </main>
  );
}
