import { NextResponse, type NextRequest } from "next/server";

import {
  DEFAULT_SEARCH_LIMIT,
  searchItems,
} from "../../../features/query/search";
import { getUserForRequest } from "../../../lib/auth/cookies";
import { CACHE_CONTROL, unauthorized } from "../query-request";

/** `pg` is native; nothing in this app runs on the Edge runtime (CLAUDE.md). */
export const runtime = "nodejs";

/**
 * Search over item names, tag names and tag descriptions, each hit saying
 * which of the three matched (FR-7.8).
 *
 * Query parameters: `q`, and `limit` (clamped inside `searchItems`).
 *
 * **A blank `q` is an empty result, not the whole wardrobe.** The grid's own
 * `q` is a *narrowing* and treats a blank term as a no-op, so clearing the
 * search box does not empty the screen. Here the result *is* the search, and
 * "everything you own, with a reason each row matched" is not an answer to a
 * question nobody asked.
 *
 * **`q` reaches `searchItems` exactly as typed.** CLAUDE.md forbids
 * sanitising user text, and there is nothing to sanitise: `%`, `_` and `\`
 * are the user's own characters, escaped as literals inside the `like`
 * (Review Focus 5), so "50%" finds the piece called "50% linen" rather than
 * the whole wardrobe — and a term *ending* in a backslash answers 200 with
 * no hits rather than SQLSTATE 22025 as a 500.
 *
 * No `tag` or `untagged` here: search is its own screen, and a filtered
 * search is `GET /api/items?q=…`, which runs the term through the same
 * engine as one more condition.
 */
export async function GET(request: NextRequest): Promise<NextResponse> {
  const user = await getUserForRequest(request);
  if (!user) {
    return unauthorized();
  }

  const params = request.nextUrl.searchParams;
  const requested = Number(params.get("limit"));
  const hits = await searchItems({
    userId: user.id,
    q: params.get("q") ?? "",
    limit:
      Number.isFinite(requested) && requested > 0
        ? requested
        : DEFAULT_SEARCH_LIMIT,
  });

  // Wrapped in an object rather than returned as a bare array, as
  // `/api/items/archived` is: a later `nextCursor` has somewhere to go.
  return NextResponse.json(
    { hits },
    { headers: { "Cache-Control": CACHE_CONTROL } },
  );
}
