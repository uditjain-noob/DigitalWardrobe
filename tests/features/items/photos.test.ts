import { readFileSync } from "node:fs";
import path from "node:path";

import { and, eq, sql } from "drizzle-orm";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { db } from "../../../src/db";
import { items, photos, users } from "../../../src/db/schema";
import { createItemFromPhoto } from "../../../src/features/items/create";
import {
  addPhotoToItem,
  deletePhoto,
  listPhotos,
  setPrimaryPhoto,
} from "../../../src/features/items/photos";
import { getObjectStore, photoKey } from "../../../src/lib/storage";
import { resetTestDb } from "../../helpers/db";

const FIXTURES_DIR = path.join(__dirname, "../../fixtures");

function fixture(name: string): Buffer {
  return readFileSync(path.join(FIXTURES_DIR, name));
}

/**
 * NFR-3.4's per-photo ceiling as this feature reads it, duplicated as a
 * literal for the same reason `create.test.ts` duplicates it: changing the
 * production constant has to be a deliberate change here too.
 */
const MAX_UPLOAD_BYTES = 15 * 1024 * 1024;

// The queue is the one boundary this suite stubs, and for the same reason as
// `create.test.ts`: nothing may actually dequeue here, because a real
// `processPhoto` running against these rows would write renditions underneath
// the delete assertions. Postgres and Garage are the real services.
const { enqueued } = vi.hoisted(() => ({ enqueued: [] as string[] }));

vi.mock("../../../src/lib/jobs/queue", () => ({
  enqueueProcessPhoto: async (photoId: string) => {
    enqueued.push(photoId);
  },
}));

const store = getObjectStore();

async function createUser(
  email: string,
  options: { verified?: boolean } = {},
): Promise<string> {
  const [row] = await db
    .insert(users)
    .values({
      email,
      passwordHash: "not-a-real-hash",
      emailVerifiedAt: options.verified === false ? null : new Date(),
    })
    .returning({ id: users.id });
  return row.id;
}

/** The item's `primary_photo_id`, read straight from the row. */
async function primaryPhotoId(itemId: string): Promise<string | null> {
  const [row] = await db
    .select({ primaryPhotoId: items.primaryPhotoId })
    .from(items)
    .where(eq(items.id, itemId));
  return row.primaryPhotoId;
}

