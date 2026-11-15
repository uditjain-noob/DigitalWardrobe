import { NextResponse, type NextRequest } from "next/server";

import { removeItemTag } from "../../../../../../features/items/tagging";
import { getUserForRequest } from "../../../../../../lib/auth/cookies";

/** `pg` is native; nothing in this app runs on the Edge runtime (CLAUDE.md). */
export const runtime = "nodejs";

const CACHE_CONTROL = "private, max-age=0, must-revalidate";

/**
 * **Taking one tag off one piece** (FR-5.13) — `removeItemTag`, and
 * deliberately not `deleteTag`.
 *
 * The two are one letter apart in intent and a wardrobe apart in
 * consequence: this removes a link between a piece and a tag, while
 * `DELETE /api/vocabulary/tags/[tagId]` removes the tag from the vocabulary
 * and from every piece carrying it. The URL is the distinction — a tag id
 * *under* an item id — and the editing screen says which one it is doing
 * before the user taps (§2.5).
 *
 * This is also the way out of the state Task 2 allows: a one-value dimension
 * that already holds two tags, because the dimension was narrowed after the
 * fact. Removing the one named link settles it, and so does a `PUT` to the
 * collection above.
 *
 * Both ids are in the path, so every refusal is the same empty 404 (NFR-4.3):
 * a piece that is not yours, a tag that was never on it, and ids that were
 * never issued are indistinguishable. A missing session is still a 401 —
 * nothing about it is identifying.
 */
export async function DELETE(
  request: NextRequest,
  context: { params: Promise<{ itemId: string; tagId: string }> },
): Promise<NextResponse> {
  const user = await getUserForRequest(request);
  if (!user) {
    return NextResponse.json({ error: "unauthorized" }, { status: 401 });
  }

  const { itemId, tagId } = await context.params;
  const result = await removeItemTag({ userId: user.id, itemId, tagId });

  if (!result.ok) {
    return new NextResponse(null, {
      status: 404,
      headers: { "Cache-Control": CACHE_CONTROL },
    });
  }

  return new NextResponse(null, { status: 204 });
}
