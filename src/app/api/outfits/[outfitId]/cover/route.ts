import { NextResponse, type NextRequest } from "next/server";

import {
  type SetCoverPhotoError,
  isCoverVersion,
  removeCoverPhoto,
  resolveCoverUrl,
  setCoverPhoto,
} from "../../../../../features/outfits/cover";
import { getUserForRequest } from "../../../../../lib/auth/cookies";
import { consumeRateLimit } from "../../../../../lib/limits/rate-limit";
import {
  UPLOAD_FAILURES,
  UPLOAD_RATE_LIMIT,
  UPLOAD_RATE_WINDOW_SECONDS,
  type UploadFailureBody,
  uploadFailure,
} from "../../../items/upload/failure";

/**
 * `sharp`, `heic-convert` and `pg` are all native, and the POST below reaches
 * every one of them. Nothing in this app runs on the Edge runtime (CLAUDE.md).
 */
export const runtime = "nodejs";

/** The form field the outfit screen sends its cover photograph in. */
const PHOTO_FIELD = "photo";

/**
 * How long a client may reuse a redirect *response*. Shorter than the signed
 * target's own 300 s lifetime, so a cached 302 can never outlive the URL it
 * points at — `/api/photos/[photoId]/[version]`'s number, for its reason.
 */
const CACHE_CONTROL = "private, max-age=60";

/**
 * Which rendition of the cover the URL is asking for. The default is the
 * large one, so the single-outfit screen's `<img>` needs no query at all and
 * only the library card asks for `thumb`.
 */
const VERSION_PARAM = "version";
const DEFAULT_VERSION = "display";

/**
 * One outfit's cover photograph (FR-9.7) — a photograph of a *person*, which
 * is what makes this the most carefully bounded route in the app. The rules
 * it is enforcing are argued in `src/features/outfits/cover.ts` and in
 * `outfits.cover_photo_id`'s comment; this file maps them to HTTP and adds
 * nothing of its own.
 *
 * `GET` resolves a rendition to a short-lived signed storage URL and 302s to
 * it, exactly as `/api/photos/[photoId]/[version]` does for garments. The
 * bytes never pass through this process (NFR-3.6) — do not replace this with
 * a proxy, and do not return a signed URL in a JSON payload.
 *
 * **404, never 403.** A signed-out request, somebody else's outfit, an id
 * never issued, a malformed id, an unknown version and an outfit with no
 * cover all return the same empty 404 (NFR-4.3), so no response ever confirms
 * that an outfit id exists. `resolveCoverUrl` keeps that true with one
 * statement filtered by both id and owner; this handler's only job is not to
 * undo it by reporting its own failures differently.
 *
 * The cover's URL carries no cache-busting token of its own because the
 * objects are overwritten in place on replacement; `outfits.cover_photo_id`
 * is the token a client appends (`?v=…`) when it wants a new address for a
 * changed cover, and an unknown query parameter is ignored here as anywhere.
 */
export async function GET(
  request: NextRequest,
  context: { params: Promise<{ outfitId: string }> },
): Promise<NextResponse> {
  const user = await getUserForRequest(request);
  if (!user) {
    return notFound();
  }

  const { outfitId } = await context.params;
  const version =
    request.nextUrl.searchParams.get(VERSION_PARAM) ?? DEFAULT_VERSION;
  if (!isCoverVersion(version)) {
    // `resolveCoverUrl` re-checks this; the guard here is what lets the
    // untyped query value reach it without a cast — and `original` arriving
    // from a URL is answered the same way as nonsense, because a cover has
    // no master to serve.
    return notFound();
  }

  const result = await resolveCoverUrl({
    userId: user.id,
    outfitId,
    version,
  });
  if (!result.ok) {
    return notFound();
  }

  return NextResponse.redirect(result.value.url, {
    status: 302,
    headers: { "Cache-Control": CACHE_CONTROL },
  });
}

