import { NextResponse, type NextRequest } from "next/server";

import {
  deletePhoto,
  setPrimaryPhoto,
} from "../../../../../../features/items/photos";
import { getUserForRequest } from "../../../../../../lib/auth/cookies";

/** `pg` is native; nothing in this app runs on the Edge runtime (CLAUDE.md). */
export const runtime = "nodejs";

const CACHE_CONTROL = "private, max-age=0, must-revalidate";

/**
 * One photograph of one piece: promote it, or delete it (FR-2.6).
 *
 * Both handlers name a row in their URL, so every refusal that could confirm
 * an id is the same empty 404 (NFR-4.3) — a photograph that is not yours, a
 * photograph of a different piece, and ids that were never issued are
 * indistinguishable. The two exceptions are honest rather than identifying: a
 * missing session is a 401, and refusing to delete a piece's only photograph
 * is a 409 with a sentence, because the caller owns the row, asked for
 * something coherent, and needs to be told why not.
 */
export async function PATCH(
  request: NextRequest,
  context: { params: Promise<{ itemId: string; photoId: string }> },
): Promise<NextResponse> {
  const user = await getUserForRequest(request);
  if (!user) {
    return NextResponse.json({ error: "unauthorized" }, { status: 401 });
  }

  // The only property this route accepts, and it must be `true`: a PATCH is
  // the obvious place for a later "rotate" or "caption", and a body shape
  // that silently ignores what it does not understand is how a request that
  // did nothing reports success.
  const body: unknown = await request.json().catch(() => null);
  const primary =
    typeof body === "object" && body !== null
      ? (body as { primary?: unknown }).primary
      : undefined;
  if (primary !== true) {
    return NextResponse.json(
      {
        error: "unsupported_change",
        message: "That request did not say what to change about the photograph.",
      },
      { status: 400 },
    );
  }

  const { itemId, photoId } = await context.params;
  const result = await setPrimaryPhoto({ userId: user.id, itemId, photoId });
  if (!result.ok) {
    return notFound();
  }

  return new NextResponse(null, { status: 204 });
}

export async function DELETE(
  request: NextRequest,
  context: { params: Promise<{ itemId: string; photoId: string }> },
): Promise<NextResponse> {
  const user = await getUserForRequest(request);
  if (!user) {
    return NextResponse.json({ error: "unauthorized" }, { status: 401 });
  }

  const { itemId, photoId } = await context.params;
  const result = await deletePhoto({ userId: user.id, itemId, photoId });
  if (!result.ok) {
    if (result.error === "last_photo") {
      return NextResponse.json(
        {
          error: "last_photo",
          message:
            "Every piece needs at least one photograph. Add another one first, or delete the whole piece.",
        },
        { status: 409 },
      );
    }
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
