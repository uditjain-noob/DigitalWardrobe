import { isNotNull, isNull, sql } from "drizzle-orm";

import { items, photos } from "../../db/schema";
import { derivedName, derivedNameColumns } from "./derived-name";

/**
 * **What a piece looks like in a list, and what "in the wardrobe" means.**
 *
 * This file holds no query of its own. Plan 1's `listItems` lived here until
 * plan 2 Task 6, which replaced it with `queryItems`
 * (`src/features/query/sql.ts`) — the grid is that function with no filters,
 * and the route calls it directly. Two list paths, one filtered and one not,
 * is how the grid and the filtered view come to disagree about what the
 * wardrobe contains; it is the same drift Task 9 had to fix one level down,
 * where the page excluded archived pieces and the count beside it did not.
 *
 * What stays here is what every list of pieces shares: the summary shape and
 * its projection (`queryItems` and `listArchived` both draw the same tile),
 * the archive predicates, the page-size bounds, and the placeholder name.
 */

/**
 * One item as the wardrobe grid needs it (FR-7.1).
 *
 * `thumbnailUrl` is the **stable per-version app route** from Task 12, never
 * a signed storage URL, and that is a requirement rather than a convenience
 * (NFR-3.6). A signed URL expires in five minutes; this payload is a
 * document a browser, a CDN or a later service worker may hold on to, so a
 * signed URL inside it is a credential with a shelf life in a container
 * without one — cache it once and the grid serves dead links until it is
 * evicted. The route itself re-checks ownership on every request and 302s to
 * a freshly signed URL, which is what lets this string be both public-shaped
 * and safe.
 *
 * It is `null` only when the item has no primary photo. Nothing in plan 1
 * produces that state — `createItemFromPhoto` always sets `primaryPhotoId`
 * in the same transaction — but `items.primary_photo_id` is
 * `on delete set null`, so deleting a photo reaches it. The type carries the
 * absence instead of fabricating a URL that would 404: the grid has to draw
 * something either way, and a `null` says which.
 *
 * `createdAt` is an ISO-8601 string at millisecond precision. The cursor
 * does *not* use it — see `queryItems`.
 */
export type ItemSummary = {
  id: string;
  displayName: string;
  thumbnailUrl: string | null;
  createdAt: string;
  processing: boolean;
  /**
   * The two tags NFR-8.3's alternative text is built from, and FR-2.5's
   * `displayName` with them — the kind dimension's value and the first value
   * of the qualifier dimension (Category and Colour in the shipped
   * vocabulary; see `src/features/vocabulary/dimensions.ts`). `null` for a
   * piece carrying nothing in that dimension.
   *
   * They are in the payload rather than left to the client to fetch because
   * the alternative text is drawn by `ItemTile`, next to the name, from the
   * same two values the name came from: a second read would let the label and
   * the alt text describe the piece differently, which is the one thing
   * NFR-8.3's formula exists to prevent.
   */
  category: string | null;
  colour: string | null;
};

/**
 * **"In the wardrobe", and its complement** (FR-8.2).
 *
 * An archived piece is still the user's — the row, its photographs and its
 * tags all survive (NFR-7.3) — but it is not in the wardrobe: it must leave
 * normal browsing, filter results, and the count beside them. These two
 * predicates are the whole of that distinction, declared next to each other
 * and in one place, because:
 *
 * - **the page and the `total` are separate statements**, so an exclusion
 *   added to one and not the other shows 11 tiles under the word 12 — which
 *   reads as a bug in archiving rather than a bug in the count;
 * - plan 2 Task 6's `queryItems` (every filtered read, its `total`, its facet
 *   counts and its relax counts), `listArchived`'s complement, and the
 *   per-account item cap when it is filled in (HARDENING H1) each need the
 *   same condition, and a second spelling of it is how one of them keeps
 *   counting archived pieces.
 *
 * Drizzle's `isNull`/`isNotNull` build immutable SQL fragments, so sharing
 * one object across queries — and across the four statements `queryItems`
 * and its two aggregates issue — is safe.
 */
export const NOT_ARCHIVED = isNull(items.archivedAt);

/** The complement of `NOT_ARCHIVED` — what the archive screen lists. */
export const ARCHIVED = isNotNull(items.archivedAt);

/** The page size `GET /api/items` uses when the caller does not say. */
export const DEFAULT_PAGE_SIZE = 40;

/** The largest page any caller can ask for. */
export const MAX_PAGE_SIZE = 100;

/** One page of a list of pieces — what `queryItems` returns. */
export type ItemsPage = {
  items: ItemSummary[];
  nextCursor: string | null;
  total: number;
};

/**
 * The placeholder name an unnamed item is shown under (FR-2.5).
 *
 * The common case, not the edge case: `createItemFromPhoto` writes no name,
 * so every item is unnamed until the user types one. FR-2.5's real derivation
 * is "Beige overshirt" — Colour plus Category — and neither tag existed until
 * plan 2 Task 5, which added `derivedName` in front of this and kept this
 * shape as its **last resort, for a piece carrying no tags at all**. The
 * prefix is therefore load-bearing across plans: plan 2's own later tasks
 * assert `/^Piece added/`.
 *
 * Formatted in UTC so the string is the same wherever it is rendered, and
 * so a test can assert it. The cost is that an upload just after midnight in
 * a positive offset reads as the previous day; plan 2's derivation is what
 * removes that, and it is not worth a timezone preference on the account to
 * fix a placeholder.
 */
