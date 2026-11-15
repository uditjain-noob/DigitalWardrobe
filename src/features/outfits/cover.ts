import { randomUUID } from "node:crypto";

import { db } from "../../db";
import { outfits } from "../../db/schema";
import { decodeUpload } from "../../lib/images/decode";
import { renderDisplay, renderThumbnail } from "../../lib/images/render";
import { checkStorageCap } from "../../lib/limits/storage-caps";
import {
  COVER_VERSIONS,
  type CoverVersion,
  coverKey,
  coverPrefix,
  deleteOutfitObjects,
  getObjectStore,
} from "../../lib/storage";
import { err, ok, type Result } from "../../shared/result";
import { isUuid } from "../../shared/uuid";
import { SIGNED_URL_TTL_SECONDS } from "../photos/resolve";

import { MAX_UPLOAD_BYTES } from "../items/create";
import { ownedOutfit } from "./manage";

export { COVER_VERSIONS, coverKey, coverPrefix, type CoverVersion };

/**
 * **An outfit's cover photograph — the sharpest privacy requirement in this
 * app** (FR-9.7, NFR-4.5, Review Focus 5).
 *
 * A cover is a photograph of a *person*. The promise made in the privacy
 * statement a user reads at signup is that it is sent nowhere, and three
 * structural facts are what keep it rather than a predicate somebody has to
 * remember:
 *
 * 1. **It is not a `photos` row.** `outfits.cover_photo_id` is a bare uuid
 *    with no foreign key, and that column's own comment in
 *    `src/db/schema.ts` is where the reasoning lives: `photos` is the table
 *    the normalisation worker claims from, the table plan 3's autofill will
 *    read to find bytes to send to a provider, and the table the orphan sweep
 *    walks. A cover in it would be picked up by each of them *by default*.
 * 2. **It is stored under its own prefix**, `users/{userId}/outfits/
 *    {outfitId}/` — see `coverPrefix`. The orphan sweep lists `users/` and
 *    keeps only keys shaped like a photo key, so a cover is dropped by shape
 *    before any question about rows is asked. That pairing is not incidental:
 *    a cover has no row, which is exactly what that sweep deletes on, so
 *    under the photo prefix it would be reclaimed as rubbish.
 * 3. **Nothing here enqueues anything.** There is no `enqueueProcessPhoto`
 *    in this file, and both renditions are produced inline, so there is no
 *    job carrying a cover's id for a worker to normalise. `process-photo`
 *    takes a `photoId` and reads its row; a cover has neither.
 *
 * What it *does* reuse is plan 1's upload path in full: the same 15 MiB
 * ceiling (`MAX_UPLOAD_BYTES`), the same `decodeUpload` — content sniffing,
 * the pixel ceiling, and the HEIC child process with its timeout and heap cap
 * — and the same renderers, which strip EXIF (including GPS) because sharp
 * copies no metadata unless asked. None of that is weakened for covers; a
 * photograph of a person is if anything the one most worth taking the
 * location out of.
 *
 * What it deliberately does *not* reuse is `prepareStoredMaster`. That
 * function's whole shape is "store a master and write a `photos` row for it",
 * which is the one thing a cover must not do.
 */

/** FR-9.7's optional photograph of the user wearing the outfit. */
export type SetCoverPhotoInput = {
  userId: string;
  outfitId: string;
  bytes: Buffer;
};

export type SetCoverPhotoError =
  | "not_found"
  | "too_large"
  | "unsupported_format"
  | "corrupt_image"
  | "image_too_large"
  | "storage_cap_reached";

