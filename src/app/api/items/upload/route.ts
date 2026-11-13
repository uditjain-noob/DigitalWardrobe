import { NextResponse, type NextRequest } from "next/server";

import { createItemFromPhoto } from "../../../../features/items/create";
import { getUserForRequest } from "../../../../lib/auth/cookies";
import { consumeRateLimit } from "../../../../lib/limits/rate-limit";

import {
  UPLOAD_RATE_LIMIT,
  UPLOAD_RATE_WINDOW_SECONDS,
  uploadFailure,
} from "./failure";

/**
 * `sharp`, `heic-convert` and `pg` are all native, and this handler reaches
 * every one of them. Nothing in this app runs on the Edge runtime (CLAUDE.md).
 */
export const runtime = "nodejs";

/** The form field the capture screen sends its photograph in. */
const PHOTO_FIELD = "photo";

/**
 * One photograph becomes one item (FR-2.1, FR-2.2).
 *
 * A `multipart/form-data` POST with a single `photo` part. One photograph per
 * request rather than a batch, which is what makes FR-2.3's bulk session
 * possible: the client's queue uploads three at a time and reports each
 * photograph's own state, where a single hundred-file request would be one
 * timeout away from losing the lot and could report nothing until it ended.
 *
 * The order here is the whole of the handler's behaviour:
 *
 * 1. **Session.** A 401 before anything is read.
 * 2. **Rate limit** (NFR-4.8), keyed `upload:<userId>`, consumed *before*
 *    the body is read: the point of a limit on this route is to not spend a
 *    decode, and reading 15 MB off the wire first would give that away.
 * 3. **The part.** Absent or not a file is a 400 — the client's bug, named
 *    plainly rather than passed to the decoder as empty bytes.
 * 4. **`createItemFromPhoto`**, which owns every other rule: verification,
 *    the size ceiling, content sniffing, the master render, storage and the
 *    rows. This handler maps its `Result` to HTTP and nothing more.
 *
 * Note what is *not* here: the file's name and declared MIME type are read
 * from the form and then ignored. Validation is by content (NFR-4.9), and a
 * filename is attacker-controlled text that has no business reaching sharp,
 * a key, or a row.
 */
export async function POST(request: NextRequest): Promise<NextResponse> {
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
      // Without this the client can only guess, and a queue that guesses
      // wrong spends the next window's budget finding out again.
      headers: { "Retry-After": String(retryAfterSeconds) },
    });
  }

  const form = await request.formData().catch(() => null);
  const photo = form?.get(PHOTO_FIELD);
  if (!(photo instanceof File)) {
    return NextResponse.json(
      {
        error: "no_photo",
        message: "No photograph arrived with that request. Choose one and try again.",
      },
      { status: 400 },
    );
  }

  const result = await createItemFromPhoto({
    userId: user.id,
    bytes: Buffer.from(await photo.arrayBuffer()),
  });

  if (!result.ok) {
    const { status, body } = uploadFailure(result.error);
    return NextResponse.json(body, { status });
  }

  // 201 with the ids, and no photo URL: the item's thumbnail does not exist
  // yet — the worker renders it — and the wardrobe grid asks `GET /api/items`
  // for it by its own stable app URL (NFR-3.6). Returning a signed storage
  // URL here would be the one thing that route exists to avoid.
  return NextResponse.json(result.value, { status: 201 });
}
