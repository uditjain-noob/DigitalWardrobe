import type { Metadata } from "next";
import Link from "next/link";
import { notFound, redirect } from "next/navigation";

import styles from "../../../../components/item.module.css";
import { getItem } from "../../../../features/items/detail";
import { listPhotos } from "../../../../features/items/photos";
import { listItemTags } from "../../../../features/items/tagging";
import { listTagTypes } from "../../../../features/vocabulary/tag-types";
import { altTextFor } from "../../../../lib/alt-text";
import { getCurrentUser } from "../../../../lib/auth/cookies";

/** `pg` is native, and `getCurrentUser` reaches the database (CLAUDE.md). */
export const runtime = "nodejs";

export const metadata: Metadata = {
  title: "A piece",
};

/**
 * **One piece** (FR-7.10) — its photographs, its tags grouped by dimension,
 * and which of those tags it set itself (FR-5.14).
 *
 * Not in any plan's *Create* list, and created here because plan 2 Task 12
 * lists it under *Modify* and there was nothing to modify: the file did not
 * exist, and neither did `src/app/(app)/items/`. Plans 3 and 4 both modify it
 * in turn — autofill's button and history, and the outfits a piece appears in
 * (FR-7.11) — so what it holds today is deliberately only what Task 12 can
 * answer for.
 *
 * **The session is enforced here, in the page, on the server**, exactly as
 * `(app)/wardrobe/page.tsx` does it and for the reasons its doc comment sets
 * out at length: not a layout, which is not guaranteed to re-run on a
 * client-side navigation between two pages that share it, and not middleware,
 * which would need a second, weaker notion of "signed in" than the database
 * lookup every other server entry point uses.
 *
 * **A piece that is not this account's and one that never existed take the
 * same path.** `getItem` is scoped by `userId` in its `where`, returns the
 * same `'not_found'` for both, and this page turns that into one 404 — so
 * nothing here looks a row up and *then* asks who owns it, which is the shape
 * that leaks (NFR-4.3).
 *
 * The three reads run together because none of them depends on another's
 * answer, and each is independently scoped by `userId`: `getItem` is the one
 * that decides whether the screen exists at all, and the other two would
 * refuse the same id on their own.
 */
export default async function ItemPage({
  params,
}: {
  params: Promise<{ itemId: string }>;
}) {
  const user = await getCurrentUser();
  if (!user) {
    redirect("/signin");
  }

  const { itemId } = await params;
  const [found, photos, tags, types] = await Promise.all([
    getItem({ userId: user.id, itemId }),
    listPhotos({ userId: user.id, itemId }),
    listItemTags({ userId: user.id, itemId }),
    listTagTypes({ userId: user.id }),
  ]);

  if (!found.ok || !photos.ok || !tags.ok) {
    notFound();
  }
  const piece = found.value;

  const alt = altTextFor(piece, {
    category: piece.category,
    colour: piece.colour,
  });
  const dimensions = types.filter((type) => type.appliesToItems);
  const tagged = dimensions.filter(
    (type) => (tags.value[type.id] ?? []).length > 0,
  );

  return (
    <main className={styles.screen}>
      <p className={styles.quiet}>
        <Link className={styles.link} href="/wardrobe">
          My wardrobe
        </Link>
      </p>
      <h1>{piece.displayName}</h1>
      {piece.archived ? (
        // FR-8.2. The piece is still the user's, and still in any outfit that
        // already had it — it has just left normal browsing. Saying so here
        // is what stops the screen reading as a piece that has gone.
        <p className={styles.quiet}>
          Archived, so it is out of the wardrobe and out of filter results. It
          is still in any outfit that already had it.
        </p>
      ) : null}

      <div className={styles.plate}>
        {piece.processing ? (
          // FR-4.8, the same three states the tile draws, for the same
          // reason: a pending photograph has no rendition yet, so the screen
          // says what is happening rather than showing a broken image.
          <span className={styles.pending} role="img" aria-label={`${alt} — still processing`}>
            <span aria-hidden="true">Processing</span>
          </span>
        ) : piece.thumbnailUrl === null ? (
          <span className={styles.pending} role="img" aria-label={`${alt} — no photograph`}>
            <span aria-hidden="true">No photograph</span>
          </span>
        ) : (
          /*
            `next/image` is deliberately not used, as in `ItemTile`: it would
            fetch through its own optimiser, putting the object bytes back
            through the app process NFR-3.6 exists to keep them out of, and
            against a URL that answers 302 to a credential with five minutes
            on it.
          */
          // eslint-disable-next-line @next/next/no-img-element
          <img
            className={styles.photo}
            src={piece.thumbnailUrl}
            alt={alt}
            width={600}
            height={800}
            decoding="async"
          />
        )}
      </div>

      <p className={styles.count}>
        {photos.value.length === 1
          ? "1 photograph"
          : `${photos.value.length} photographs`}
      </p>

      {tagged.length === 0 ? (
        // §2.5: an empty screen is an invitation to act. A piece created from
        // a photograph alone is a valid, fully usable piece (FR-2.2), so this
        // is the ordinary state rather than an error.
        <p className={styles.quiet}>
          Nothing described yet. Tag it whenever you like, or never.
        </p>
      ) : (
        tagged.map((type) => (
          <section className={styles.group} data-group={type.id} key={type.id}>
            <h2 className={styles.groupName}>{type.name}</h2>
            <ul className={styles.chips}>
              {(tags.value[type.id] ?? []).map((tag) => (
                /*
                  §2.4 and FR-5.14: dashed means machine-derived, solid means
                  user-set — the same two classes the editor uses, so the
                  convention is stated once in `item.module.css` and read in
                  both places. The word is in the accessible name too, because
                  a dash is not something a screen reader announces.
                */
                <li
                  key={tag.id}
                  className={`${styles.chip}${
                    tag.source === "auto" ? ` ${styles.auto}` : ""
                  }`}
                  aria-label={
                    tag.source === "auto" ? `${tag.name}, autofilled` : tag.name
                  }
                >
                  <span className={styles.chipLabel}>{tag.name}</span>
                </li>
              ))}
            </ul>
            {/*
              FR-5.6's descriptions, on the screen that shows the tags rather
              than only on the vocabulary screen: "work-ok" means nothing
              without them, and this is where the user is looking at it.
            */}
            {(tags.value[type.id] ?? [])
              .filter(
                (tag) =>
                  tag.description !== null && tag.description.trim() !== "",
              )
              .map((tag) => (
                <p className={styles.quiet} key={`${tag.id}-description`}>
                  {`${tag.name} — ${tag.description}`}
                </p>
              ))}
          </section>
        ))
      )}

      <div className={styles.actions}>
        <Link className={`${styles.button} ${styles.primary}`} href={`/items/${piece.id}/edit`}>
          Edit this piece
        </Link>
      </div>
    </main>
  );
}