describe("several photographs per piece", () => {
  // Garage's bucket is volume-backed and shared across runs, so every object
  // any test writes is removed by prefix afterwards. A leaked object would
  // also silently weaken the "no stored object" assertions below.
  const userPrefixes: string[] = [];

  async function userWithCleanup(
    email: string,
    options: { verified?: boolean } = {},
  ): Promise<string> {
    const userId = await createUser(email, options);
    userPrefixes.push(`users/${userId}/`);
    return userId;
  }

  /** A verified account holding one piece with one `pending` photograph. */
  async function userWithItem(
    email: string,
  ): Promise<{ userId: string; itemId: string; photoId: string }> {
    const userId = await userWithCleanup(email);
    const created = await createItemFromPhoto({
      userId,
      bytes: fixture("upright.jpg"),
    });
    if (!created.ok) {
      throw new Error(`fixture setup failed: ${created.error}`);
    }
    return { userId, ...created.value };
  }

  beforeEach(async () => {
    await resetTestDb();
    enqueued.length = 0;
  });

  afterEach(async () => {
    for (const prefix of userPrefixes.splice(0)) {
      const keys = await store.list(prefix);
      if (keys.length > 0) {
        await store.delete(keys);
      }
    }
  });

  describe("addPhotoToItem", () => {
    it("adds a second photograph to a piece", async () => {
      const { userId, itemId, photoId } = await userWithItem("add@b.com");

      const result = await addPhotoToItem({
        userId,
        itemId,
        bytes: fixture("photo.png"),
      });

      expect(result.ok).toBe(true);
      const rows = await db.select().from(photos).where(eq(photos.itemId, itemId));
      expect(rows).toHaveLength(2);
      const added = rows.find((row) => row.id !== photoId);
      expect(added?.userId).toBe(userId);
      expect(added?.status).toBe("pending");
      // The second photograph is stored and enqueued exactly like the first.
      expect(await store.exists(photoKey(userId, added!.id, "original"))).toBe(
        true,
      );
      expect(enqueued).toContain(added!.id);
    });

    it("the first photograph stays primary", async () => {
      const { userId, itemId, photoId } = await userWithItem("stays@b.com");

      await addPhotoToItem({ userId, itemId, bytes: fixture("photo.png") });

      expect(await primaryPhotoId(itemId)).toBe(photoId);
    });

    it("reuses the caps and size checks from item creation", async () => {
      const { userId, itemId } = await userWithItem("toobig@b.com");

      const result = await addPhotoToItem({
        userId,
        itemId,
        bytes: Buffer.alloc(MAX_UPLOAD_BYTES + 1),
      });

      expect(result.ok).toBe(false);
      expect(!result.ok && result.error).toBe("too_large");
      // Refused before anything was spent: one photograph, one object.
      expect(await db.select().from(photos)).toHaveLength(1);
      expect(await store.list(`users/${userId}/`)).toHaveLength(1);
    });

    it("refuses an unverified account, like item creation does", async () => {
      // Shares `createItemFromPhoto`'s NFR-7.5 gate rather than re-deriving
      // it: an account whose address was never confirmed must not be able to
      // consume storage through this path either.
      const { userId, itemId } = await userWithItem("verified@b.com");
      await db
        .update(users)
        .set({ emailVerifiedAt: null })
        .where(eq(users.id, userId));

      const result = await addPhotoToItem({
        userId,
        itemId,
        bytes: fixture("photo.png"),
      });

      expect(!result.ok && result.error).toBe("not_verified");
      expect(await db.select().from(photos)).toHaveLength(1);
    });

    /**
     * The reachable half of the plan's "counts every photograph against the
     * storage cap".
     *
     * The cap itself is **not reachable today**: `checkCaps` is parked
     * (HARDENING H1) behind a commented seam in `createItemFromPhoto`, so a
     * test asserting `storage_cap_reached` could not fail for the right
     * reason — it could not reach its own precondition. The precedent is
     * `tests/app/upload-route.test.ts`, which says the same about the two
     * cap codes it cannot provoke.
     *
     * What *is* assertable, and is the whole of what the cap will read: the
     * cap sums `original_bytes + display_bytes + thumb_bytes` over the
     * account's `photos` rows, so every photograph added here must carry its
     * own stored byte count. A second photograph whose `originalBytes` were
     * copied from the first, left at zero, or taken from the upload instead
     * of the stored master would be invisible to the cap or wrong by the
     * master's downscale — and this fails on all three.
     */
    it("records every photograph's stored bytes, which is what the cap sums", async () => {
      const { userId, itemId, photoId } = await userWithItem("caps@b.com");

      const result = await addPhotoToItem({
        userId,
        itemId,
        bytes: fixture("photo.png"),
      });
      expect(result.ok).toBe(true);
      const addedId = result.ok ? result.value.photoId : "";

      const rows = await db.select().from(photos).where(eq(photos.itemId, itemId));
      for (const row of rows) {
        const key = photoKey(userId, row.id, "original");
        const stored = await fetch(await store.signedGetUrl(key, 60));
        expect(row.originalBytes).toBe(
          (await stored.arrayBuffer()).byteLength,
        );
      }
      // And the two really are different objects of different sizes, so the
      // loop above is not comparing one number against itself.
      const [first] = rows.filter((row) => row.id === photoId);
      const [second] = rows.filter((row) => row.id === addedId);
      expect(first.originalBytes).not.toBe(second.originalBytes);
    });

    it("refuses to add to another account's piece", async () => {
      const { itemId } = await userWithItem("owner@b.com");
      const stranger = await userWithCleanup("stranger@b.com");

      const result = await addPhotoToItem({
        userId: stranger,
        itemId,
        bytes: fixture("photo.png"),
      });

      expect(!result.ok && result.error).toBe("item_not_found");
      // Nothing decoded, nothing stored, no row — refused before the spend.
      expect(await db.select().from(photos)).toHaveLength(1);
      expect(await store.list(`users/${stranger}/`)).toEqual([]);
    });

    it("refuses an item id that is not a uuid, rather than raising 22P02", async () => {
      const { userId } = await userWithItem("malformed-add@b.com");

      const result = await addPhotoToItem({
        userId,
        itemId: "not-a-uuid",
        bytes: fixture("photo.png"),
      });

      expect(!result.ok && result.error).toBe("item_not_found");
    });
  });

  describe("setPrimaryPhoto", () => {
    it("promotes another photograph to primary", async () => {
      const { userId, itemId, photoId } = await userWithItem("promote@b.com");
      const added = await addPhotoToItem({
        userId,
        itemId,
        bytes: fixture("photo.png"),
      });
      const secondId = added.ok ? added.value.photoId : "";

      const result = await setPrimaryPhoto({ userId, itemId, photoId: secondId });

      expect(result.ok).toBe(true);
      expect(await primaryPhotoId(itemId)).toBe(secondId);
      expect(secondId).not.toBe(photoId);
    });

    /**
     * The defect the plan's blockquote is about, half one.
     *
     * `update items set primary_photo_id = <another user's photo>` is
     * accepted by the schema — measured against a fresh migrated database —
     * so the only thing that can refuse it is this use case's own `where`.
     */
    it("refuses a photograph belonging to another user", async () => {
      const mine = await userWithItem("mine@b.com");
      const theirs = await userWithItem("theirs@b.com");

      const result = await setPrimaryPhoto({
        userId: mine.userId,
        itemId: mine.itemId,
        photoId: theirs.photoId,
      });

      expect(!result.ok && result.error).toBe("not_found");
      expect(await primaryPhotoId(mine.itemId)).toBe(mine.photoId);
    });

    it("refuses another user's piece, even with that user's own photograph", async () => {
      const mine = await userWithItem("mine2@b.com");
      const theirs = await userWithItem("theirs2@b.com");

      const result = await setPrimaryPhoto({
        userId: mine.userId,
        itemId: theirs.itemId,
        photoId: theirs.photoId,
      });

      expect(!result.ok && result.error).toBe("not_found");
      expect(await primaryPhotoId(theirs.itemId)).toBe(theirs.photoId);
    });

    /** Half two: the owner's own photograph, but of a different piece. */
    it("refuses a photograph of a different piece of your own", async () => {
      const first = await userWithItem("two-pieces@b.com");
      const second = await createItemFromPhoto({
        userId: first.userId,
        bytes: fixture("photo.png"),
      });
      const otherItemId = second.ok ? second.value.itemId : "";
      const otherPhotoId = second.ok ? second.value.photoId : "";

      const result = await setPrimaryPhoto({
        userId: first.userId,
        itemId: first.itemId,
        photoId: otherPhotoId,
      });

      expect(!result.ok && result.error).toBe("not_found");
      expect(await primaryPhotoId(first.itemId)).toBe(first.photoId);
      expect(await primaryPhotoId(otherItemId)).toBe(otherPhotoId);
    });

    it("refuses ids that are not uuids, rather than raising 22P02", async () => {
      const { userId, itemId, photoId } = await userWithItem("malformed@b.com");

      for (const input of [
        { userId, itemId, photoId: "not-a-uuid" },
        { userId, itemId: "not-a-uuid", photoId },
      ]) {
        const result = await setPrimaryPhoto(input);
        expect(!result.ok && result.error).toBe("not_found");
      }
      expect(await primaryPhotoId(itemId)).toBe(photoId);
    });
  });

  describe("deletePhoto", () => {
    it("deletes a non-primary photograph and its objects", async () => {
      const { userId, itemId, photoId } = await userWithItem("delete@b.com");
      const added = await addPhotoToItem({
        userId,
        itemId,
        bytes: fixture("photo.png"),
      });
      const secondId = added.ok ? added.value.photoId : "";
      // The worker's renditions, which exist for a photograph that has been
      // processed and which the delete has to remove as well.
      for (const version of ["display", "thumb"] as const) {
        await store.put(
          photoKey(userId, secondId, version),
          Buffer.from(`${version} bytes`),
          "image/jpeg",
        );
      }

      const result = await deletePhoto({ userId, itemId, photoId: secondId });

      expect(result.ok).toBe(true);
      const rows = await db.select().from(photos).where(eq(photos.itemId, itemId));
      expect(rows.map((row) => row.id)).toEqual([photoId]);
      // Every rendition gone, and the surviving photograph's object untouched.
      expect(await store.list(`users/${userId}/photos/${secondId}/`)).toEqual([]);
      expect(await store.exists(photoKey(userId, photoId, "original"))).toBe(true);
      expect(await primaryPhotoId(itemId)).toBe(photoId);
    });

    it("promotes the next photograph when the primary is deleted", async () => {
      const { userId, itemId, photoId } = await userWithItem("promote-on@b.com");
      const added = await addPhotoToItem({
        userId,
        itemId,
        bytes: fixture("photo.png"),
      });
      const secondId = added.ok ? added.value.photoId : "";

      const result = await deletePhoto({ userId, itemId, photoId });

      expect(result.ok).toBe(true);
      // Not merely non-null: `items.primary_photo_id` is `on delete set
      // null`, so a delete that promoted nothing would leave null here and
      // the wardrobe grid would draw a placeholder for a piece that has a
      // photograph.
      expect(await primaryPhotoId(itemId)).toBe(secondId);
    });

    it("refuses to delete the only photograph", async () => {
      const { userId, itemId, photoId } = await userWithItem("last@b.com");

      const result = await deletePhoto({ userId, itemId, photoId });

      expect(!result.ok && result.error).toBe("last_photo");
      // FR-2.1: the photograph is the piece's only required input, so the row
      // and its object both survive the refusal.
      expect(await db.select().from(photos)).toHaveLength(1);
      expect(await store.exists(photoKey(userId, photoId, "original"))).toBe(true);
    });

    it("refuses a photograph belonging to another user's piece", async () => {
      const mine = await userWithItem("del-mine@b.com");
      const theirs = await userWithItem("del-theirs@b.com");
      // Two photographs on the other account's piece, so that a refusal here
      // cannot be mistaken for the `last_photo` refusal.
      await addPhotoToItem({
        userId: theirs.userId,
        itemId: theirs.itemId,
        bytes: fixture("photo.png"),
      });

      const result = await deletePhoto({
        userId: mine.userId,
        itemId: theirs.itemId,
        photoId: theirs.photoId,
      });

      expect(!result.ok && result.error).toBe("not_found");
      expect(
        await db.select().from(photos).where(eq(photos.itemId, theirs.itemId)),
      ).toHaveLength(2);
      expect(
        await store.exists(photoKey(theirs.userId, theirs.photoId, "original")),
      ).toBe(true);
    });

    it("refuses a photograph of a different piece of your own", async () => {
      const first = await userWithItem("del-two@b.com");
      const second = await createItemFromPhoto({
        userId: first.userId,
        bytes: fixture("photo.png"),
      });
      const otherPhotoId = second.ok ? second.value.photoId : "";
      // A second photograph on the first piece, so the refusal cannot be
      // `last_photo` either.
      await addPhotoToItem({
        userId: first.userId,
        itemId: first.itemId,
        bytes: fixture("photo.webp"),
      });

      const result = await deletePhoto({
        userId: first.userId,
        itemId: first.itemId,
        photoId: otherPhotoId,
      });

      expect(!result.ok && result.error).toBe("not_found");
      expect(
        await store.exists(photoKey(first.userId, otherPhotoId, "original")),
      ).toBe(true);
    });

    it("refuses ids that are not uuids, rather than raising 22P02", async () => {
      const { userId, itemId, photoId } = await userWithItem("del-bad@b.com");

      for (const input of [
        { userId, itemId, photoId: "not-a-uuid" },
        { userId, itemId: "not-a-uuid", photoId },
      ]) {
        const result = await deletePhoto(input);
        expect(!result.ok && result.error).toBe("not_found");
      }
      expect(await db.select().from(photos)).toHaveLength(1);
    });
  });

  describe("listPhotos", () => {
    it("lists a piece's photographs oldest first, flagging the primary", async () => {
      const { userId, itemId, photoId } = await userWithItem("list@b.com");
      const added = await addPhotoToItem({
        userId,
        itemId,
        bytes: fixture("photo.png"),
      });
      const secondId = added.ok ? added.value.photoId : "";
      await db
        .update(photos)
        .set({ status: "ready" })
        .where(and(eq(photos.id, secondId), eq(photos.userId, userId)));

      const result = await listPhotos({ userId, itemId });

      expect(result.ok).toBe(true);
      expect(result.ok && result.value).toEqual([
        { id: photoId, isPrimary: true, status: "pending" },
        { id: secondId, isPrimary: false, status: "ready" },
      ]);
    });

    it("refuses another user's piece", async () => {
      const { itemId } = await userWithItem("list-mine@b.com");
      const stranger = await userWithCleanup("list-stranger@b.com");

      const result = await listPhotos({ userId: stranger, itemId });

      expect(!result.ok && result.error).toBe("item_not_found");
    });

    it("refuses an item id that is not a uuid", async () => {
      const userId = await userWithCleanup("list-bad@b.com");

      const result = await listPhotos({ userId, itemId: "not-a-uuid" });

      expect(!result.ok && result.error).toBe("item_not_found");
    });

    it("reports the primary photograph even after it changes", async () => {
      // Discriminates a hardcoded "the oldest is primary" from reading the
      // column, which is the only thing `PhotoStrip` can trust.
      const { userId, itemId, photoId } = await userWithItem("list-after@b.com");
      const added = await addPhotoToItem({
        userId,
        itemId,
        bytes: fixture("photo.png"),
      });
      const secondId = added.ok ? added.value.photoId : "";
      await setPrimaryPhoto({ userId, itemId, photoId: secondId });

      const result = await listPhotos({ userId, itemId });

      expect(result.ok && result.value).toEqual([
        { id: photoId, isPrimary: false, status: "pending" },
        { id: secondId, isPrimary: true, status: "pending" },
      ]);
    });
  });

  describe("the database's own guard on photos.status", () => {
    it("refuses a status the database does not know", async () => {
      const { userId, photoId } = await userWithItem("status@b.com");

      // Raw SQL on purpose: Drizzle's `text(..., { enum })` is a
      // TypeScript-only narrowing that emits no SQL, so this asserts the
      // *database* rejects it. Task 13 derives "processing" from
      // `status === 'pending'`, so an unknown value reads silently as done.
      await expect(
        db.execute(
          sql`update ${photos} set status = 'banana' where id = ${photoId} and user_id = ${userId}`,
        ),
      ).rejects.toThrow();
      await expect(
        db.execute(
          sql`update ${photos} set status = 'ready' where id = ${photoId} and user_id = ${userId}`,
        ),
      ).resolves.toBeDefined();
    });
  });
});
