import { NextResponse, type NextRequest } from "next/server";

import {
  addItemTag,
  replaceItemTag,
} from "../../../../../features/items/tagging";
import { getUserForRequest } from "../../../../../lib/auth/cookies";

/** `pg` is native; nothing in this app runs on the Edge runtime (CLAUDE.md). */
export const runtime = "nodejs";

const CACHE_CONTROL = "private, max-age=0, must-revalidate";

/**
 * **One piece's tags: put one on, or set a whole dimension to one**
 * (FR-5.13, FR-5.7).
 *
 * Two verbs, because the feature layer has two and the difference is the
 * whole safety model of the editing screen:
 *
 * | | |
 * |---|---|
 * | `POST` | `addItemTag` — add this tag. Refused with `needs_replace` if the dimension holds one value and the piece already carries another |
 * | `PUT` | `replaceItemTag` — set this dimension to **exactly** this tag, or to nothing for `tagId: null`. The only call that may remove a tag the caller did not name |
 *
 * **`needs_replace` is a 409 with a sentence, not a 404.** Every other
 * refusal here is reached through an id in a path or a body, and the feature
 * functions collapse "not yours" into the same error as "never existed"
 * (NFR-4.3) — so those are one empty 404, as on `api/items/[itemId]`. This
 * one is different in kind: the caller owns both rows and asked for something
 * coherent, and the answer is "not like that, use the replace" — which is
 * something they can act on, and which the screen turns into the question it
 * asks before writing anything (FR-6.6, §2.5).
 *
 * **There is no `GET`.** The screens that list a piece's tags are server
 * components calling `listItemTags` directly, and a route for it would be a
 * second reader of the same rows to keep in step — the same reasoning
 * `api/vocabulary/tags` gives for having no `GET` of its own.
 *
 * `source` is not accepted from a request body. Every write through these two
 * handlers is the user's own, so it takes `addItemTag`'s default of `'user'`;
 * `'auto'` belongs to plan 3's autofill, which applies tags on the server and
 * never through an HTTP shape a client could aim at (FR-6.6 — autofill must
 * not be able to relabel what the user set, and neither must a client).
 */
export async function POST(
  request: NextRequest,
  context: { params: Promise<{ itemId: string }> },
): Promise<NextResponse> {
  const user = await getUserForRequest(request);
  if (!user) {
    return NextResponse.json({ error: "unauthorized" }, { status: 401 });
  }

  const body: unknown = await request.json().catch(() => null);
  const tagId =
    typeof body === "object" && body !== null
      ? (body as { tagId?: unknown }).tagId
      : undefined;
  if (typeof tagId !== "string") {
    // No id was named, so there is nothing a 404 could confirm.
    return NextResponse.json(
      {
        error: "unsupported_change",
        message: "That request did not say which tag to put on the piece.",
      },
      { status: 400 },
    );
  }

  const { itemId } = await context.params;
  const result = await addItemTag({ userId: user.id, itemId, tagId });

  if (!result.ok) {
    if (result.error === "needs_replace") {
      return NextResponse.json(
        {
          error: "needs_replace",
          message:
            "This piece already has a value here, and this dimension holds one. Replace the one it has instead.",
        },
        { status: 409 },
      );
    }
    return notFound();
  }

  return new NextResponse(null, { status: 204 });
}

export async function PUT(
  request: NextRequest,
  context: { params: Promise<{ itemId: string }> },
): Promise<NextResponse> {
  const user = await getUserForRequest(request);
  if (!user) {
    return NextResponse.json({ error: "unauthorized" }, { status: 401 });
  }

  const body: unknown = await request.json().catch(() => null);
  const fields =
    typeof body === "object" && body !== null
      ? (body as { tagTypeId?: unknown; tagId?: unknown })
      : {};
  const { tagTypeId } = fields;
  const tagId = fields.tagId === undefined ? null : fields.tagId;

  if (typeof tagTypeId !== "string") {
    return NextResponse.json(
      {
        error: "unsupported_change",
        message: "That request did not say which dimension to set.",
      },
      { status: 400 },
    );
  }
  // `null` is the deliberate "clear this dimension", which no sequence of
  // adds could express; anything else that is not an id is a malformed
  // request rather than a row that might exist.
  if (tagId !== null && typeof tagId !== "string") {
    return NextResponse.json(
      {
        error: "unsupported_change",
        message:
          "That request did not say which value to set, or to clear it.",
      },
      { status: 400 },
    );
  }

  const { itemId } = await context.params;
  const result = await replaceItemTag({
    userId: user.id,
    itemId,
    tagTypeId,
    tagId,
  });

  return result.ok ? new NextResponse(null, { status: 204 }) : notFound();
}

/** One empty 404, used for every refusal that could confirm an id exists. */
function notFound(): NextResponse {
  return new NextResponse(null, {
    status: 404,
    headers: { "Cache-Control": CACHE_CONTROL },
  });
}
