import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import path from "node:path";

import { and, eq } from "drizzle-orm";
import { afterAll, afterEach, beforeEach, describe, expect, it } from "vitest";

import {
  DELETE as COVER_DELETE,
  GET as COVER_GET,
  POST as COVER_POST,
} from "../../../src/app/api/outfits/[outfitId]/cover/route";
import { db } from "../../../src/db";
import { items, outfits, photos, users } from "../../../src/db/schema";
import { env } from "../../../src/env";
import { createItemFromPhoto } from "../../../src/features/items/create";
import {
  coverKey,
  coverPrefix,
  removeCoverPhoto,
  setCoverPhoto,
} from "../../../src/features/outfits/cover";
import { createOutfit, deleteOutfit } from "../../../src/features/outfits/manage";
import { createSession } from "../../../src/lib/auth/session";
import { renderDisplay, renderThumbnail } from "../../../src/lib/images/render";
import {
  PROCESS_PHOTO_QUEUE,
  getJobQueue,
  stopJobQueue,
} from "../../../src/lib/jobs/queue";
import { reclaimOrphanedPhotoObjects } from "../../../src/lib/jobs/sweep";
import { getObjectStore, photoKey } from "../../../src/lib/storage";
import { resetTestDb } from "../../helpers/db";
import { routeContext, routePost, routeRequest } from "../../helpers/route";

const FIXTURES_DIR = path.join(__dirname, "../../fixtures");

function fixture(name: string): Buffer {
  return readFileSync(path.join(FIXTURES_DIR, name));
}

const store = getObjectStore();

/** A well-formed id that was never issued. */
const MISSING_UUID = "00000000-0000-4000-8000-000000000000";

/** Not an id at all — the shape that raises SQLSTATE 22P02 unguarded. */
const MALFORMED_ID = "not-a-uuid";

/**
 * Prefixes to sweep out of object storage after each test — not optional
 * tidiness. `resetTestDb` truncates the tables but cannot touch Garage, so an
 * object whose rows have been truncated is by definition an orphan, and
 * `tests/lib/jobs/sweep.test.ts` asserts the sweep returns *exactly* the one
 * orphan it planted. Every file in this suite that puts an object cleans up
 * after itself for that reason.
 */
const userPrefixes: string[] = [];

async function createUser(
  email: string,
): Promise<{ userId: string; token: string }> {
  const [row] = await db
    .insert(users)
    .values({
      email,
      passwordHash: "not-a-real-hash",
      emailVerifiedAt: new Date(),
    })
    .returning({ id: users.id });
  const { token } = await createSession(row.id);
  userPrefixes.push(`users/${row.id}/`);
  return { userId: row.id, token };
}

/** Two pieces and an outfit made of them — the minimum FR-9.3 allows. */
async function createOutfitFor(userId: string): Promise<string> {
  const ids: string[] = [];
  for (let index = 0; index < 2; index++) {
    const [row] = await db
      .insert(items)
      .values({ userId })
      .returning({ id: items.id });
    ids.push(row.id);
  }
  const result = await createOutfit({ userId, itemIds: ids });
  if (!result.ok) {
    throw new Error(`could not create the fixture outfit: ${result.error}`);
  }
  return result.value.outfitId;
}

async function coverPointerOf(outfitId: string): Promise<string | null> {
  const [row] = await db
    .select({ coverPhotoId: outfits.coverPhotoId })
    .from(outfits)
    .where(eq(outfits.id, outfitId));
  return row.coverPhotoId;
}

/** Every object this outfit has, in key order. */
async function coverObjects(
  userId: string,
  outfitId: string,
): Promise<string[]> {
  return (await store.list(coverPrefix(userId, outfitId))).sort();
}

/**
 * The display and thumbnail renditions of `name`, and their stored sizes — the
 * numbers `setCoverPhoto` is expected to produce, computed here from the same
 * render helpers rather than copied as literals.
 */
async function expectedRenditions(name: string): Promise<{
  display: Buffer;
  thumb: Buffer;
  bytes: number;
}> {
  const display = await renderDisplay(fixture(name));
  const thumb = await renderThumbnail(fixture(name));
  return {
    display: display.buffer,
    thumb: thumb.buffer,
    bytes: display.bytes + thumb.bytes,
  };
}

