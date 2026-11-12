import { createHash, randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import path from "node:path";

import { eq } from "drizzle-orm";
import sharp from "sharp";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { db } from "../../../src/db";
import { items, photos, users } from "../../../src/db/schema";
import { processPhoto } from "../../../src/lib/jobs/handlers/process-photo";
import {
  renderDisplay,
  renderMaster,
  renderThumbnail,
} from "../../../src/lib/images/render";
import { getObjectStore, photoKey } from "../../../src/lib/storage";
import { resetTestDb } from "../../helpers/db";

const FIXTURES_DIR = path.join(__dirname, "../../fixtures");

function fixture(name: string): Buffer {
  return readFileSync(path.join(FIXTURES_DIR, name));
}

const store = getObjectStore();

/**
 * Compares image buffers by digest rather than with `toEqual`, for the reason
 * `tests/features/items/create.test.ts` records: a failing `toEqual` on two
 * unequal half-megabyte Buffers sent vitest's deep-equality diff into a loop
 * that ate 10 minutes of CPU before being killed.
 */
function digest(buf: Buffer): string {
  return createHash("sha256").update(buf).digest("hex");
}

/** The bytes actually sitting in the bucket under `key`. */
async function storedBytes(key: string): Promise<Buffer> {
  const response = await fetch(await store.signedGetUrl(key, 60));
  return Buffer.from(await response.arrayBuffer());
}

async function createUser(email: string): Promise<string> {
  const [row] = await db
    .insert(users)
    .values({
      email,
      passwordHash: "not-a-real-hash",
      emailVerifiedAt: new Date(),
    })
    .returning({ id: users.id });
  return row.id;
}

/**
 * The state `createItemFromPhoto` leaves behind: an item, a `pending` photo
 * row, and the master in object storage under the photo's `original` key.
 *
 * Built directly rather than by calling `createItemFromPhoto`, so that a
 * change in the producer cannot silently change what these tests feed the
 * worker — and so the handler's tests do not need the queue stubbed at all.
 * `storedOriginal` is whatever the caller asked to be stored, which is how
 * the corrupt-original cases below are set up.
 */
async function seedPendingPhoto(
  userId: string,
  storedOriginal: Buffer,
): Promise<string> {
  const photoId = randomUUID();
  await store.put(
    photoKey(userId, photoId, "original"),
    storedOriginal,
    "image/jpeg",
  );
  await db.transaction(async (tx) => {
    const [item] = await tx
      .insert(items)
      .values({ userId })
      .returning({ id: items.id });
    await tx.insert(photos).values({
      id: photoId,
      userId,
      itemId: item.id,
      originalBytes: storedOriginal.length,
      status: "pending",
    });
    await tx
      .update(items)
      .set({ primaryPhotoId: photoId })
      .where(eq(items.id, item.id));
  });
  return photoId;
}

/** The seeded case every happy-path test uses: a real master from a fixture. */
async function seedFromFixture(
  userId: string,
  name: string,
): Promise<{ photoId: string; master: Buffer }> {
  const master = (await renderMaster(fixture(name))).buffer;
  const photoId = await seedPendingPhoto(userId, master);
  return { photoId, master };
}

describe("processPhoto", () => {
  // Garage's bucket is volume-backed and shared across runs, so every object
  // written here is cleaned up by prefix afterwards — a leaked object would
  // also silently weaken the object-count assertions below.
  const userPrefixes: string[] = [];

  async function userWithCleanup(email: string): Promise<string> {
    const userId = await createUser(email);
    userPrefixes.push(`users/${userId}/`);
    return userId;
  }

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

  it("renders display and thumb versions and marks the photo ready", async () => {
    const userId = await userWithCleanup("ready@b.com");
    const { photoId } = await seedFromFixture(userId, "upright.jpg");

    await processPhoto(photoId);

    const [photo] = await db
      .select()
      .from(photos)
      .where(eq(photos.id, photoId));
    expect(photo.status).toBe("ready");
    expect(photo.width).toBeGreaterThan(0);
    expect(photo.height).toBeGreaterThan(0);
    expect(await store.exists(photoKey(userId, photoId, "thumb"))).toBe(true);
    expect(await store.exists(photoKey(userId, photoId, "display"))).toBe(true);
    // The original is untouched: the renditions are additions, never a
    // replacement for the one copy of the photograph that exists.
    expect(await store.exists(photoKey(userId, photoId, "original"))).toBe(
      true,
    );
  });

  it("records the rendition byte sizes", async () => {
    const userId = await userWithCleanup("bytes@b.com");
    const { photoId } = await seedFromFixture(userId, "upright.jpg");

    await processPhoto(photoId);

    const [photo] = await db
      .select()
      .from(photos)
      .where(eq(photos.id, photoId));
    expect(photo.displayBytes).toBeGreaterThan(0);
    expect(photo.thumbBytes).toBeGreaterThan(0);
    // Task 13's storage cap sums these columns alongside `originalBytes`, so
    // each has to be the length of the object actually stored under its own
    // key — not the other rendition's, and not the master's.
    expect(photo.displayBytes).toBe(
      (await storedBytes(photoKey(userId, photoId, "display"))).length,
    );
    expect(photo.thumbBytes).toBe(
      (await storedBytes(photoKey(userId, photoId, "thumb"))).length,
    );
    expect(photo.thumbBytes).toBeLessThan(photo.displayBytes ?? 0);
  });

  // Mine, not the plan's. The two columns sit beside `originalBytes`, which is
  // the master's size, so they have to describe the same stored object: the
  // master's post-rotation dimensions, not the display rendition's. The
  // fixture is 4032x3024, so the master is 2560x1920 and the display
  // 1600x1200 — three distinguishable answers, which is what makes this
  // discriminate.
  it("records the master's dimensions, not the display rendition's", async () => {
    const userId = await userWithCleanup("dims@b.com");
    const { photoId, master } = await seedFromFixture(userId, "large-15mb.jpg");

    await processPhoto(photoId);

    const [photo] = await db
      .select()
      .from(photos)
      .where(eq(photos.id, photoId));
    const masterMetadata = await sharp(master).metadata();
    expect(photo.width).toBe(masterMetadata.width);
    expect(photo.height).toBe(masterMetadata.height);
    expect(photo.width).toBe(2560);
    expect(photo.height).toBe(1920);

    const display = await renderDisplay(master);
    expect(photo.width).not.toBe(display.width);
  }, 60_000);

  // Mine. The renditions must be derived from the *stored master* — the only
  // copy the worker has, and the one NFR-3.2 downscaled. Pinned by digest
  // against `renderDisplay`/`renderThumbnail` of those exact bytes, which is
  // what proves the derivation chain rather than merely that two objects of
  // plausible size appeared.
  it("renders both versions from the stored original", async () => {
    const userId = await userWithCleanup("derived@b.com");
    const { photoId, master } = await seedFromFixture(userId, "rotated-90.jpg");

    await processPhoto(photoId);

    expect(digest(await storedBytes(photoKey(userId, photoId, "display")))).toBe(
      digest((await renderDisplay(master)).buffer),
    );
    expect(digest(await storedBytes(photoKey(userId, photoId, "thumb")))).toBe(
      digest((await renderThumbnail(master)).buffer),
    );
    // And at least one rendition is demonstrably not the master copied under
    // another key. Asserted on the thumb rather than the display, because of
    // something this test found: this fixture's master is 800x600, below the
    // 1600 px display edge, so `renderDisplay` re-encodes it at the same size
    // and quality and the display rendition comes out **byte-identical to the
    // master**. That is correct behaviour (`withoutEnlargement`), and it
    // means a display-vs-master inequality would be asserting the fixture's
    // size rather than the worker's work. The thumb's 400 px edge always
    // differs.
    expect(
      digest(await storedBytes(photoKey(userId, photoId, "thumb"))),
    ).not.toBe(digest(master));
  });

  it("marks the photo failed, keeping the original, when rendering throws", async () => {
    const userId = await userWithCleanup("failed@b.com");
    // A real decode failure from a real file, not a stubbed renderer:
    // `truncated.jpg` ends mid-scan, and sharp raises `VipsJpeg: premature
    // end of JPEG image` on it (measured). This is also the one case
    // `decodeUpload`'s small validation decode is documented to let through
    // on a large fixture, so it is the genuine arrival path for a stored
    // master the worker cannot render.
    const photoId = await seedPendingPhoto(userId, fixture("truncated.jpg"));

    // It rethrows, which is a deliberate departure from the plan's sketch:
    // without a throw pg-boss's three retries (the plan's own Step 4) are
    // unreachable, so a transient storage or database failure would strand
    // the photo `failed` with nothing ever re-attempting it. A retry that
    // succeeds sets the row back to `ready`.
    await expect(processPhoto(photoId)).rejects.toThrow(
      /premature end of JPEG/,
    );

    const [photo] = await db
      .select()
      .from(photos)
      .where(eq(photos.id, photoId));
    expect(photo.status).toBe("failed");
    expect(photo.displayBytes).toBeNull();
    expect(photo.thumbBytes).toBeNull();
    // The whole point: a failed rendition must never cost the user their
    // photo, and must not leave a half-written rendition behind either.
    expect(await store.exists(photoKey(userId, photoId, "original"))).toBe(
      true,
    );
    expect(await store.list(`users/${userId}/`)).toEqual([
      photoKey(userId, photoId, "original"),
    ]);
  });

  // Mine. The other way the worker can fail with the row intact: the row says
  // `pending` and the object it names is not there (an orphan's mirror image,
  // and what a hand-deleted object looks like). It must be a clean `failed`,
  // not a crash that leaves the row `pending` forever.
  it("marks the photo failed when the stored original is missing", async () => {
    const userId = await userWithCleanup("noobject@b.com");
    const { photoId } = await seedFromFixture(userId, "upright.jpg");
    await store.delete([photoKey(userId, photoId, "original")]);

    await expect(processPhoto(photoId)).rejects.toThrow(/original/);

    const [photo] = await db
      .select()
      .from(photos)
      .where(eq(photos.id, photoId));
    expect(photo.status).toBe("failed");
    expect(await store.list(`users/${userId}/`)).toHaveLength(0);
  });

  it("reports the real failure even when marking the row failed also fails", async () => {
    // The failure path writes `status: 'failed'` and then rethrows. If the
    // database is the broken thing, that write throws too — and an unguarded
    // `await` would propagate *its* error instead, replacing the diagnosis in
    // the one place anyone reads it (pg-boss persists what a handler throws
    // into `pgboss.job.output`). The original error has to survive.
    const userId = await userWithCleanup("doublefault@b.com");
    const { photoId } = await seedFromFixture(userId, "upright.jpg");
    await store.delete([photoKey(userId, photoId, "original")]);

    const update = vi.spyOn(db, "update").mockImplementation(() => {
      throw new Error("could not mark the row failed");
    });
    try {
      await expect(processPhoto(photoId)).rejects.toThrow(/original/);
    } finally {
      update.mockRestore();
    }
  });

  it("is idempotent: running twice leaves one ready photo and no duplicate objects", async () => {
    const userId = await userWithCleanup("idempotent@b.com");
    const { photoId, master } = await seedFromFixture(userId, "upright.jpg");

    await processPhoto(photoId);
    const first = await db.select().from(photos).where(eq(photos.id, photoId));
    await processPhoto(photoId);
    const second = await db.select().from(photos).where(eq(photos.id, photoId));

    expect(second).toHaveLength(1);
    expect(second[0].status).toBe("ready");
    // Byte-identical rows, not merely both `ready`: a second run that
    // recorded different sizes would mean the renditions are not
    // deterministic, and Task 13's cap sums those columns.
    expect(second[0]).toEqual(first[0]);
    // Exactly three objects, because the keys are derived from the photo id
    // rather than minted per run.
    expect((await store.list(`users/${userId}/`)).sort()).toEqual([
      photoKey(userId, photoId, "display"),
      photoKey(userId, photoId, "original"),
      photoKey(userId, photoId, "thumb"),
    ]);
    expect(digest(await storedBytes(photoKey(userId, photoId, "display")))).toBe(
      digest((await renderDisplay(master)).buffer),
    );
  });

  // Mine, and the one the sweep depends on. Idempotency under *sequential*
  // runs is the easy half; every re-enqueue path in this task (the stranded
  // sweep, a pg-boss retry, a duplicate job from a redelivery) can put two
  // runs in flight at the same moment, against the same row and the same two
  // object keys.
  it("is idempotent under concurrent runs of the same photo", async () => {
    const userId = await userWithCleanup("concurrent@b.com");
    const { photoId, master } = await seedFromFixture(userId, "upright.jpg");

    await Promise.all([
      processPhoto(photoId),
      processPhoto(photoId),
      processPhoto(photoId),
      processPhoto(photoId),
    ]);

    const rows = await db.select().from(photos).where(eq(photos.id, photoId));
    expect(rows).toHaveLength(1);
    expect(rows[0].status).toBe("ready");
    expect(rows[0].displayBytes).toBe((await renderDisplay(master)).bytes);
    expect(rows[0].thumbBytes).toBe((await renderThumbnail(master)).bytes);
    expect((await store.list(`users/${userId}/`)).sort()).toEqual([
      photoKey(userId, photoId, "display"),
      photoKey(userId, photoId, "original"),
      photoKey(userId, photoId, "thumb"),
    ]);
    // The bytes under each key are a whole rendition, not two interleaved
    // puts: four concurrent writers wrote the same deterministic bytes, so
    // the digest still has to match.
    expect(digest(await storedBytes(photoKey(userId, photoId, "display")))).toBe(
      digest((await renderDisplay(master)).buffer),
    );
    expect(digest(await storedBytes(photoKey(userId, photoId, "thumb")))).toBe(
      digest((await renderThumbnail(master)).buffer),
    );
  }, 30_000);

  it("resolves without error for a photo id that no longer exists", async () => {
    const userId = await userWithCleanup("gone@b.com");

    await expect(
      processPhoto("00000000-0000-0000-0000-000000000000"),
    ).resolves.toBeUndefined();

    expect(await store.list(`users/${userId}/`)).toHaveLength(0);
  });

  // Mine. The job payload carries only a photo id, so the row is the single
  // boundary that decides which user's prefix the renditions are written
  // under (CLAUDE.md's one-boundary rule). A second user's photo in the
  // database is what makes a wrong join or a wrong `userId` visible.
  it("writes the renditions under the owning user's prefix only", async () => {
    const owner = await userWithCleanup("owner@b.com");
    const other = await userWithCleanup("other@b.com");
    const { photoId } = await seedFromFixture(owner, "upright.jpg");
    await seedFromFixture(other, "photo.png");

    await processPhoto(photoId);

    expect((await store.list(`users/${owner}/photos/${photoId}/`)).sort()).toEqual(
      [
        photoKey(owner, photoId, "display"),
        photoKey(owner, photoId, "original"),
        photoKey(owner, photoId, "thumb"),
      ],
    );
    // The other user's photo was not processed as a side effect.
    expect(await store.list(`users/${other}/`)).toHaveLength(1);
    const [otherPhoto] = await db
      .select()
      .from(photos)
      .where(eq(photos.userId, other));
    expect(otherPhoto.status).toBe("pending");
  });
});
