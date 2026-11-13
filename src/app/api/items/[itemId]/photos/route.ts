import { NextResponse, type NextRequest } from "next/server";

import { addPhotoToItem, listPhotos } from "../../../../../features/items/photos";
import { getUserForRequest } from "../../../../../lib/auth/cookies";
import { consumeRateLimit } from "../../../../../lib/limits/rate-limit";
import {
  UPLOAD_RATE_LIMIT,
  UPLOAD_RATE_WINDOW_SECONDS,
  uploadFailure,
} from "../../upload/failure";

/**
 * `sharp`, `heic-convert` and `pg` are native and the POST below reaches all
 * three. Nothing in this app runs on the Edge runtime (CLAUDE.md).
 */
export const runtime = "nodejs";

/** The form field the photographs screen sends its photograph in. */
const PHOTO_FIELD = "photo";

/** One user's private data, revalidated on every use — as `GET /api/items`. */
const CACHE_CONTROL = "private, max-age=0, must-revalidate";

/**
 * One piece's photographs (FR-2.6).
 *
 * **404, not 401, for a piece that is not yours** — and the same 404 for a
 * piece that does not exist, because this URL names a row and a
 * distinguishable answer would confirm that the id exists (NFR-4.3). A
 * missing session is still a 401: nothing about it is identifying, and
 * telling a signed-out client to sign in is the honest answer.
 */
export async function GET(
  request: NextRequest,
  context: { params: Promise<{ itemId: string }> },
): Promise<NextResponse> {
  const user = await getUserForRequest(request);
  if (!user) {
    return NextResponse.json({ error: "unauthorized" }, { status: 401 });
  }

  const { itemId } = await context.params;
  const result = await listPhotos({ userId: user.id, itemId });
  if (!result.ok) {
    return notFound();
  }

  return NextResponse.json(
    { photos: result.value },
    { headers: { "Cache-Control": CACHE_CONTROL } },
  );
}

/**
 * Adds another photograph to a piece (FR-2.6). A `multipart/form-data` POST
 * with a single `photo` part, exactly like `POST /api/items/upload`.
 *
 * The order mirrors that route, and the rate limit is deliberately **the same
 * counter** (`upload:<userId>`, NFR-4.8): the cost being limited is a decode
 * and a stored object, which this path spends just as the capture path does,
 * and a second independent budget would double what one account can spend per
 * hour while both limits still looked correct. HARDENING H4's interaction
 * between that number and the decode timeout therefore covers this route too.
 */
export async function POST(
  request: NextRequest,
  context: { params: Promise<{ itemId: string }> },
): Promise<NextResponse> {
  const user = await getUserForRequest(request);
  if (!user) {
    return NextResponse.json(
      {
        error: "unauthorized",
        message: "Sign in to add photographs to your wardrobe.",
      },
      { status: 401 },
    );
  }

  const { allowed, retryAfterSeconds } = await consumeRateLimit(
    `upload:${user.id}`,
    UPLOAD_RATE_LIMIT,
    UPLOAD_RATE_WINDOW_SECONDS,
  );
  if (!allowed) {
    const { status, body } = uploadFailure("rate_limited");
    return NextResponse.json(body, {
      status,
      headers: { "Retry-After": String(retryAfterSeconds) },
    });
  }

  const { itemId } = await context.params;
  const form = await request.formData().catch(() => null);
  const photo = form?.get(PHOTO_FIELD);
  if (!(photo instanceof File)) {
    return NextResponse.json(
      {
        error: "no_photo",
        message:
          "No photograph arrived with that request. Choose one and try again.",
      },
      { status: 400 },
    );
  }

  const result = await addPhotoToItem({
    userId: user.id,
    itemId,
    bytes: Buffer.from(await photo.arrayBuffer()),
  });

  if (!result.ok) {
    // `item_not_found` is this route's own refusal and takes the same empty
    // 404 as GET. Every other member is a `CreateItemError`, so the status and
    // the sentence come from the one place upload copy lives.
    if (result.error === "item_not_found") {
      return notFound();
    }
    const { status, body } = uploadFailure(result.error);
    return NextResponse.json(body, { status });
  }

  // 201 with the id and no photo URL: the rendition does not exist yet — the
  // worker renders it — and every screen asks for a photograph by its own
  // stable app URL (NFR-3.6).
  return NextResponse.json(result.value, { status: 201 });
}

/** One empty 404, used for every refusal, so they are indistinguishable. */
function notFound(): NextResponse {
  return new NextResponse(null, {
    status: 404,
    headers: { "Cache-Control": CACHE_CONTROL },
  });
}