/**
 * Real `photos` rows summing to exactly `total` stored bytes — the quantity
 * the storage cap reads.
 *
 * Two details that make the cap test discriminate rather than merely pass:
 *
 * - **the bytes are spread over all three columns**, because the cap sums
 *   `original_bytes + display_bytes + thumb_bytes` and a cap that read only
 *   the first would under-count every rendered photograph in the account;
 * - **and over several rows**, because `original_bytes` is an `integer` and
 *   the cap is larger than `int4` can hold — no single row can fill it, which
 *   is worth knowing on its own.
 */
async function fillStorage(userId: string, total: number): Promise<void> {
  const [item] = await db
    .insert(items)
    .values({ userId })
    .returning({ id: items.id });
  const perRow = 999_999_999;
  let remaining = total;
  const values: {
    userId: string;
    itemId: string;
    originalBytes: number;
    displayBytes: number;
    thumbBytes: number;
    status: "ready";
  }[] = [];
  while (remaining > 0) {
    const bytes = Math.min(perRow, remaining);
    remaining -= bytes;
    const third = Math.floor(bytes / 3);
    values.push({
      userId,
      itemId: item.id,
      originalBytes: bytes - 2 * third,
      displayBytes: third,
      thumbBytes: third,
      status: "ready",
    });
  }
  await db.insert(photos).values(values);
}

