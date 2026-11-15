import { NextResponse, type NextRequest } from "next/server";

import { renameItem } from "../../../../features/items/detail";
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
 * One piece: rename it (FR-2.5, FR-8.1), archive it, restore it (FR-8.2,
 * FR-8.3), or delete it for good (FR-8.4).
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

  /*
   * Two properties, and **exactly one per request**: `archived` (FR-8.2,
   * FR-8.3) and, since plan 2 Task 12, `name` (FR-2.5, FR-8.1). A body shape
   * that ignores what it does not understand is how a request that did
   * nothing reports success, so anything else is a 400 — the same refusal as
   * the photograph PATCH.
   *
   * One per request rather than both, because both would be two writes with
   * no transaction around them: a rename that landed and an archive that did
   * not would report one status for two outcomes, which is HARDENING H36's
   * shape and not worth repeating for a combination no screen sends.
   *
   * `name: null` is the deliberate "take its name away", which restores
   * FR-2.5's derived name; `renameItem` treats a blank string the same way,
   * because a name made only of whitespace is indistinguishable from no name
   * on every screen that draws it.
   */
  const body: unknown = await request.json().catch(() => null);
  const fields =
    typeof body === "object" && body !== null
      ? (body as { archived?: unknown; name?: unknown })
      : {};
  const { archived } = fields;
  const name =
    typeof fields.name === "string" || fields.name === null
      ? fields.name
      : undefined;

  if (typeof archived !== "boolean" && name === undefined) {
    return NextResponse.json(
      {
        error: "unsupported_change",
        message: "That request did not say what to change about the piece.",
      },
      { status: 400 },
    );
  }
  if (typeof archived === "boolean" && name !== undefined) {
    return NextResponse.json(
      {
        error: "unsupported_change",
        message:
          "That request asked for two changes at once. Send the name and the archive separately.",
      },
      { status: 400 },
    );
  }

  const { itemId } = await context.params;
  const result =
    name !== undefined
      ? await renameItem({ userId: user.id, itemId, name })
      : archived === true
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
