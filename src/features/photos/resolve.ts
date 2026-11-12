import { and, eq } from "drizzle-orm";

import { db } from "../../db";
import { photos } from "../../db/schema";
import { getObjectStore, photoKey, type PhotoVersion } from "../../lib/storage";
import { err, ok, type Result } from "../../shared/result";

/**
 * How long a redirect target stays valid. Short enough that a URL copied out
 * of a browser's network tab is useless within minutes, long enough that a
 * page full of thumbnails finishes loading on a slow connection.
 */
export const SIGNED_URL_TTL_SECONDS = 300;

/** The three renditions, as a runtime set — `PhotoVersion` is types only. */
const PHOTO_VERSIONS: readonly PhotoVersion[] = ["original", "display", "thumb"];

export function isPhotoVersion(value: string): value is PhotoVersion {
  return (PHOTO_VERSIONS as readonly string[]).includes(value);
}

/**
 * UUID shape, any version. Not validation for its own sake: `photos.id` is a
 * Postgres `uuid` column, so a malformed id reaches the server and raises
 * SQLSTATE 22P02 (`invalid input syntax for type uuid`) — measured — which
 * would escape this function as a thrown error and the route as a 500. That
 * is both a crash on a path any stranger can reach and an answer that
 * distinguishes "malformed" from "not yours", so the shape check happens
 * before the query and takes the same `not_found` path as everything else.
 */
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export type ResolvePhotoInput = {
  userId: string;
  photoId: string;
  version: PhotoVersion;
};

/**
 * Resolves one rendition of one photo to a short-lived signed storage URL,
 * for the user who owns it (NFR-3.6).
 *
 * **Every failure is `not_found`, and that is the requirement, not a
 * simplification** (NFR-4.3). A photo belonging to someone else, a photo id
 * that was never issued, a malformed id and a rendition that has not been
 * rendered yet all return the identical value, so nothing an attacker can
 * observe tells them whether a given photo id exists.
 *
 * The ownership check is **one query filtered by both `photoId` and
 * `userId`**. Not two checks that agree — one query, so a non-owner and a
 * non-existent row are literally the same code path and stay that way under
 * refactoring. There is no variant of this function that has looked up the
 * row first and compared `userId` afterwards, because that variant can be
 * "simplified" into a leak.
 *
 * `version` is typed, but it arrives from a URL path, so it is re-checked at
 * runtime: the type is a promise the caller makes, and this is the boundary
 * where that promise is worth nothing.
 *
 * Whether a rendition exists is read from the row's byte counts rather than
 * from the bucket. `display` and `thumb` are written by the Task 11 worker,
 * which records their sizes in the same update that marks the photo `ready`,
 * so the row is authoritative and costs no extra round trip. The
 * consequence, deliberately: a signed URL is handed out without proving the
 * object is there, and a caller following it to a missing object gets the
 * store's own 404 — one network error instead of a HEAD on every thumbnail
 * in the grid.
 */
export async function resolvePhotoUrl(
  input: ResolvePhotoInput,
): Promise<Result<{ url: string }, "not_found">> {
  if (!isPhotoVersion(input.version) || !UUID.test(input.photoId)) {
    return err("not_found");
  }

  const [photo] = await db
    .select({
      displayBytes: photos.displayBytes,
      thumbBytes: photos.thumbBytes,
    })
    .from(photos)
    .where(and(eq(photos.id, input.photoId), eq(photos.userId, input.userId)))
    .limit(1);

  if (!photo) {
    return err("not_found");
  }

  const rendered =
    input.version === "original"
      ? true
      : input.version === "display"
        ? photo.displayBytes !== null
        : photo.thumbBytes !== null;
  if (!rendered) {
    return err("not_found");
  }

  const url = await getObjectStore().signedGetUrl(
    photoKey(input.userId, input.photoId, input.version),
    SIGNED_URL_TTL_SECONDS,
  );

  return ok({ url });
}
