import { readFileSync } from "node:fs";
import path from "node:path";

import { and, eq } from "drizzle-orm";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { db } from "../../../src/db";
import {
  itemTags,
  items,
  photos,
  tagTypes,
  tags,
  users,
} from "../../../src/db/schema";
import { createItemFromPhoto } from "../../../src/features/items/create";
import {
  archiveItem,
  deleteItem,
  listArchived,
  previewDeleteItem,
  restoreItem,
} from "../../../src/features/items/lifecycle";
import { queryItems } from "../../../src/features/query/sql";
import { addPhotoToItem } from "../../../src/features/items/photos";
import { getObjectStore, photoKey } from "../../../src/lib/storage";
import { resetTestDb } from "../../helpers/db";

const FIXTURES_DIR = path.join(__dirname, "../../fixtures");

function fixture(name: string): Buffer {
  return readFileSync(path.join(FIXTURES_DIR, name));
}

// The queue is the one boundary this suite stubs, for the same reason as
// `photos.test.ts`: a real `processPhoto` running against these rows would
// write renditions underneath the delete assertions.
vi.mock("../../../src/lib/jobs/queue", () => ({
  enqueueProcessPhoto: async () => {},
}));

const store = getObjectStore();

describe("archive, restore and delete", () => {
  // Garage's bucket is volume-backed and shared across runs, so every object
  // any test writes is removed by prefix afterwards — a leaked object would
  // also silently weaken the "no stored object" assertions below.
  const userPrefixes: string[] = [];

  async function userWithCleanup(email: string): Promise<string> {
    const [row] = await db
      .insert(users)
      .values({
        email,
        passwordHash: "not-a-real-hash",
        emailVerifiedAt: new Date(),
      })
      .returning({ id: users.id });
    userPrefixes.push(`users/${row.id}/`);
    return row.id;
  }

  /** One piece with one `pending` photograph, for `userId`. */
  async function addItem(
    userId: string,
    name = "upright.jpg",
  ): Promise<{ itemId: string; photoId: string }> {
    const created = await createItemFromPhoto({
      userId,
      bytes: fixture(name),
    });
    if (!created.ok) {
      throw new Error(`fixture setup failed: ${created.error}`);
    }
    return created.value;
  }

  async function userWithItem(
    email: string,
  ): Promise<{ userId: string; itemId: string; photoId: string }> {
    const userId = await userWithCleanup(email);
    return { userId, ...(await addItem(userId)) };
  }

  /** The whole wardrobe as the grid sees it, plus its count. */
  async function wardrobe(
    userId: string,
  ): Promise<{ ids: string[]; total: number }> {
    const page = await queryItems({
      userId,
      filters: [],
      sort: "newest",
      limit: 100,
    });
    return { ids: page.items.map((item) => item.id), total: page.total };
  }

  async function archivedAtOf(itemId: string): Promise<Date | null> {
    const [row] = await db
      .select({ archivedAt: items.archivedAt })
      .from(items)
      .where(eq(items.id, itemId));
    return row.archivedAt;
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

  describe("archiveItem", () => {
    /**
     * FR-8.2, and the assertion this whole task turns on: an archived piece
     * leaves *the wardrobe*, which means it leaves both the page and the
     * count beside it. A `total` that still counts archived pieces is how
     * archiving reads as a bug — the grid shows 11 tiles under the word 12.
     */
    it("archives a piece out of the wardrobe, count included", async () => {
      const { userId, itemId } = await userWithItem("archive@b.com");
      const other = await addItem(userId, "photo.png");
      expect(await wardrobe(userId)).toEqual({
        ids: [other.itemId, itemId],
        total: 2,
      });

      const result = await archiveItem({ userId, itemId });

      expect(result.ok).toBe(true);
      const after = await wardrobe(userId);
      expect(after.ids).not.toContain(itemId);
      expect(after.ids).toEqual([other.itemId]);
      expect(after.total).toBe(1);
    });

    /**
     * The reachable half of the plan's "an archived piece stops counting
     * against the item cap" (`expect(r.ok).toBe(true)`).
     *
     * The cap itself is **not reachable today**: `checkCaps` does not exist
     * (HARDENING H1), so no call can be refused for `item_cap_reached` and a
     * test asserting that it then succeeds cannot fail for the right reason.
     * The precedent is plan 2 Task 8, which said the same about
     * `storage_cap_reached`.
     *
     * What *is* assertable is the two halves the cap will rest on: the row
     * survives archiving intact (NFR-7.3 — "existing content is never
     * deleted or degraded"), and the count the cap will read is `queryItems`'
     * `total`, which excludes it. Both are asserted here; the seam in
     * `restoreItem` is where the number itself goes.
     */
    it("keeps the piece and its photograph, outside the count the cap reads", async () => {
      const { userId, itemId, photoId } = await userWithItem("caps@b.com");

      await archiveItem({ userId, itemId });

      expect((await wardrobe(userId)).total).toBe(0);
      expect(await db.select().from(items).where(eq(items.id, itemId))).toHaveLength(1);
      expect(await db.select().from(photos).where(eq(photos.id, photoId))).toHaveLength(1);
      expect(await store.exists(photoKey(userId, photoId, "original"))).toBe(true);
    });

    /**
     * Idempotent, and specifically idempotent about *when*: the archive
     * screen shows the date, so a second archive must not re-stamp it. The
     * timestamp is forced to a known value first rather than compared
     * against a second `now()` — two statements microseconds apart is a
     * difference a test should not have to depend on.
     */
    it("archiving is idempotent and does not re-stamp the date", async () => {
      const { userId, itemId } = await userWithItem("idempotent@b.com");
      await archiveItem({ userId, itemId });
      const stamped = new Date("2026-01-02T03:04:05.000Z");
      await db
        .update(items)
        .set({ archivedAt: stamped })
        .where(eq(items.id, itemId));

      const result = await archiveItem({ userId, itemId });

      expect(result.ok).toBe(true);
      expect(await archivedAtOf(itemId)).toEqual(stamped);
      expect((await wardrobe(userId)).total).toBe(0);
    });

    it("refuses another user's piece, and leaves it in their wardrobe", async () => {
      const mine = await userWithItem("arch-mine@b.com");
      const stranger = await userWithCleanup("arch-stranger@b.com");

      const result = await archiveItem({
        userId: stranger,
        itemId: mine.itemId,
      });

      expect(!result.ok && result.error).toBe("not_found");
      expect(await archivedAtOf(mine.itemId)).toBeNull();
      expect((await wardrobe(mine.userId)).total).toBe(1);
    });
  });

  describe("listArchived", () => {
    it("lists archived pieces with when they were archived", async () => {
      const { userId, itemId, photoId } = await userWithItem("list@b.com");
      const active = await addItem(userId, "photo.png");

      await archiveItem({ userId, itemId });
      const archived = await listArchived({ userId });

      expect(archived).toHaveLength(1);
      expect(archived[0].archivedAt).toBeTruthy();
      expect(Number.isNaN(Date.parse(archived[0].archivedAt))).toBe(false);
      // The same summary the grid draws, so one screen cannot show a piece
      // the other cannot: a name, a thumbnail URL that is the stable app
      // route (NFR-3.6), and the processing flag.
      expect(archived[0]).toMatchObject({
        id: itemId,
        thumbnailUrl: `/api/photos/${photoId}/thumb`,
        processing: true,
        // Plan 4's number. The shape is here so its screen reads the field
        // either way.
        outfitCount: 0,
      });
      expect(archived[0].displayName).toMatch(/^Piece added /);
      // And an active piece is not in it — the list is the complement of the
      // wardrobe, not everything.
      expect(archived.map((item) => item.id)).not.toContain(active.itemId);
    });

    /**
     * Most recently archived first. The timestamps are stamped explicitly
     * rather than taken from two consecutive `archiveItem` calls: those are
     * microseconds apart, and a test that ties them decides the order by the
     * uuid tiebreak — which passes about half the time.
     */
    it("lists the most recently archived first", async () => {
      const userId = await userWithCleanup("order@b.com");
      const first = await addItem(userId, "upright.jpg");
      const second = await addItem(userId, "photo.png");
      const third = await addItem(userId, "photo.webp");
      for (const [item, at] of [
        [first, "2026-02-01T00:00:00.000Z"],
        [second, "2026-03-01T00:00:00.000Z"],
        [third, "2026-01-01T00:00:00.000Z"],
      ] as const) {
        await archiveItem({ userId, itemId: item.itemId });
        await db
          .update(items)
          .set({ archivedAt: new Date(at) })
          .where(eq(items.id, item.itemId));
      }

      const archived = await listArchived({ userId });

      expect(archived.map((item) => item.id)).toEqual([
        second.itemId,
        first.itemId,
        third.itemId,
      ]);
    });

    it("never lists another account's archived pieces", async () => {
      const mine = await userWithItem("arch-list-mine@b.com");
      const theirs = await userWithItem("arch-list-theirs@b.com");
      await archiveItem({ userId: theirs.userId, itemId: theirs.itemId });

      expect(await listArchived({ userId: mine.userId })).toEqual([]);
      expect(
        (await listArchived({ userId: theirs.userId })).map((i) => i.id),
      ).toEqual([theirs.itemId]);
    });
  });

  describe("restoreItem", () => {
    /**
     * FR-8.3 — and the reachable half of the plan's "refuses a restore that
     * would exceed the item cap", which has no reachable precondition while
     * `checkCaps` does not exist (HARDENING H1, and see the archive test
     * above). Restoring is the only path that puts a piece back into the
     * count the cap reads, so what is assertable is that the count takes it
     * back.
     */
    it("restores a piece to the wardrobe, count included", async () => {
      const { userId, itemId } = await userWithItem("restore@b.com");
      await archiveItem({ userId, itemId });
      expect((await wardrobe(userId)).total).toBe(0);

      const result = await restoreItem({ userId, itemId });

      expect(result.ok).toBe(true);
      const after = await wardrobe(userId);
      expect(after.ids).toContain(itemId);
      expect(after.total).toBe(1);
      expect(await archivedAtOf(itemId)).toBeNull();
      expect(await listArchived({ userId })).toEqual([]);
    });

    it("restoring a piece that is already in the wardrobe changes nothing", async () => {
      const { userId, itemId } = await userWithItem("restore-twice@b.com");

      const result = await restoreItem({ userId, itemId });

      expect(result.ok).toBe(true);
      expect(await archivedAtOf(itemId)).toBeNull();
      expect((await wardrobe(userId)).total).toBe(1);
    });

    it("refuses another user's piece, and leaves it archived", async () => {
      const mine = await userWithItem("res-mine@b.com");
      const theirs = await userWithItem("res-theirs@b.com");
      await archiveItem({ userId: theirs.userId, itemId: theirs.itemId });

      const result = await restoreItem({
        userId: mine.userId,
        itemId: theirs.itemId,
      });

      expect(!result.ok && result.error).toBe("not_found");
      expect(await archivedAtOf(theirs.itemId)).not.toBeNull();
    });
  });

  describe("previewDeleteItem", () => {
    it("reports photograph count and affected outfits before deleting", async () => {
      const { userId, itemId } = await userWithItem("preview@b.com");
      await addPhotoToItem({ userId, itemId, bytes: fixture("photo.png") });
      await addPhotoToItem({ userId, itemId, bytes: fixture("photo.webp") });

      const preview = await previewDeleteItem({ userId, itemId });

      expect(preview.ok).toBe(true);
      expect(preview.ok && preview.value.photoCount).toBe(3);
      // Plan 4 fills this; the shape is what FR-8.4's confirmation reads.
      expect(preview.ok && preview.value.affectedOutfits).toEqual([]);
    });

    /**
     * The preview must count exactly what the delete removes. Both read the
     * same scoped expression, and this is the assertion that keeps them
     * honest: a second piece of the same account, with photographs of its
     * own, must not be counted here (nor deleted below).
     */
    it("counts only this piece's photographs", async () => {
      const { userId, itemId } = await userWithItem("preview-scope@b.com");
      const other = await addItem(userId, "photo.png");
      await addPhotoToItem({
        userId,
        itemId: other.itemId,
        bytes: fixture("photo.webp"),
      });

      const preview = await previewDeleteItem({ userId, itemId });

      expect(preview.ok && preview.value.photoCount).toBe(1);
      const otherPreview = await previewDeleteItem({
        userId,
        itemId: other.itemId,
      });
      expect(otherPreview.ok && otherPreview.value.photoCount).toBe(2);
    });

    it("refuses another user's piece", async () => {
      const { itemId } = await userWithItem("prev-mine@b.com");
      const stranger = await userWithCleanup("prev-stranger@b.com");

      const result = await previewDeleteItem({ userId: stranger, itemId });

      expect(!result.ok && result.error).toBe("not_found");
    });
  });

  describe("deleteItem", () => {
    it("deletes the piece, its photo rows, and its stored objects", async () => {
      const { userId, itemId, photoId } = await userWithItem("delete@b.com");
      const second = await addPhotoToItem({
        userId,
        itemId,
        bytes: fixture("photo.png"),
      });
      const secondId = second.ok ? second.value.photoId : "";
      // The worker's renditions, which exist for a processed photograph and
      // which the delete has to remove as well.
      for (const version of ["display", "thumb"] as const) {
        await store.put(
          photoKey(userId, photoId, version),
          Buffer.from(`${version} bytes`),
          "image/jpeg",
        );
      }
      // A second piece, whose rows and objects must survive.
      const other = await addItem(userId, "photo.webp");

      const result = await deleteItem({ userId, itemId });

      expect(result.ok).toBe(true);
      expect(await db.select().from(items).where(eq(items.id, itemId))).toEqual([]);
      expect(await db.select().from(photos).where(eq(photos.itemId, itemId))).toEqual([]);
      for (const gone of [photoId, secondId]) {
        expect(await store.list(`users/${userId}/photos/${gone}/`)).toHaveLength(0);
      }
      // Untouched: the other piece, its row and its object.
      expect(
        await db.select().from(items).where(eq(items.id, other.itemId)),
      ).toHaveLength(1);
      expect(
        await store.exists(photoKey(userId, other.photoId, "original")),
      ).toBe(true);
      expect((await wardrobe(userId)).total).toBe(1);
    });

    it("deletes its tag links but not the tags", async () => {
      const { userId, itemId } = await userWithItem("tags@b.com");
      const other = await addItem(userId, "photo.png");
      const [type] = await db
        .insert(tagTypes)
        .values({ userId, name: "Fabric" })
        .returning({ id: tagTypes.id });
      const inserted = await db
        .insert(tags)
        .values([
          { userId, tagTypeId: type.id, name: "linen" },
          { userId, tagTypeId: type.id, name: "silk" },
        ])
        .returning({ id: tags.id });
      await db.insert(itemTags).values([
        { itemId, tagId: inserted[0].id },
        { itemId, tagId: inserted[1].id },
        { itemId: other.itemId, tagId: inserted[0].id },
      ]);

      const result = await deleteItem({ userId, itemId });

      expect(result.ok).toBe(true);
      // FR-5.12's vocabulary is not the piece's to take with it: both tags
      // survive, and so does the other piece's link to one of them.
      expect(await db.select().from(tags)).toHaveLength(2);
      expect(await db.select().from(tagTypes)).toHaveLength(1);
      const links = await db.select().from(itemTags);
      expect(links.map((link) => link.itemId)).toEqual([other.itemId]);
    });

    it("deletes an archived piece", async () => {
      const { userId, itemId, photoId } = await userWithItem("del-arch@b.com");
      await archiveItem({ userId, itemId });

      const result = await deleteItem({ userId, itemId });

      expect(result.ok).toBe(true);
      expect(await db.select().from(items)).toEqual([]);
      expect(await listArchived({ userId })).toEqual([]);
      expect(await store.list(`users/${userId}/photos/${photoId}/`)).toEqual([]);
    });

    it("leaves another user's pieces untouched", async () => {
      const mine = await userWithItem("del-mine@b.com");
      const theirs = await userWithItem("del-theirs@b.com");

      const result = await deleteItem({
        userId: mine.userId,
        itemId: theirs.itemId,
      });

      expect(!result.ok && result.error).toBe("not_found");
      expect(
        await db.select().from(items).where(eq(items.id, theirs.itemId)),
      ).toHaveLength(1);
      expect(
        await db.select().from(photos).where(eq(photos.id, theirs.photoId)),
      ).toHaveLength(1);
      expect(
        await store.exists(photoKey(theirs.userId, theirs.photoId, "original")),
      ).toBe(true);
    });

    it("answers not_found for a piece that was already deleted", async () => {
      const { userId, itemId } = await userWithItem("del-twice@b.com");

      expect((await deleteItem({ userId, itemId })).ok).toBe(true);
      const again = await deleteItem({ userId, itemId });

      expect(!again.ok && again.error).toBe("not_found");
    });
  });

  describe("ids that are not uuids", () => {
    /**
     * Every id here arrives from a URL, and `items.id` is a Postgres `uuid`,
     * so a malformed one raises SQLSTATE 22P02 out of the use case and a 500
     * out of the route. Each of the five takes the same `not_found` path as
     * everything else (`isUuid`, plan 2 Task 8).
     */
    it("are refused rather than raising 22P02", async () => {
      const userId = await userWithCleanup("malformed@b.com");

      const input = { userId, itemId: "not-a-uuid" };
      const results = [
        await archiveItem(input),
        await restoreItem(input),
        await previewDeleteItem(input),
        await deleteItem(input),
      ];

      for (const result of results) {
        expect(!result.ok && result.error).toBe("not_found");
      }
    });
  });

  describe("the wardrobe's own definition of archived", () => {
    /**
     * `queryItems` excludes archived pieces because of its own query, not
     * because `archiveItem` did something else to the row. Stamping
     * `archived_at` directly is what tells those two apart.
     */
    it("excludes a piece whose archived_at is set directly", async () => {
      const { userId, itemId } = await userWithItem("direct@b.com");
      const other = await addItem(userId, "photo.png");

      await db
        .update(items)
        .set({ archivedAt: new Date() })
        .where(and(eq(items.id, itemId), eq(items.userId, userId)));

      const after = await wardrobe(userId);
      expect(after.ids).toEqual([other.itemId]);
      expect(after.total).toBe(1);
    });
  });
});
