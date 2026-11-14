import { NextResponse, type NextRequest } from "next/server";

import { queryItems } from "../../../features/query/sql";
import { getUserForRequest } from "../../../lib/auth/cookies";
import {
  CACHE_CONTROL,
  readWardrobeQuery,
  unauthorized,
} from "../query-request";

/**
 * `pg` is native and this handler queries Postgres; nothing in this app may
 * run on the Edge runtime (CLAUDE.md).
 */
export const runtime = "nodejs";

/**
 * One page of the signed-in user's wardrobe, filtered, searched and sorted
 * (FR-7.1, FR-7.4, FR-7.8, FR-7.9, FR-7.12) — the data API NFR-1.4 depends
 * on.
 *
 * Query parameters: `tag` (repeatable), `untagged` (repeatable), `sort`, `q`,
 * `limit` and `cursor`. The first four are `parseFilters`' — see
 * `../query-request.ts` for what each means and why `limit` is clamped
 * downstream.
 *
 * The grid is this same call with no filters: one function for the wardrobe
 * and for every filtered view of it, never two (plan 2 Task 6).
 *
 * **`dropped` is part of the payload, not a detail.** FR-7.12 makes a filter
 * addressable, so a bookmarked link outlives the tag it names; the page then
 * shows the pieces the rest of the filter still reaches and has to say which
 * part it could not honour. Dropping silently gives two screens the user
 * cannot tell apart — a filter that was removed, and a filter that matched
 * more than they expected.
 */
export async function GET(request: NextRequest): Promise<NextResponse> {
  const user = await getUserForRequest(request);
  if (!user) {
    return unauthorized();
  }

  const query = await readWardrobeQuery(
    user.id,
    request.nextUrl.searchParams,
  );
  const page = await queryItems(query);

  return NextResponse.json(
    { ...page, dropped: query.dropped },
    { headers: { "Cache-Control": CACHE_CONTROL } },
  );
}
