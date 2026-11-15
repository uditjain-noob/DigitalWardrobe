import Link from "next/link";

import type { ItemSummary } from "../features/items/list";
import { altTextFor } from "../lib/alt-text";

import piece from "./item.module.css";
import styles from "./wardrobe.module.css";

/**
 * The thumbnail's declared box. The rendition's long edge is 400px and its
 * real proportions are the photograph's, so these are the 3:4 slot it is
 * drawn into rather than the file's own dimensions — their job is to reserve
 * the space before the image arrives (NFR-2.6), which `aspect-ratio` then
 * holds whatever the stylesheet state.
 */
const PLATE_WIDTH = 300;
const PLATE_HEIGHT = 400;

/**
 * One piece in the wardrobe grid: its photograph on the theme's cutout
 * ground, with its name under it — and the link that opens it (FR-7.10).
 *
 * **The link was missing for sixteen tasks**, and plan 2 Task 12 added it:
 * without it the piece screen and the editing screen would have been two
 * screens with no way in. That is the third capability this project has
 * nearly shipped unreachable — `/add` was reachable only from the empty
 * wardrobe, and FR-5.3's reorder had a route and no caller — and the user
 * found the first of those by using the app rather than by reading the code.
 * `tests/components/ItemTile.test.tsx` is what keeps it reachable.
 *
 * It wraps the plate **as well as** the name, so the target is the 3:4
 * photograph rather than one line of text under it. A real `<a>` rather than
 * a handler on the `<li>`: middle-clickable, prefetchable by the router, and
 * announced as a link.
 */
export function ItemTile({ item }: { item: ItemSummary }) {
  // NFR-8.3 in full since plan 2 Task 5: the name, then the Category and
  // Colour tags the payload now carries. They come from the same two values
  // `displayName` was derived from, so the label and the alternative text
  // cannot describe the piece differently — and `altTextFor` drops the tail
  // when it would only repeat the name, which is the ordinary case for a
  // piece the user has not named.
  const alt = altTextFor(item, { category: item.category, colour: item.colour });

  return (
    <li className={styles.tile} data-testid="tile">
      <Link className={piece.tileLink} href={`/items/${item.id}`}>
        <div className={styles.plate} data-plate="">
          {item.processing ? (
            // FR-4.8. A pending photograph has no `thumb` rendition yet — the
            // worker has not written one — so the tile says what is happening
            // instead of showing a hole or a broken image. `role="img"` is
            // what makes the label reach a screen reader at all: an
            // `aria-label` on a bare element with no role is not reliably
            // exposed.
            <span
              className={styles.pending}
              role="img"
              aria-label={`${alt} — still processing`}
            >
              <span aria-hidden="true">Processing</span>
            </span>
          ) : item.thumbnailUrl === null ? (
            // Nothing in plan 1 produces this: `createItemFromPhoto` always
            // sets a primary photo. `items.primary_photo_id` is
            // `on delete set null`, so deleting a photograph reaches it, and
            // the tile has to draw something either way.
            <span
              className={styles.pending}
              role="img"
              aria-label={`${alt} — no photograph`}
            >
              <span aria-hidden="true">No photograph</span>
            </span>
          ) : (
            // `next/image` is deliberately not used here: it fetches the
            // source through its own optimiser, which would put the object
            // bytes back through the app process that NFR-3.6 exists to keep
            // them out of — and it would do it against a URL that answers 302
            // to a credential with five minutes on it. The route is already a
            // stable per-version address that checks ownership, and the
            // rendition it points at was sized by the worker.
            // eslint-disable-next-line @next/next/no-img-element
            <img
              className={styles.photo}
              src={item.thumbnailUrl}
              alt={alt}
              width={PLATE_WIDTH}
              height={PLATE_HEIGHT}
              loading="lazy"
              decoding="async"
            />
          )}
        </div>
        <p className={styles.name}>{item.displayName}</p>
      </Link>
    </li>
  );
}
