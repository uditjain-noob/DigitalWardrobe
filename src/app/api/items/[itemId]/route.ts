import { NextResponse, type NextRequest } from "next/server";

import {
  archiveItem,
  deleteItem,
  restoreItem,
} from "../../../../features/items/lifecycle";
import { getUserForRequest } from "../../../../lib/auth/cookies";

/** `pg` is native; nothing in this app runs on the Edge runtime (CLAUDE.md). */
export const runtime = "nodejs";

const CACHE_CONTROL = "private, max-age=0, must-revalidate";

/**
 * One piece: archive it, restore it (FR-8.2, FR-8.3), or delete it for good
 * (FR-8.4).
 *
 * Both handlers name a row in their URL, so every refusal that could confirm
 * an id is the same empty 404 (NFR-4.3) — a piece that is not yours and an id
 * that was never issued are indistinguishable. A missing session is still a
 * 401: nothing about it is identifying.
 *
 * **There is no preview handler.** FR-8.4's confirmation reads
 * `previewDeleteItem`, and its screen (plan 2 Task 13) is a server component
 * that calls it directly — a route for it would be a second way to read the
 * same count, which is exactly what the preview and the delete sharing one
 * expression is meant to prevent.
 */
export async function PATCH(
  request: NextRequest,
  context: { params: Promise<{ itemId: string }> },
): Promise<NextResponse> {
  const user = await getUserForRequest(request);
  if (!user) {
    return NextResponse.json({ error: "unauthorized" }, { status: 401 });
  }

  // `archived` is the only property this route accepts, and it must be a
  // boolean. A PATCH is the obvious place for Task 12's `name`, and a body
  // shape that ignores what it does not understand is how a request that did
  // nothing reports success — the same refusal as the photograph PATCH.
  const body: unknown = await request.json().catch(() => null);
  const archived =
    typeof body === "object" && body !== null
      ? (body as { archived?: unknown }).archived
      : undefined;
  if (typeof archived !== "boolean") {
    return NextResponse.json(
      {
        error: "unsupported_change",
        message: "That request did not say what to change about the piece.",
      },
      { status: 400 },
    );
  }

  const { itemId } = await context.params;
  const result = archived
    ? await archiveItem({ userId: user.id, itemId })
    : await restoreItem({ userId: user.id, itemId });

  if (!result.ok) {
    if (result.error === "item_cap_reached") {
      // NFR-7.3. The caller owns the piece and asked for something coherent,
      // so this is a 409 with a sentence rather than the blanket 404: the
      // answer is "not right now", and the user can act on it.
      return NextResponse.json(
        {
          error: "item_cap_reached",
          message:
            "Your wardrobe is full, so this piece cannot come back yet. Archive or delete something else first.",
        },
        { status: 409 },
      );
    }
    return notFound();
  }

  return new NextResponse(null, { status: 204 });
}

export async function DELETE(
  request: NextRequest,
  context: { params: Promise<{ itemId: string }> },
): Promise<NextResponse> {
  const user = await getUserForRequest(request);
  if (!user) {
    return NextResponse.json({ error: "unauthorized" }, { status: 401 });
  }

  const { itemId } = await context.params;
  const result = await deleteItem({ userId: user.id, itemId });
  if (!result.ok) {
    return notFound();
  }

  return new NextResponse(null, { status: 204 });
}

/** One empty 404, used for every refusal that could confirm an id exists. */
function notFound(): NextResponse {
  return new NextResponse(null, {
    status: 404,
    headers: { "Cache-Control": CACHE_CONTROL },
  });
}