const PLACEHOLDER_DATE = new Intl.DateTimeFormat("en-GB", {
  day: "numeric",
  month: "long",
  year: "numeric",
  timeZone: "UTC",
});

export function placeholderName(createdAt: Date): string {
  return `Piece added ${PLACEHOLDER_DATE.format(createdAt)}`;
}

/**
 * The columns an `ItemSummary` is built from, and the function that builds
 * it — shared so that the grid (`queryItems`) and the archive screen
 * (`listArchived`, `./lifecycle.ts`) cannot disagree about what a piece looks
 * like. The two screens draw the same tile; two copies of this projection is
 * how one of them ends up with a thumbnail URL of the wrong shape, or with
 * a piece that renders as still-processing on one screen and finished on the
 * other.
 *
 * `status` comes from the left-joined `photos` row, so it is null for a piece
 * whose primary photograph is gone — which is also why `thumbnailUrl` is
 * nullable. Every caller must carry that join, scoped by `userId`.
 *
 * **A function of `userId` since plan 2 Task 5**, because FR-2.5's two tag
 * columns (`derivedNameColumns`) are scoped on the account rather than on
 * the outer row — which is what keeps the two dimension lookups to one
 * evaluation per statement instead of one per piece. The two statements that
 * build their own SQL by hand (`searchItems`, `listBands`) carry the same two
 * expressions rather than a second spelling of them; `ItemSummaryRow` makes
 * that a type error to forget, which is the only thing standing between a
 * piece called "Beige overshirt" in the grid and the same piece called "Piece
 * added 3 November 2026" in a search result.
 */
export function itemSummaryColumns(userId: string) {
  return {
    id: items.id,
    name: items.name,
    createdAt: items.createdAt,
    primaryPhotoId: items.primaryPhotoId,
    status: photos.status,
    ...derivedNameColumns(userId),
  } as const;
}

export type ItemSummaryRow = {
  id: string;
  name: string | null;
  createdAt: Date;
  primaryPhotoId: string | null;
  status: "pending" | "ready" | "failed" | null;
  category: string | null;
  colour: string | null;
};

/**
 * `created_at` as a UTC ISO-8601 string, **for the callers that build their
 * statement by hand** (`db.execute(sql`…`)` rather than the query builder).
 *
 * It exists because of a driver behaviour that is invisible until it is a
 * `TypeError`: drizzle's node-postgres session installs an *identity* type
 * parser for `timestamptz`, `timestamp`, `date` and `interval`
 * (`node_modules/drizzle-orm/node-postgres/session.cjs`) and relies on its own
 * column mappers to build the `Date`. A builder query therefore hands
 * `createdAt` over as a `Date`, and a raw `db.execute` hands the *same column*
 * over as a string — so `toItemSummary` threw `row.createdAt.toISOString is
 * not a function` in `searchItems` and `listBands`, both of which need one
 * statement and so cannot use the builder.
 *
 * Formatting it in Postgres rather than parsing whatever the driver happened
 * to print is the same choice `queryItems`' cursor makes, for the same reason:
 * the default `timestamptz` output depends on the session's `DateStyle` and
 * `TimeZone`, and `new Date(…)` on `2026-11-01 09:00:00+00` is a
 * non-standard-format parse. This string is unambiguous, and `new Date(…)` of
 * it is exact to the millisecond `ItemSummary.createdAt` carries.
 *
 * `.US` keeps all six fractional digits, which costs nothing here and is what
 * makes the expression reusable as `queryItems`' cursor key — where a
 * millisecond round trip would stop the cursor excluding the row it was taken
 * from.
 */
export const ISO_CREATED_AT = sql<string>`to_char(${items.createdAt} at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"')`;

export function toItemSummary(row: ItemSummaryRow): ItemSummary {
  return {
    id: row.id,
    // FR-2.5. The user's own name if they set one; otherwise the piece is
    // named by its tags, and only a piece carrying neither falls back to the
    // date. One place decides what a piece is called — `altTextFor` reads
    // `displayName` rather than deriving its own.
    displayName:
      row.name !== null && row.name.trim().length > 0
        ? row.name
        : derivedName({
            category: row.category,
            colours: [row.colour],
            createdAt: row.createdAt,
          }),
    category: row.category,
    colour: row.colour,
    thumbnailUrl:
      row.primaryPhotoId === null
        ? null
        : `/api/photos/${row.primaryPhotoId}/thumb`,
    createdAt: row.createdAt.toISOString(),
    // FR-4.8. `pending` is the only in-flight state: `failed` is finished,
    // and showing it as processing would promise a thumbnail that is never
    // coming.
    processing: row.status === "pending",
  };
}
