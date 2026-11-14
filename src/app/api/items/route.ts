import { NextResponse, type NextRequest } from "next/server";

import { DEFAULT_PAGE_SIZE } from "../../../features/items/list";
import { queryItems } from "../../../features/query/sql";
import { getUserForRequest } from "../../../lib/auth/cookies";

/**
 * `pg` is native and this handler queries Postgres; nothing in this app may
 * run on the Edge runtime (CLAUDE.md).
 */
export const runtime = "nodejs";

/**
 * A wardrobe is one user's private data, and it changes whenever they add a
 * piece. `private` keeps it out of any shared cache; `max-age=0,
 * must-revalidate` still lets the browser (and, later, the service worker
 * NFR-1.4 anticipates) *store* it and revalidate, which is only sound
 * because the payload contains no signed URLs — see `ItemSummary`.
 */
const CACHE_CONTROL = "private, max-age=0, must-revalidate";

/**
 * One page of the signed-in user's wardrobe (FR-7.1) — the data API NFR-1.4
 * depends on.
 *
 * Query parameters: `limit` (default 40, capped at 100 inside the query) and
 * `cursor`, which is opaque and only ever comes from a previous page's
 * `nextCursor`.
 *
 * The grid is `queryItems` with no filters and the default sort — the same
 * function every filtered surface uses, not a second query beside it (plan 2
 * Task 6). Task 7 adds `tag`, `untagged`, `sort` and `q` here by parsing them
 * into the same call.
 *
 * **401, not 404.** Task 12's photo route answers every refusal with an
 * identical 404 because its URL carries a photo id, and a distinguishable
 * answer would confirm that id exists. Nothing here is identifying: the
 * collection exists for every account and the URL names no row, so the
 * honest status is the one that tells the client to sign in. Which items
 * exist is still decided entirely inside `listItems`, by `userId`.
 */
export async function GET(request: NextRequest): Promise<NextResponse> {
  const user = await getUserForRequest(request);
  if (!user) {
    return NextResponse.json({ error: "unauthorized" }, { status: 401 });
  }

  const requested = Number(request.nextUrl.searchParams.get("limit"));
  // Absent, empty, non-numeric or non-positive all mean "no preference".
  // Anything positive is passed through and clamped to `MAX_PAGE_SIZE` by
  // `queryItems`, so the ceiling lives in exactly one place.
  const limit =
    Number.isFinite(requested) && requested > 0 ? requested : DEFAULT_PAGE_SIZE;

  const page = await queryItems({
    userId: user.id,
    filters: [],
    sort: "newest",
    limit,
    cursor: request.nextUrl.searchParams.get("cursor") ?? undefined,
  });

  return NextResponse.json(page, {
    headers: { "Cache-Control": CACHE_CONTROL },
  });
}
