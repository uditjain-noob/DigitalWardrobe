import { and, desc, eq, isNotNull, isNull, sql } from "drizzle-orm";

import { db } from "../../db";
import { items, photos } from "../../db/schema";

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
 * does *not* use it — see `listItems`.
 */
export type ItemSummary = {
  id: string;
  displayName: string;
  thumbnailUrl: string | null;
  createdAt: string;
  processing: boolean;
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
 * - plan 2 Task 6's `queryItems`, plan 2 Task 13's search and the per-account
 *   item cap when it is filled in (HARDENING H1) each need the same
 *   condition, and a second spelling of it is how one of them keeps counting
 *   archived pieces.
 *
 * Drizzle's `isNull`/`isNotNull` build immutable SQL fragments, so sharing
 * one object across queries is safe — as `CURSOR_TIMESTAMP` below already
 * does.
 */
export const NOT_ARCHIVED = isNull(items.archivedAt);

/** The complement of `NOT_ARCHIVED` — what the archive screen lists. */
export const ARCHIVED = isNotNull(items.archivedAt);

/** The page size `GET /api/items` uses when the caller does not say. */
export const DEFAULT_PAGE_SIZE = 40;

/** The largest page any caller can ask for. */
export const MAX_PAGE_SIZE = 100;

export type ListItemsInput = {
  userId: string;
  limit: number;
  cursor?: string;
};

export type ItemsPage = {
  items: ItemSummary[];
  nextCursor: string | null;
  total: number;
};

/**
 * The cursor's timestamp half, formatted by Postgres rather than by the
 * driver.
 *
 * `to_char` rather than `::text` so the string does not depend on the
 * session's `DateStyle` or `TimeZone`, and `.US` so all six digits survive —
 * `created_at` is microsecond-precision. Reading the column as a JS `Date`
 * instead would silently round it to a millisecond, and a cursor built from
 * the rounded value stops excluding the row it was taken from: measured
 * against this Postgres, `('…10:00:00.123456+00', id) < ('…10:00:00.123+00',
 * id)` is false, so that row comes back on the next page. The payload's own
 * `createdAt` may round — it is only displayed — but the cursor may not.
 */
const CURSOR_TIMESTAMP = sql<string>`to_char(${items.createdAt} at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"')`;

/** The shape `CURSOR_TIMESTAMP` emits, checked before it reaches Postgres. */
const CURSOR_TIMESTAMP_SHAPE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{6}Z$/;

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function encodeCursor(at: string, id: string): string {
  return Buffer.from(`${at}|${id}`, "utf8").toString("base64url");
}

/**
 * Decodes a cursor, or returns `null` for anything this function did not
 * issue.
 *
 * Both halves are shape-checked before the query, because both reach
 * Postgres as a typed literal: `'banana'::timestamptz` raises SQLSTATE 22007
 * and a malformed uuid raises 22P02, and either would escape `listItems` as
 * a thrown error and the route as a 500 — on a path that is just a query
 * string anyone can type. An unusable cursor is treated as no cursor, which
 * restarts the list; the only way to hold one is to have typed it, since
 * every cursor the app hands out round-trips.
 */
function decodeCursor(cursor: string): { at: string; id: string } | null {
  const decoded = Buffer.from(cursor, "base64url").toString("utf8");
  const separator = decoded.indexOf("|");
  if (separator === -1) {
    return null;
  }
  const at = decoded.slice(0, separator);
  const id = decoded.slice(separator + 1);
  if (!CURSOR_TIMESTAMP_SHAPE.test(at) || !UUID.test(id)) {
    return null;
  }
  return { at, id };
}

/**
 * The placeholder name an unnamed item is shown under (FR-2.5).
 *
 * The common case, not the edge case: `createItemFromPhoto` writes no name,
 * so every item is unnamed until the user types one. FR-2.5's real
 * derivation is "Beige overshirt" — Colour plus Category — and neither tag
 * exists until plan 2, which replaces this with `derivedName` and keeps this
 * shape as the last resort for an untagged piece. The prefix is therefore
 * load-bearing across plans.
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
 * it — shared so that the grid (`listItems`) and the archive screen
 * (`listArchived`, `./lifecycle.ts`) cannot disagree about what a piece looks
 * like. The two screens draw the same tile; two copies of this projection is
 * how one of them ends up with a thumbnail URL of the wrong shape, or with
 * a piece that renders as still-processing on one screen and finished on the
 * other.
 *
 * `status` comes from the left-joined `photos` row, so it is null for a piece
 * whose primary photograph is gone — which is also why `thumbnailUrl` is
 * nullable. Every caller must carry that join, scoped by `userId`.
 */
export const ITEM_SUMMARY_COLUMNS = {
  id: items.id,
  name: items.name,
  createdAt: items.createdAt,
  primaryPhotoId: items.primaryPhotoId,
  status: photos.status,
} as const;

export type ItemSummaryRow = {
  id: string;
  name: string | null;
  createdAt: Date;
  primaryPhotoId: string | null;
  status: "pending" | "ready" | "failed" | null;
};

export function toItemSummary(row: ItemSummaryRow): ItemSummary {
  return {
    id: row.id,
    displayName:
      row.name !== null && row.name.trim().length > 0
        ? row.name
        : placeholderName(row.createdAt),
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

/**
 * One page of the user's wardrobe, newest first (FR-7.1).
 *
 * **Pagination is by cursor on `(createdAt, id)`, never by offset.** An
 * offset addresses a position in a result set, so an insert between two page
 * reads shifts every later row down one: the item at the boundary comes back
 * twice and, over a full walk, one item is never returned at all. A cursor
 * addresses a *row*, so the window cannot move under it. Both halves are
 * needed — `created_at` alone is not unique, and not by accident:
 * `defaultNow()` is the transaction timestamp, so every row written by one
 * bulk insert carries the identical value, and a tied block without a
 * tiebreak repeats forever.
 *
 * Scoping is one `where` on `items.userId`, with the photo join carrying the
 * same condition rather than trusting `primary_photo_id` to point somewhere
 * the user owns. A stranger's call and a brand-new account's call are then
 * the same code path and return the same value (NFR-4.3), so an empty
 * wardrobe never confirms that somebody else's is not.
 *
 * `total` is the user's whole item count — independent of `limit`, and not
 * "how many are left" — because FR-7.7's empty state and the grid's count
 * are both about the wardrobe, not about the page.
 *
 * **Archived pieces are in neither** (FR-8.2): both statements carry
 * `NOT_ARCHIVED`, through the one `owned` expression below. See the archive
 * screen's `listArchived` in `./lifecycle.ts` for the complement.
 */
export async function listItems(input: ListItemsInput): Promise<ItemsPage> {
  // `limit` arrives from a query string. `limit 0` would silently return an
  // empty wardrobe and `limit -1` raises an error from Postgres, so the
  // clamp is here, at the boundary, rather than only in the route.
  const limit = Math.min(
    Math.max(Math.trunc(input.limit) || 1, 1),
    MAX_PAGE_SIZE,
  );
  const cursor =
    input.cursor === undefined ? null : decodeCursor(input.cursor);

  // One expression for "this user's wardrobe", used by the page query and by
  // the `total` below. `NOT_ARCHIVED` is in both because it is in this one
  // value: FR-8.2's archived piece has to leave the count as well as the
  // page, and the two are separate statements.
  const owned = and(eq(items.userId, input.userId), NOT_ARCHIVED);

  const rows = await db
    .select({
      ...ITEM_SUMMARY_COLUMNS,
      cursorAt: CURSOR_TIMESTAMP,
    })
    .from(items)
    .leftJoin(
      photos,
      // Scoped by `userId` here too, per CLAUDE.md's one-boundary rule.
      // `primary_photo_id` is not itself proof of ownership — it is a plain
      // FK to `photos`, and plan 2 writes it from user input — so the join
      // states the condition rather than inheriting it.
      and(eq(photos.id, items.primaryPhotoId), eq(photos.userId, input.userId)),
    )
    .where(
      cursor === null
        ? owned
        : and(
            owned,
            // A row-value comparison, so Postgres applies the same
            // lexicographic order the `order by` does. Writing it as
            // `createdAt < x or (createdAt = x and id < y)` would mean two
            // places that have to stay in agreement.
            sql`(${items.createdAt}, ${items.id}) < (${cursor.at}::timestamptz, ${cursor.id}::uuid)`,
          ),
    )
    .orderBy(desc(items.createdAt), desc(items.id))
    // One row past the page, which is how "is there a next page?" is
    // answered without a second count.
    .limit(limit + 1);

  const [counted] = await db
    .select({ total: sql<string>`count(*)` })
    .from(items)
    .where(owned);

  const page = rows.slice(0, limit);
  const last = page.at(-1);
  const nextCursor =
    rows.length > limit && last !== undefined
      ? encodeCursor(last.cursorAt, last.id)
      : null;

  return {
    items: page.map(toItemSummary),
    nextCursor,
    total: Number(counted.total),
  };
}
