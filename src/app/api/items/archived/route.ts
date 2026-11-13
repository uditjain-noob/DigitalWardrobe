import { NextResponse, type NextRequest } from "next/server";

import { listArchived } from "../../../../features/items/lifecycle";
import { getUserForRequest } from "../../../../lib/auth/cookies";

/** `pg` is native; nothing in this app runs on the Edge runtime (CLAUDE.md). */
export const runtime = "nodejs";

/** One user's private data, revalidated on every use — as `GET /api/items`. */
const CACHE_CONTROL = "private, max-age=0, must-revalidate";

/**
 * The signed-in account's archived pieces (FR-8.3).
 *
 * **401, not 404**, for the same reason `GET /api/items` answers 401: this
 * URL names no row — the collection exists for every account — so nothing
 * about the status is identifying, and telling a signed-out client to sign in
 * is the honest answer. Which pieces exist is decided entirely inside
 * `listArchived`, by `userId`.
 *
 * The path is a static segment beside `[itemId]`, which Next resolves in
 * favour of the static one, so `archived` is never read as a piece's id.
 */
export async function GET(request: NextRequest): Promise<NextResponse> {
  const user = await getUserForRequest(request);
  if (!user) {
    return NextResponse.json({ error: "unauthorized" }, { status: 401 });
  }

  const archived = await listArchived({ userId: user.id });

  // Wrapped in an object rather than returned as a bare array: `listArchived`
  // is unpaginated today and a later `nextCursor` has somewhere to go.
  return NextResponse.json(
    { items: archived },
    { headers: { "Cache-Control": CACHE_CONTROL } },
  );
}
