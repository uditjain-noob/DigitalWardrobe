import { NextResponse, type NextRequest } from "next/server";

import { facetCounts, relaxCounts } from "../../../../features/query/sql";
import { getUserForRequest } from "../../../../lib/auth/cookies";
import {
  CACHE_CONTROL,
  facetQueryOf,
  readWardrobeQuery,
  unauthorized,
} from "../../query-request";

/** `pg` is native; nothing in this app runs on the Edge runtime (CLAUDE.md). */
export const runtime = "nodejs";

/**
 * What the filter sheet needs to be honest about what is left: a count per
 * tag, and the price of every way out of an empty result (FR-7.2, FR-7.3,
 * FR-7.7).
 *
 * - **`facets`** — tag id to the number of pieces it would still reach given
 *   the *other* filters. A tag's own dimension's filter is excluded from its
 *   count, which is what keeps the sheet usable once something in it is
 *   ticked; every visible tag gets a key, including the zeroes, because a
 *   missing key and a zero are different things to draw.
 * - **`relax`** — for each applied filter, how many pieces dropping **just
 *   that one** would give. This is the nothing-matches screen, which prices
 *   each offer rather than only apologising.
 *
 * Both take the same `FacetQuery` the grid behind them was built from, so the
 * sheet can never be counting a different wardrobe than the one on screen.
 *
 * Two statements that do not depend on each other, so they are issued
 * together; neither mutates anything, so there is no ordering to preserve.
 *
 * **`relax`'s entries carry `filter`, not `dropped`.** `relaxCounts` names
 * that field `dropped` in TypeScript, where it is unambiguous. In *this*
 * payload the word is already taken by the URL ids that could not be applied
 * at all, and one JSON document with two unrelated `dropped` keys is how a
 * client comes to render the wrong one. Renamed at the adapter, which is the
 * only place the two meanings meet.
 */
export async function GET(request: NextRequest): Promise<NextResponse> {
  const user = await getUserForRequest(request);
  if (!user) {
    return unauthorized();
  }

  const query = await readWardrobeQuery(user.id, request.nextUrl.searchParams);
  const facetQuery = facetQueryOf(query);
  const [facets, relax] = await Promise.all([
    facetCounts(facetQuery),
    relaxCounts(facetQuery),
  ]);

  return NextResponse.json(
    {
      facets,
      relax: relax.map((entry) => ({
        filter: entry.dropped,
        count: entry.count,
      })),
      dropped: query.dropped,
    },
    { headers: { "Cache-Control": CACHE_CONTROL } },
  );
}