describe("outfit cover photographs", () => {
  beforeEach(async () => {
    await resetTestDb();
  });

  afterEach(async () => {
    for (const prefix of userPrefixes.splice(0)) {
      const keys = await store.list(prefix);
      if (keys.length > 0) {
        await store.delete(keys);
      }
    }
  });

  afterAll(async () => {
    await stopJobQueue();
  });

  describe("setCoverPhoto", () => {
    it("stores a cover photograph and points the outfit at it", async () => {
      const { userId } = await createUser("cover@example.com");
      const outfitId = await createOutfitFor(userId);
      const expected = await expectedRenditions("upright.jpg");

      const result = await setCoverPhoto({
        userId,
        outfitId,
        bytes: fixture("upright.jpg"),
      });

      expect(result.ok).toBe(true);
      const photoId = result.ok ? result.value.photoId : "";
      expect(await coverPointerOf(outfitId)).toBe(photoId);

      // The bytes, not just the keys: a put of the wrong rendition under the
      // right key would pass an `exists` check.
      expect(await store.get(coverKey(userId, outfitId, "display"))).toEqual(
        expected.display,
      );
      expect(await store.get(coverKey(userId, outfitId, "thumb"))).toEqual(
        expected.thumb,
      );
    });

    it("stores a display and a thumbnail and nothing else — no master, no cutout", async () => {
      const { userId } = await createUser("versions@example.com");
      const outfitId = await createOutfitFor(userId);

      await setCoverPhoto({ userId, outfitId, bytes: fixture("upright.jpg") });

      // FR-4.1/FR-4.2 belong to garments. A cover is a photograph of a person:
      // it is never normalised, so there is no cutout, and no master is kept
      // either — there is nothing a cover would ever be re-rendered for.
      expect(await coverObjects(userId, outfitId)).toEqual(
        [
          coverKey(userId, outfitId, "display"),
          coverKey(userId, outfitId, "thumb"),
        ].sort(),
      );
      expect(
        (await coverObjects(userId, outfitId)).filter(
          (key) => key.includes("cutout") || key.includes("original"),
        ),
      ).toHaveLength(0);
    });

    it("reuses the upload validation and the size limit, and stores nothing when it refuses", async () => {
      const { userId } = await createUser("validation@example.com");
      const outfitId = await createOutfitFor(userId);

      const notAnImage = await setCoverPhoto({
        userId,
        outfitId,
        bytes: fixture("not-an-image.pdf"),
      });
      const truncated = await setCoverPhoto({
        userId,
        outfitId,
        bytes: fixture("truncated.jpg"),
      });
      const tooLarge = await setCoverPhoto({
        userId,
        outfitId,
        // One byte past NFR-3.4's ceiling, and a real JPEG header in front of
        // it: the refusal has to come from the length and not from the sniff.
        bytes: Buffer.concat([
          fixture("upright.jpg"),
          Buffer.alloc(15 * 1024 * 1024),
        ]),
      });

      expect(!notAnImage.ok && notAnImage.error).toBe("unsupported_format");
      expect(!truncated.ok && truncated.error).toBe("corrupt_image");
      expect(!tooLarge.ok && tooLarge.error).toBe("too_large");
      expect(await coverPointerOf(outfitId)).toBeNull();
      expect(await coverObjects(userId, outfitId)).toEqual([]);
    });

    it("counts against the storage cap, to the byte", async () => {
      const { userId } = await createUser("caps@example.com");
      const outfitId = await createOutfitFor(userId);
      const expected = await expectedRenditions("upright.jpg");

      // Real rows carrying real byte counts, leaving exactly one byte less
      // headroom than this cover needs. Nothing is stubbed: a cap that summed
      // the wrong columns, or another account's, would not fire here.
      await fillStorage(
        userId,
        env.MAX_STORAGE_BYTES_PER_ACCOUNT - expected.bytes + 1,
      );

      const over = await setCoverPhoto({
        userId,
        outfitId,
        bytes: fixture("upright.jpg"),
      });

      expect(!over.ok && over.error).toBe("storage_cap_reached");
      // Refused before the put, which is the whole point of a cap.
      expect(await coverObjects(userId, outfitId)).toEqual([]);
      expect(await coverPointerOf(outfitId)).toBeNull();

      // The control, and the byte that makes it discriminate: with exactly
      // enough headroom the same call succeeds. A cap compared the wrong way
      // round, or against the wrong quantity, fails one of these two.
      await db.delete(photos).where(eq(photos.userId, userId));
      await fillStorage(
        userId,
        env.MAX_STORAGE_BYTES_PER_ACCOUNT - expected.bytes,
      );
      const exactly = await setCoverPhoto({
        userId,
        outfitId,
        bytes: fixture("upright.jpg"),
      });
      expect(exactly.ok).toBe(true);
    });

    it("weighs each account's own usage and not another's", async () => {
      const full = await createUser("full@example.com");
      const empty = await createUser("empty@example.com");
      const fullOutfit = await createOutfitFor(full.userId);
      const emptyOutfit = await createOutfitFor(empty.userId);
      await fillStorage(full.userId, env.MAX_STORAGE_BYTES_PER_ACCOUNT);

      // **Both directions in one test, deliberately.** A cap that read "some
      // account's" usage rather than this one's passes whichever of these two
      // it happens to land on and fails the other, so the pair discriminates
      // without depending on the order Postgres returns rows in — which is
      // how an earlier, one-directional version of this test survived a cap
      // with its `where` clause deleted.
      const refused = await setCoverPhoto({
        userId: full.userId,
        outfitId: fullOutfit,
        bytes: fixture("upright.jpg"),
      });
      const allowed = await setCoverPhoto({
        userId: empty.userId,
        outfitId: emptyOutfit,
        bytes: fixture("upright.jpg"),
      });

      expect(!refused.ok && refused.error).toBe("storage_cap_reached");
      expect(allowed.ok).toBe(true);
    });

    it("replacing the cover leaves no object from the previous one", async () => {
      const { userId } = await createUser("replace@example.com");
      const outfitId = await createOutfitFor(userId);
      const first = await setCoverPhoto({
        userId,
        outfitId,
        bytes: fixture("upright.jpg"),
      });
      const second = await setCoverPhoto({
        userId,
        outfitId,
        bytes: fixture("photo.png"),
      });

      expect(first.ok && second.ok).toBe(true);
      // A new token, so a cached cover URL stops resolving to the photograph
      // the user just replaced.
      expect(first.ok && second.ok && first.value.photoId).not.toBe(
        second.ok ? second.value.photoId : "",
      );
      expect(await coverPointerOf(outfitId)).toBe(
        second.ok ? second.value.photoId : "",
      );

      // Two objects, both of them the *second* photograph. A key that carried
      // the cover's own id would leave four, and the first person's
      // photograph would still be in the bucket.
      const expected = await expectedRenditions("photo.png");
      expect(await coverObjects(userId, outfitId)).toHaveLength(2);
      expect(await store.get(coverKey(userId, outfitId, "display"))).toEqual(
        expected.display,
      );
      expect(await store.get(coverKey(userId, outfitId, "thumb"))).toEqual(
        expected.thumb,
      );
    });

    it("refuses a stranger's outfit, an id never issued, a deleted one and a malformed one identically", async () => {
      const { userId } = await createUser("owner@example.com");
      const stranger = await createUser("stranger@example.com");
      const theirs = await createOutfitFor(stranger.userId);
      const deleted = await createOutfitFor(userId);
      await deleteOutfit({ userId, outfitId: deleted });

      const refusals = [];
      for (const outfitId of [theirs, MISSING_UUID, deleted, MALFORMED_ID]) {
        refusals.push(
          await setCoverPhoto({
            userId,
            outfitId,
            bytes: fixture("upright.jpg"),
          }),
        );
      }

      // Deep equality on the whole `Result`, not just on `error`: NFR-4.3 is
      // that the four are indistinguishable, and a shape that differed in any
      // other field would still leak which ids exist.
      for (const refusal of refusals) {
        expect(refusal).toEqual({ ok: false, error: "not_found" });
      }
      // And the stranger's own cover was not written by our call.
      expect(await coverObjects(stranger.userId, theirs)).toEqual([]);
    });

    it("refuses on ownership before it looks at the bytes", async () => {
      // **The ordering is the leak**, and it is the half the test above
      // cannot see: every refusal there is reached with a *valid* photograph,
      // so a version of `setCoverPhoto` that validated first and checked the
      // owner afterwards would still answer `not_found` and still pass. With
      // bytes that are not an image at all, the two orders give different
      // answers — `unsupported_format` means "that outfit exists, your file
      // is the problem", which is exactly what NFR-4.3 says a stranger must
      // not be able to learn.
      const { userId } = await createUser("order-owner@example.com");
      const stranger = await createUser("order-stranger@example.com");
      const theirs = await createOutfitFor(stranger.userId);

      for (const outfitId of [theirs, MISSING_UUID, MALFORMED_ID]) {
        expect(
          await setCoverPhoto({
            userId,
            outfitId,
            bytes: fixture("not-an-image.pdf"),
          }),
        ).toEqual({ ok: false, error: "not_found" });
      }
      // Nothing was stored under either account's prefix on the way to that
      // answer.
      expect(await coverObjects(stranger.userId, theirs)).toEqual([]);
      expect(await coverObjects(userId, theirs)).toEqual([]);
    });
  });

  /**
   * **Review Focus 5 — FR-9.7, NFR-4.5.** An outfit cover is a photograph of a
   * person. It is never normalised, never sent to any provider, and stored
   * under a prefix no sweep over `photos` can reach.
   *
   * Each test below pairs the cover with a *garment* going through the
   * ordinary path, against the same queue, the same table and the same sweep.
   * A zero that is never compared with a non-zero is not evidence: every one
   * of these assertions would also pass if the fixture never decoded, if the
   * queue were never started, or if nothing ran at all.
   */
  describe("Review Focus 5: a cover goes nowhere", () => {
    it("never enqueues normalisation for a cover photograph, where a garment upload does", async () => {
      const { userId } = await createUser("queue@example.com");
      const outfitId = await createOutfitFor(userId);
      const boss = await getJobQueue();
      // Jobs outlive the app tables `resetTestDb` truncates.
      await boss.deleteAllJobs(PROCESS_PHOTO_QUEUE);

      // The control first, so the queue is proven live before the zero below
      // is read off it.
      const garment = await createItemFromPhoto({
        userId,
        bytes: fixture("upright.jpg"),
      });
      const afterGarment = await boss.findJobs<{ photoId: string }>(
        PROCESS_PHOTO_QUEUE,
        { queued: true },
      );
      expect(afterGarment).toHaveLength(1);
      expect(afterGarment[0].data).toEqual({
        photoId: garment.ok ? garment.value.photoId : "",
      });

      const cover = await setCoverPhoto({
        userId,
        outfitId,
        bytes: fixture("upright.jpg"),
      });

      // The cover really was stored — otherwise this test would pass by
      // having done nothing at all.
      expect(cover.ok).toBe(true);
      expect(await coverObjects(userId, outfitId)).toHaveLength(2);
      // And the queue is exactly as the garment left it.
      expect(
        await boss.findJobs(PROCESS_PHOTO_QUEUE, { queued: true }),
      ).toHaveLength(1);
    }, 30_000);

    it("never gives a cover photograph a photos row, where a garment upload does", async () => {
      const { userId } = await createUser("rows@example.com");
      const outfitId = await createOutfitFor(userId);

      const cover = await setCoverPhoto({
        userId,
        outfitId,
        bytes: fixture("upright.jpg"),
      });

      // `photos` is the table the normalisation worker claims from, the table
      // plan 3's autofill will read to find bytes to send to a provider, and
      // the table the orphan sweep walks. There is no provider adapter in the
      // tree yet, so this — a cover that is not in that table at all — is the
      // structural guarantee standing behind "never sent to a provider",
      // rather than a call count on something that does not exist.
      expect(cover.ok).toBe(true);
      expect(await db.select().from(photos)).toHaveLength(0);
      expect(await coverPointerOf(outfitId)).toBe(
        cover.ok ? cover.value.photoId : "",
      );

      // The control: the same account, the same bytes, through the garment
      // path, does get a row — so the emptiness above is about covers and not
      // about this test's fixtures.
      await createItemFromPhoto({ userId, bytes: fixture("upright.jpg") });
      expect(await db.select().from(photos)).toHaveLength(1);
    }, 30_000);

    it("the orphan sweep reclaims a garment object with no row and never a cover", async () => {
      const { userId } = await createUser("sweep@example.com");
      const outfitId = await createOutfitFor(userId);
      await setCoverPhoto({ userId, outfitId, bytes: fixture("upright.jpg") });

      // A garment object with no `photos` row — the state an upload
      // interrupted between the put and the commit leaves behind.
      const orphan = photoKey(userId, randomUUID(), "original");
      await store.put(orphan, Buffer.from("orphaned bytes"), "image/jpeg");

      // The production thresholds are a 24-hour object age and a 60-second
      // put-to-begin margin, neither of which a test can wait for; both are
      // switched off here for the reasons `tests/lib/jobs/sweep.test.ts`
      // records at length. What is under test is which keys the sweep
      // *considers*, and that is unaffected by either.
      const reclaimed = await reclaimOrphanedPhotoObjects({
        minAgeMs: -10_000,
        putToBeginMarginMs: -60 * 60_000,
      });

      // A cover deliberately has no `photos` row, so by the sweep's own rule
      // it would be rubbish — and it must not be: these are the user's
      // photographs of people. The separation is the key prefix, not a
      // predicate anybody has to remember.
      expect(reclaimed).toContain(orphan);
      expect(await store.exists(orphan)).toBe(false);
      for (const key of await coverObjects(userId, outfitId)) {
        expect(reclaimed).not.toContain(key);
        expect(await store.exists(key)).toBe(true);
      }
      expect(await coverObjects(userId, outfitId)).toHaveLength(2);
    }, 30_000);

    it("keeps a cover inside the account's own prefix, which is what account deletion purges", async () => {
      const { userId } = await createUser("account@example.com");
      const outfitId = await createOutfitFor(userId);

      await setCoverPhoto({ userId, outfitId, bytes: fixture("upright.jpg") });

      // NFR-4.6's `deleteAccount` is plan 1 Task 17 and is milestone 2: it
      // does not exist yet, so "account deletion removes cover photographs"
      // has no reachable precondition and a test asserting it could not fail
      // for the right reason (the precedent is this plan's Task 1, which says
      // the same about purging outfits). What *is* assertable, and is the
      // whole of what that deletion will do, is the key shape: every cover
      // object sits under `users/{userId}/`, the single prefix Task 17
      // deletes. A cover stored anywhere else would survive the account.
      const keys = await coverObjects(userId, outfitId);
      expect(keys).toHaveLength(2);
      for (const key of keys) {
        expect(key.startsWith(`users/${userId}/`)).toBe(true);
      }
      expect(await store.list(`users/${userId}/`)).toEqual(
        expect.arrayContaining(keys),
      );
    });
  });

  describe("removeCoverPhoto", () => {
    it("clears the pointer and deletes the objects", async () => {
      const { userId } = await createUser("remove@example.com");
      const outfitId = await createOutfitFor(userId);
      await setCoverPhoto({ userId, outfitId, bytes: fixture("upright.jpg") });

      const result = await removeCoverPhoto({ userId, outfitId });

      expect(result.ok).toBe(true);
      expect(await coverPointerOf(outfitId)).toBeNull();
      expect(await coverObjects(userId, outfitId)).toEqual([]);
    });

    it("refuses a stranger's outfit, an id never issued and a malformed one identically", async () => {
      const { userId } = await createUser("remove-owner@example.com");
      const stranger = await createUser("remove-stranger@example.com");
      const theirs = await createOutfitFor(stranger.userId);
      await setCoverPhoto({
        userId: stranger.userId,
        outfitId: theirs,
        bytes: fixture("upright.jpg"),
      });

      for (const outfitId of [theirs, MISSING_UUID, MALFORMED_ID]) {
        expect(await removeCoverPhoto({ userId, outfitId })).toEqual({
          ok: false,
          error: "not_found",
        });
      }
      // The stranger's cover is untouched, which is the half a refusal that
      // only got the return value right would miss.
      expect(await coverObjects(stranger.userId, theirs)).toHaveLength(2);
      expect(await coverPointerOf(theirs)).not.toBeNull();
    });
  });

  describe("deleteOutfit", () => {
    it("deletes the cover's objects with the outfit", async () => {
      const { userId } = await createUser("delete@example.com");
      const outfitId = await createOutfitFor(userId);
      const other = await createOutfitFor(userId);
      await setCoverPhoto({ userId, outfitId, bytes: fixture("upright.jpg") });
      await setCoverPhoto({ userId, outfitId: other, bytes: fixture("photo.png") });

      expect((await deleteOutfit({ userId, outfitId })).ok).toBe(true);

      // No foreign key can do this: a cover is deliberately not a `photos`
      // row, and the bytes are not rows at all. Nothing sweeps the outfit
      // prefix either, so if this delete does not happen a photograph of a
      // person outlives the outfit the user deleted, indefinitely.
      expect(await coverObjects(userId, outfitId)).toEqual([]);
      // The other outfit's cover is the control: a prefix delete one segment
      // too short would take both.
      expect(await coverObjects(userId, other)).toHaveLength(2);
    });

    it("keeps every piece, and the outfit's own row is gone", async () => {
      const { userId } = await createUser("delete-pieces@example.com");
      const outfitId = await createOutfitFor(userId);
      await setCoverPhoto({ userId, outfitId, bytes: fixture("upright.jpg") });

      await deleteOutfit({ userId, outfitId });

      // FR-9.8, re-asserted here because this task changed `deleteOutfit`:
      // reaching into object storage must not have cost the row delete or the
      // pieces.
      expect(await db.select().from(items).where(eq(items.userId, userId))).toHaveLength(2);
      expect(
        await db.select().from(outfits).where(eq(outfits.id, outfitId)),
      ).toHaveLength(0);
    });
  });

  describe("the cover route", () => {
    const url = (outfitId: string, query = "") =>
      `http://localhost:3000/api/outfits/${outfitId}/cover${query}`;

    function form(bytes: Buffer, name = "me.jpg"): FormData {
      const body = new FormData();
      body.set("photo", new File([new Uint8Array(bytes)], name, { type: "image/jpeg" }));
      return body;
    }

    it("accepts a multipart cover, serves it to its owner, and removes it", async () => {
      const { userId, token } = await createUser("route@example.com");
      const outfitId = await createOutfitFor(userId);

      const posted = await COVER_POST(
        routePost(url(outfitId), {
          body: form(fixture("upright.jpg")),
          sessionToken: token,
        }),
        routeContext({ outfitId }),
      );
      expect(posted.status).toBe(201);
      expect(await coverPointerOf(outfitId)).not.toBeNull();

      const served = await COVER_GET(
        routeRequest(url(outfitId, "?version=thumb"), { sessionToken: token }),
        routeContext({ outfitId }),
      );
      // A 302 to a short-lived signed storage URL, never the bytes: the app
      // must not proxy object storage (NFR-3.6).
      expect(served.status).toBe(302);
      const target = served.headers.get("location") ?? "";
      expect(target).toContain(coverKey(userId, outfitId, "thumb"));
      expect(target).toContain("X-Amz-Signature");

      const removed = await COVER_DELETE(
        routeRequest(url(outfitId), { sessionToken: token }),
        routeContext({ outfitId }),
      );
      expect(removed.status).toBe(204);
      expect(await coverPointerOf(outfitId)).toBeNull();
    }, 30_000);

    it("serves a cover only to its owner", async () => {
      const { userId, token } = await createUser("serve-owner@example.com");
      const stranger = await createUser("serve-stranger@example.com");
      const outfitId = await createOutfitFor(userId);
      await setCoverPhoto({ userId, outfitId, bytes: fixture("upright.jpg") });

      const owner = await COVER_GET(
        routeRequest(url(outfitId, "?version=display"), { sessionToken: token }),
        routeContext({ outfitId }),
      );
      expect(owner.status).toBe(302);

      // Every refusal is the same empty 404 — a stranger, nobody at all, an
      // id never issued, a malformed id, an unknown version, and an outfit
      // with no cover (NFR-4.3). A 403 anywhere here would confirm the id.
      const noCover = await createOutfitFor(userId);
      const refusals = [
        await COVER_GET(
          routeRequest(url(outfitId, "?version=display"), {
            sessionToken: stranger.token,
          }),
          routeContext({ outfitId }),
        ),
        await COVER_GET(
          routeRequest(url(outfitId, "?version=display")),
          routeContext({ outfitId }),
        ),
        await COVER_GET(
          routeRequest(url(MISSING_UUID, "?version=display"), {
            sessionToken: token,
          }),
          routeContext({ outfitId: MISSING_UUID }),
        ),
        await COVER_GET(
          routeRequest(url(MALFORMED_ID, "?version=display"), {
            sessionToken: token,
          }),
          routeContext({ outfitId: MALFORMED_ID }),
        ),
        await COVER_GET(
          routeRequest(url(outfitId, "?version=original"), {
            sessionToken: token,
          }),
          routeContext({ outfitId }),
        ),
        await COVER_GET(
          routeRequest(url(noCover, "?version=display"), { sessionToken: token }),
          routeContext({ outfitId: noCover }),
        ),
      ];

      for (const refusal of refusals) {
        expect(refusal.status).toBe(404);
        expect(await refusal.text()).toBe("");
        expect(refusal.headers.get("location")).toBeNull();
      }
    }, 30_000);

    it("maps each refusal to its own status and a plain-language sentence", async () => {
      const { userId, token } = await createUser("route-fail@example.com");
      const stranger = await createUser("route-fail-stranger@example.com");
      const outfitId = await createOutfitFor(userId);

      // A stranger's outfit: the same empty 404 the GET gives, so a POST
      // cannot be used to discover which outfit ids exist either.
      const notMine = await COVER_POST(
        routePost(url(outfitId), {
          body: form(fixture("upright.jpg")),
          sessionToken: stranger.token,
        }),
        routeContext({ outfitId }),
      );
      expect(notMine.status).toBe(404);
      expect(await notMine.text()).toBe("");
      expect(await coverPointerOf(outfitId)).toBeNull();

      const signedOut = await COVER_POST(
        routePost(url(outfitId), { body: form(fixture("upright.jpg")) }),
        routeContext({ outfitId }),
      );
      expect(signedOut.status).toBe(401);

      const noPart = await COVER_POST(
        routePost(url(outfitId), { body: new FormData(), sessionToken: token }),
        routeContext({ outfitId }),
      );
      expect(noPart.status).toBe(400);
      expect(((await noPart.json()) as { error: string }).error).toBe("no_photo");

      const notAnImage = await COVER_POST(
        routePost(url(outfitId), {
          body: form(fixture("not-an-image.pdf"), "me.jpg"),
          sessionToken: token,
        }),
        routeContext({ outfitId }),
      );
      const body = (await notAnImage.json()) as {
        error: string;
        message: string;
      };
      expect(notAnImage.status).toBe(415);
      expect(body.error).toBe("unsupported_format");
      // NFR-5.8: a sentence a person can act on, never the code itself.
      expect(body.message).not.toContain(body.error);
      expect(body.message).toMatch(/^[A-Z].*[.?]$/);
    }, 30_000);

    it("spends the same upload budget as the capture path", async () => {
      // NFR-4.8. The cost being limited is a decode and a stored object,
      // which this route spends exactly as `POST /api/items/upload` does, so
      // it consumes the same `upload:<userId>` counter rather than a second
      // budget that would double what one account can spend per hour while
      // both limits still looked correct.
      const { userId, token } = await createUser("rate@example.com");
      const outfitId = await createOutfitFor(userId);
      const { rateLimits } = await import("../../../src/db/schema");

      await COVER_POST(
        routePost(url(outfitId), {
          body: form(fixture("upright.jpg")),
          sessionToken: token,
        }),
        routeContext({ outfitId }),
      );

      const [row] = await db
        .select()
        .from(rateLimits)
        .where(and(eq(rateLimits.key, `upload:${userId}`)));
      expect(row?.count).toBe(1);
    }, 30_000);
  });
});
