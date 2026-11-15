import { S3ObjectStore } from "./s3";
import type { ObjectStore, PhotoVersion } from "./types";

export type { ObjectStore, PhotoVersion, StoredObject } from "./types";
export { PHOTO_VERSIONS } from "./types";
export { PartialDeleteFailure, S3ObjectStore } from "./s3";

// A single shared client under test, for the same reason as `getMailer()`
// in `src/lib/email/index.ts`: tests run serially against a real,
// per-module-registry instance rather than mocking this boundary.
let store: ObjectStore | undefined;

export function getObjectStore(): ObjectStore {
  if (!store) {
    store = new S3ObjectStore();
  }
  return store;
}

/**
 * Namespaces a photo's object key by user and version:
 * `users/{userId}/photos/{photoId}/{version}`. Tasks 16 and 17 build
 * prefix deletes (`users/{userId}/` and `users/{userId}/photos/{photoId}/`)
 * on this exact shape — do not change it without checking those.
 */
export function photoKey(
  userId: string,
  photoId: string,
  version: PhotoVersion,
): string {
  return `users/${userId}/photos/${photoId}/${version}`;
}

/**
 * The two renditions an outfit cover has (FR-9.7).
 *
 * **There is no `original` and there is no cutout**, and both absences are the
 * requirement rather than an economy. A cover is a photograph of a *person*:
 * FR-4.1's normalisation applies to garment photographs, so there is nothing a
 * master would ever be re-rendered *for*, and keeping one would mean holding a
 * larger copy of a photograph of somebody for no use. Two renditions, both
 * derived on the request path, and that is all a cover ever consists of.
 */
export const COVER_VERSIONS = ["display", "thumb"] as const;

export type CoverVersion = (typeof COVER_VERSIONS)[number];

/**
 * Every object belonging to one outfit: `users/{userId}/outfits/{outfitId}/`.
 *
 * **This prefix is the structural half of NFR-4.5**, and it is worth being
 * exact about what it buys. `reclaimOrphanedPhotoObjects` lists `users/` and
 * then keeps only keys matching `^users/([^/]+)/photos/([^/]+)/(original|
 * display|thumb)$` — so a cover is listed and then dropped, by shape, before
 * any question about rows is asked. That matters because a cover deliberately
 * has **no `photos` row** (see `outfits.cover_photo_id` in
 * `src/db/schema.ts`), which is precisely the condition that sweep deletes
 * on: under the photo prefix, a cover would be correctly identified as
 * rubbish and deleted. The same shape is what keeps covers out of the
 * worker's claim and out of plan 3's autofill, neither of which can see
 * anything that is not a row.
 *
 * It also sits inside `users/{userId}/`, which is the single prefix plan 1
 * Task 17's account deletion removes — so a cover goes with the account
 * without that task having to learn about outfits.
 *
 * Do not move covers under `users/{userId}/photos/`, and do not widen the
 * sweep's pattern to reach them. The separation has to be in the key, because
 * a predicate somebody has to remember to write is the thing this arrangement
 * exists instead of.
 */
export function coverPrefix(userId: string, outfitId: string): string {
  return `users/${userId}/outfits/${outfitId}/`;
}

/**
 * One rendition of one outfit's cover.
 *
 * The outfit's id is in the key and the cover's own id is **not**, so
 * replacing a cover overwrites the two objects in place and can leave no
 * orphan of the photograph it replaced — which for a photograph of a person
 * is the behaviour worth having by construction rather than by a
 * compensating delete that might not run. `outfits.cover_photo_id` is still
 * reissued on every replacement: it is the token a cover URL carries so that
 * a cached copy of the previous photograph stops being addressed, not part of
 * the key.
 */
export function coverKey(
  userId: string,
  outfitId: string,
  version: CoverVersion,
): string {
  return `${coverPrefix(userId, outfitId)}cover-${version}`;
}

/**
 * Removes every object under one outfit's prefix, if there are any.
 *
 * Here rather than in `src/features/outfits/` so that the key shape and its
 * deletion live in one file, and so that `deleteOutfit` can purge a cover
 * without `manage.ts` and `cover.ts` importing each other.
 *
 * It lists rather than naming the two keys it expects, deliberately: a
 * `removeCoverPhoto` whose own delete failed leaves objects behind with the
 * pointer already null, and this is the only thing that ever removes them. A
 * photograph of a person must not survive the outfit it belonged to because
 * an earlier best-effort delete was best-effort.
 */
export async function deleteOutfitObjects(
  userId: string,
  outfitId: string,
): Promise<void> {
  const store = getObjectStore();
  const keys = await store.list(coverPrefix(userId, outfitId));
  if (keys.length > 0) {
    await store.delete(keys);
  }
}
