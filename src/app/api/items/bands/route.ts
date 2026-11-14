import { NextResponse, type NextRequest } from "next/server";

import { listBands } from "../../../../features/query/bands";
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
 * The wardrobe grouped into bands — Swatch Deck's landing state (FR-7.1,
 * FR-7.2).
 *
 * Takes the same filter parameters as `GET /api/items` (`tag`, `untagged`,
 * `q`) and ignores `sort`, `limit` and `cursor`: a deck is not a page, and
 * each band's few preview pieces are newest-first by `listBands`' own
 * definition.
 *
 * **Two kinds of "dropped" in one payload, and they are different things.**
 * `droppedNames` is this dimension's values that match nothing *under the
 * active filters* — bands the screen must name as it removes them, because
 * with filters on a vanished band reads as a bug. `dropped` is the ids in the
 * **URL** that could not be applied at all. Both exist so that a screen
 * showing less than the user asked for always says why.
 *
 * The path is a static segment beside `[itemId]`, which Next resolves in
 * favour of the static one, so `bands` is never read as a piece's id.
 */
export async function GET(request: NextRequest): Promise<NextResponse> {
  const user = await getUserForRequest(request);
  if (!user) {
    return unauthorized();
  }

  const query = await readWardrobeQuery(user.id, request.nextUrl.searchParams);
  const bands = await listBands(facetQueryOf(query));

  return NextResponse.json(
    { ...bands, dropped: query.dropped },
    { headers: { "Cache-Control": CACHE_CONTROL } },
  );
}