/**
 * Attaches a cover photograph to an outfit, replacing any it already had.
 *
 * **The order is the behaviour**, and it is plan 1's order with the row steps
 * taken out:
 *
 * 1. **Id shape, then ownership.** A malformed id is answered before any
 *    statement reaches a `uuid` column (SQLSTATE 22P02, which escapes a route
 *    as a 500), and a stranger is refused before a decode is spent on them.
 *    One statement scoped by id *and* owner, so a non-owner and a
 *    non-existent outfit are literally the same code path (NFR-4.3).
 * 2. **Size** — one length comparison, before anything expensive.
 * 3. **Decode** — the only validation that proves the bytes are an image at
 *    all (NFR-4.9), and the concurrency-capped step for HEIC.
 * 4. **Render both renditions** (NFR-3.2's downscale, EXIF dropped). Before
 *    the cap, because what the cap charges is what is stored.
 * 5. **The cap**, from the stored sizes. See `checkStorageCap` for why this
 *    is wired here and not left as a seam like the capture path's: a cover
 *    has no row, so there is no later moment at which its bytes could be
 *    counted.
 * 6. **Store the two objects**, then **point the outfit at them**. Bytes
 *    before the pointer, so a storage failure can never leave an outfit
 *    claiming a cover that is not there — NFR-5.2's direction. The inverse
 *    cost is two objects nothing references if the update then fails, which
 *    is why the update's own `returning` is checked below.
 *
 * **Replacement overwrites in place.** The cover's id is not in the key (see
 * `coverKey`), so the two puts are the deletion of the previous photograph —
 * no compensating delete to fail, and no window in which two people's
 * photographs are both in the bucket. The reissued `coverPhotoId` is what
 * makes a cached cover URL stop resolving to the photograph that was
 * replaced.
 */
export async function setCoverPhoto(
  input: SetCoverPhotoInput,
): Promise<Result<{ photoId: string }, SetCoverPhotoError>> {
  if (!isUuid(input.outfitId)) {
    return err("not_found");
  }

  const [outfit] = await db
    .select({ id: outfits.id })
    .from(outfits)
    .where(ownedOutfit(input.userId, input.outfitId))
    .limit(1);
  if (outfit === undefined) {
    return err("not_found");
  }

  if (input.bytes.length > MAX_UPLOAD_BYTES) {
    return err("too_large");
  }

  const decoded = await decodeUpload(input.bytes);
  if (!decoded.ok) {
    // `DecodeError`'s three members are members of `SetCoverPhotoError` under
    // the same names, deliberately: why a photograph was refused is the
    // user's business and does not need translating.
    return err(decoded.error);
  }

  // Fed the *decoded* buffer, never `input.bytes`: for a HEIC upload that is
  // `heic-convert`'s JPEG, and handing sharp the HEIC instead would need
  // libheif inside sharp — the portability problem `decodeUpload` exists to
  // avoid.
  const display = await renderDisplay(decoded.value.buffer);
  const thumb = await renderThumbnail(decoded.value.buffer);

  const cap = await checkStorageCap({
    userId: input.userId,
    addingBytes: display.bytes + thumb.bytes,
  });
  if (!cap.ok) {
    return err(cap.error);
  }

  const photoId = randomUUID();
  const store = getObjectStore();
  await store.put(
    coverKey(input.userId, input.outfitId, "display"),
    display.buffer,
    display.contentType,
  );
  await store.put(
    coverKey(input.userId, input.outfitId, "thumb"),
    thumb.buffer,
    thumb.contentType,
  );

  // Scoped by owner again rather than trusting the read above: the outfit can
  // have been deleted while this request was decoding, and this is the
  // statement that decides whether it still exists.
  const [updated] = await db
    .update(outfits)
    .set({ coverPhotoId: photoId })
    .where(ownedOutfit(input.userId, input.outfitId))
    .returning({ id: outfits.id });

  if (updated === undefined) {
    // The outfit went away under us. Nothing references the two objects and
    // nothing ever will — and nothing sweeps this prefix either (that is the
    // point of it) — so a photograph of a person would stay in the bucket
    // indefinitely. Best effort, because the answer to the caller is
    // `not_found` either way and a failing cleanup must not become a
    // different error.
    await deleteOutfitObjects(input.userId, input.outfitId).catch(() => {});
    return err("not_found");
  }

  return ok({ photoId });
}

