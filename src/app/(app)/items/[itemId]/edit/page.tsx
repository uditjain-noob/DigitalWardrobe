import type { Metadata } from "next";
import Link from "next/link";
import { notFound, redirect } from "next/navigation";

import { PhotoStrip } from "../../../../../components/PhotoStrip";
import { TagEditor } from "../../../../../components/TagEditor";
import styles from "../../../../../components/item.module.css";
import { getItem } from "../../../../../features/items/detail";
import { listPhotos } from "../../../../../features/items/photos";
import { listItemTags } from "../../../../../features/items/tagging";
import {
  kindDimension,
  qualifierDimension,
} from "../../../../../features/vocabulary/dimensions";
import { listTagTypes } from "../../../../../features/vocabulary/tag-types";
import { listTags } from "../../../../../features/vocabulary/tags";
import { getCurrentUser } from "../../../../../lib/auth/cookies";

/** `pg` is native, and `getCurrentUser` reaches the database (CLAUDE.md). */
export const runtime = "nodejs";

export const metadata: Metadata = {
  title: "Editing a piece",
};

/**
 * **Editing a piece** (FR-8.1): its name, its photographs, and its tags.
 *
 * **The session is enforced here, in the page, on the server** — the same
 * argument `(app)/wardrobe/page.tsx` sets out in full, and the same single
 * 404 for a piece that is not this account's as for one that never existed
 * (NFR-4.3): `getItem`, `listPhotos` and `listItemTags` are each scoped by
 * `userId` and each answer the two cases identically.
 *
 * ## What is read here, and why it is read *here*
 *
 * Four reads, run together because none depends on another's answer:
 *
 * | | |
 * |---|---|
 * | `getItem` | the name the user typed, and the date the derived name falls back to |
 * | `listPhotos` | FR-2.4's strip, and which photograph is the cover |
 * | `listItemTags` | what the piece carries, by dimension, with provenance |
 * | `listTagTypes` + `listTags` | the vocabulary the picker offers |
 *
 * The last two are **the one way to read the vocabulary** (CLAUDE.md), which
 * is why they are here rather than behind a route the picker could fetch: a
 * `GET` invented for the picker would be a second reader to keep in step with
 * these two, and the picker needs names, descriptions, counts and grouping
 * that no existing route answers with anyway.
 *
 * ## The vocabulary is narrowed to what the piece can actually carry
 *
 * `listTags` returns every tag the account owns, including tags in hidden
 * dimensions (FR-5.4) and in outfit-only ones (FR-5.8). Both are filtered out
 * here, against the same set `listItemTags` groups by, because `addItemTag`
 * enforces `applies_to_items` **on the write**: a tag offered in the picker
 * and then refused by the server is a tap that reports an error for a choice
 * the screen made. It is the same narrowing `indexVocabulary` does for the
 * filter sheet, and for the same reason.
 */
export default async function EditItemPage({
  params,
}: {
  params: Promise<{ itemId: string }>;
}) {
  const user = await getCurrentUser();
  if (!user) {
    redirect("/signin");
  }

  const { itemId } = await params;
  const [found, photos, tags, types, vocabulary] = await Promise.all([
    getItem({ userId: user.id, itemId }),
    listPhotos({ userId: user.id, itemId }),
    listItemTags({ userId: user.id, itemId }),
    listTagTypes({ userId: user.id }),
    listTags({ userId: user.id }),
  ]);

  if (!found.ok || !photos.ok || !tags.ok) {
    notFound();
  }
  const piece = found.value;

  const dimensions = types.filter((type) => type.appliesToItems);
  const offerable = new Set(dimensions.map((type) => type.id));

  return (
    <main className={styles.screen}>
      <p className={styles.quiet}>
        <Link className={styles.link} href="/wardrobe">
          My wardrobe
        </Link>
        {" · "}
        <Link className={styles.link} href={`/items/${piece.id}`}>
          {piece.displayName}
        </Link>
      </p>
      <h1>Editing</h1>

      <TagEditor
        item={{
          id: piece.id,
          name: piece.name,
          createdAt: piece.createdAt,
        }}
        types={types}
        tags={tags.value}
        vocabulary={vocabulary.filter((tag) => offerable.has(tag.tagTypeId))}
        /*
          Which dimension is the kind and which the qualifier is decided once,
          on the server, from the declarations the user controls — never from
          a built-in's name (`src/features/vocabulary/dimensions.ts` argues
          this at length). The editor derives the *name* from them; it does
          not re-derive which dimensions they are, because a second copy of
          that rule is how a tile and its own editing screen come to call the
          same piece two different things.
        */
        kindTypeId={kindDimension(types)?.id ?? null}
        qualifierTypeId={qualifierDimension(types)?.id ?? null}
      />

      <PhotoStrip
        itemId={piece.id}
        photos={photos.value}
        pieceName={piece.displayName}
      />
    </main>
  );
}