/**
 * Attaches or replaces an outfit's cover. A `multipart/form-data` POST with a
 * single `photo` part, exactly like `POST /api/items/upload`.
 *
 * The order mirrors that route, and the rate limit is deliberately **the same
 * counter** (`upload:<userId>`, NFR-4.8): what is being limited is a decode
 * and a stored object, which this path spends just as the capture path does,
 * and a second independent budget would double what one account can spend per
 * hour while both limits still looked correct. HARDENING H4's interaction
 * between that number and the HEIC decode timeout therefore covers this route
 * too — and this is the second process that can hold HEIC decode slots, which
 * `HEIC_DECODE_CONCURRENCY`'s own comment anticipated as "a note for plan 4's
 * cover uploads".
 *
 * The file's name and declared MIME type are read from the form and then
 * ignored: validation is by content (NFR-4.9), and a filename is
 * attacker-controlled text with no business reaching sharp, a key, or a row.
 */
export async function POST(
  request: NextRequest,
  context: { params: Promise<{ outfitId: string }> },
): Promise<NextResponse> {
  const user = await getUserForRequest(request);
  if (!user) {
    return NextResponse.json(
      {
        error: "unauthorized",
        message: "Sign in to add a photograph to an outfit.",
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

  const { outfitId } = await context.params;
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

  const result = await setCoverPhoto({
    userId: user.id,
    outfitId,
    bytes: Buffer.from(await photo.arrayBuffer()),
  });

  if (!result.ok) {
    if (result.error === "not_found") {
      return notFound();
    }
    const { status, body } = coverFailure(result.error);
    return NextResponse.json(body, { status });
  }

  // 201 with the token and no URL: the client addresses the cover by this
  // route's own stable URL (NFR-3.6), and the token is what it appends so a
  // replaced cover is not read from a cache.
  return NextResponse.json(result.value, { status: 201 });
}

/**
 * Removes an outfit's cover. 204 and no body — there is nothing to say, and
 * the operation is idempotent, so an outfit that had no cover answers the
 * same way (see `removeCoverPhoto`).
 */
export async function DELETE(
  request: NextRequest,
  context: { params: Promise<{ outfitId: string }> },
): Promise<NextResponse> {
  const user = await getUserForRequest(request);
  if (!user) {
    return NextResponse.json({ error: "unauthorized" }, { status: 401 });
  }

  const { outfitId } = await context.params;
  const result = await removeCoverPhoto({ userId: user.id, outfitId });
  if (!result.ok) {
    return notFound();
  }

  return new NextResponse(null, { status: 204 });
}

/**
 * The status and sentence for one refused cover upload (NFR-5.8).
 *
 * The copy comes from `UPLOAD_FAILURES`, which is where upload copy lives,
 * rather than from a second set of sentences that would drift from it: every
 * member of `SetCoverPhotoError` except `not_found` is also a
 * `CreateItemError` under the same name and means the same thing to a person.
 * `not_found` never reaches here — it is the empty 404 above — and the
 * `Record` type is what makes a seventh member of that union fail `tsc`
 * rather than fall through to a generic "something went wrong".
 */
const COVER_FAILURES: Record<
  Exclude<SetCoverPhotoError, "not_found">,
  { status: number; message: string }
> = {
  too_large: UPLOAD_FAILURES.too_large,
  unsupported_format: UPLOAD_FAILURES.unsupported_format,
  corrupt_image: UPLOAD_FAILURES.corrupt_image,
  image_too_large: UPLOAD_FAILURES.image_too_large,
  storage_cap_reached: UPLOAD_FAILURES.storage_cap_reached,
};

function coverFailure(error: Exclude<SetCoverPhotoError, "not_found">): {
  status: number;
  body: UploadFailureBody;
} {
  const { status, message } = COVER_FAILURES[error];
  return { status, body: { error, message } };
}

/** One empty 404, used for every refusal, so they are indistinguishable. */
function notFound(): NextResponse {
  return new NextResponse(null, {
    status: 404,
    headers: { "Cache-Control": CACHE_CONTROL },
  });
}