/**
 * Takes the cover photograph off an outfit (FR-9.7).
 *
 * **Idempotent**: an outfit with no cover is `ok`, not `not_found`, so
 * pressing the button twice is not an error and a refusal always means the
 * outfit is not this account's. The alternative — scoping the update by
 * `cover_photo_id is not null` as well — would make "there was nothing to
 * remove" indistinguishable from "that outfit is not yours", which is the
 * one distinction `not_found` has to keep carrying.
 *
 * Pointer first, objects second — `deletePhoto`'s direction, for its reason:
 * the reverse leaves a cover whose bytes are gone and a screen with no way to
 * clear it. The object delete is best effort: the pointer is already null,
 * which is the state the user asked for and the only state anything reads, so
 * a rejection here would report failure for an operation that succeeded. What
 * it costs is objects nothing references and nothing serves (`resolveCoverUrl`
 * reads the pointer, not the bucket) until the outfit is deleted, at which
 * point `deleteOutfit`'s prefix purge takes them.
 */
export async function removeCoverPhoto(input: {
  userId: string;
  outfitId: string;
}): Promise<Result<void, "not_found">> {
  if (!isUuid(input.outfitId)) {
    return err("not_found");
  }

  const [updated] = await db
    .update(outfits)
    .set({ coverPhotoId: null })
    .where(ownedOutfit(input.userId, input.outfitId))
    .returning({ id: outfits.id });
  if (updated === undefined) {
    return err("not_found");
  }

  await deleteOutfitObjects(input.userId, input.outfitId).catch(() => {});
  return ok(undefined);
}

export function isCoverVersion(value: string): value is CoverVersion {
  return (COVER_VERSIONS as readonly string[]).includes(value);
}

/**
 * Resolves one rendition of one outfit's cover to a short-lived signed
 * storage URL, for the user who owns it (NFR-3.6).
 *
 * The same arrangement as `resolvePhotoUrl`, including the same TTL — one
 * stable app URL that checks ownership and 302s, with the bytes never passing
 * through this process. Do not replace it with a proxy and do not put the
 * signed URL in a JSON payload: the redirect is what keeps object bytes off
 * the app's bandwidth and what lets a later service worker cache against an
 * address that does not expire (NFR-1.4).
 *
 * **Every failure is `not_found`** (NFR-4.3): a stranger's outfit, an id
 * never issued, a malformed id, an unknown version and an outfit with no
 * cover all return the identical value, from one statement scoped by both id
 * and owner.
 *
 * Whether a cover exists is read from the pointer rather than from the
 * bucket, exactly as `resolvePhotoUrl` reads the row's byte counts: the
 * pointer is written only after both objects are stored, so it is
 * authoritative and costs no extra round trip. The consequence, deliberately:
 * a signed URL is handed out without proving the object is there, and a
 * caller following it to a missing object gets the store's own 404 — one
 * network error instead of a HEAD on every cover in the library.
 */
export async function resolveCoverUrl(input: {
  userId: string;
  outfitId: string;
  version: CoverVersion;
}): Promise<Result<{ url: string }, "not_found">> {
  // `version` is typed, but it arrives from a URL, so it is re-checked here:
  // the type is a promise the caller makes, and this is the boundary where
  // that promise is worth nothing.
  if (!isCoverVersion(input.version) || !isUuid(input.outfitId)) {
    return err("not_found");
  }

  const [row] = await db
    .select({ coverPhotoId: outfits.coverPhotoId })
    .from(outfits)
    .where(ownedOutfit(input.userId, input.outfitId))
    .limit(1);
  if (row === undefined || row.coverPhotoId === null) {
    return err("not_found");
  }

  const url = await getObjectStore().signedGetUrl(
    coverKey(input.userId, input.outfitId, input.version),
    SIGNED_URL_TTL_SECONDS,
  );
  return ok({ url });
}
