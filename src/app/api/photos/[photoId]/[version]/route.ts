import { NextResponse, type NextRequest } from "next/server";

import {
  isPhotoVersion,
  resolvePhotoUrl,
} from "../../../../../features/photos/resolve";
import { getUserForRequest } from "../../../../../lib/auth/cookies";

/**
 * `sharp`, `heic-convert` and `pg` are native; nothing in this app may run on
 * the Edge runtime (CLAUDE.md). Stated here as well as elsewhere because a
 * route file is where someone would add `export const runtime` without
 * thinking.
 */
export const runtime = "nodejs";

/**
 * How long a client may reuse this redirect *response*. Shorter than the
 * signed target's own 300 s lifetime, so a cached 302 can never outlive the
 * URL it points at.
 */
const CACHE_CONTROL = "private, max-age=60";

/**
 * One rendition of one photo (NFR-3.6).
 *
 * This URL is the stable, per-version address of a photo — the only one that
 * ever reaches a page, a JSON payload or a cache. It checks ownership and
 * then 302s to a short-lived signed storage URL; the bytes never pass
 * through this process. Two things follow, and both are requirements rather
 * than implementation details:
 *
 * - **Do not replace this with a proxy**, and do not put signed URLs into
 *   JSON payloads instead. The redirect is what keeps object bytes off the
 *   app's CPU and bandwidth, and what lets a later service worker cache a
 *   photo against an address that does not expire (NFR-1.4). A signed URL in
 *   a cacheable payload is a credential with a shelf life inside a document
 *   without one.
 * - **404, never 403.** A signed-out request, a photo belonging to someone
 *   else, an id that was never issued and a rendition the worker has not
 *   produced yet all return the same empty 404 (NFR-4.3) — so the response
 *   never confirms that a photo id exists. `resolvePhotoUrl` keeps that true
 *   with a single query filtered by both id and owner; this handler's only
 *   job is not to undo it by reporting its own failure differently.
 */
export async function GET(
  request: NextRequest,
  context: { params: Promise<{ photoId: string; version: string }> },
): Promise<NextResponse> {
  const user = await getUserForRequest(request);
  if (!user) {
    return notFound();
  }

  const { photoId, version } = await context.params;
  if (!isPhotoVersion(version)) {
    // `resolvePhotoUrl` re-checks this; the guard here is what lets the
    // untyped path segment reach it without a cast.
    return notFound();
  }

  const result = await resolvePhotoUrl({ userId: user.id, photoId, version });
  if (!result.ok) {
    return notFound();
  }

  return NextResponse.redirect(result.value.url, {
    status: 302,
    headers: { "Cache-Control": CACHE_CONTROL },
  });
}

/** One empty 404, used for every refusal, so they are indistinguishable. */
function notFound(): NextResponse {
  return new NextResponse(null, {
    status: 404,
    headers: { "Cache-Control": CACHE_CONTROL },
  });
}
