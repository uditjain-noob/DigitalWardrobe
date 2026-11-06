import { readFileSync } from "node:fs";
import path from "node:path";

import { eq, sql } from "drizzle-orm";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { db } from "../../../src/db";
import { items, photos, users } from "../../../src/db/schema";
import { createItemFromPhoto } from "../../../src/features/items/create";
import { decodeUpload } from "../../../src/lib/images/decode";
import { getObjectStore, photoKey } from "../../../src/lib/storage";
import { resetTestDb } from "../../helpers/db";

const FIXTURES_DIR = path.join(__dirname, "../../fixtures");

function fixture(name: string): Buffer {
  return readFileSync(path.join(FIXTURES_DIR, name));
}

/**
 * Every message in an error's `cause` chain. Drizzle wraps the driver's
 * error in a `DrizzleQueryError` whose own message is the failed SQL, so the
 * database's actual complaint is one level down.
 */
function causeChain(error: unknown): string {
  const messages: string[] = [];
  let current = error;
  while (current instanceof Error && messages.length < 10) {
    messages.push(current.message);
    current = current.cause;
  }
  return messages.join(" | ");
}

/** Resolves to whatever `promise` rejected with, or fails if it resolved. */
async function rejection(promise: Promise<unknown>): Promise<unknown> {
  const marker = Symbol("resolved");
  const outcome = await promise.then(
    () => marker,
    (error: unknown) => error,
  );
  expect(outcome, "expected the call to reject").not.toBe(marker);
  return outcome;
}

// The queue is the one boundary this suite stubs, and the only one it may:
// `enqueueProcessPhoto` is a Task 11 module, so there is nothing real behind
// it yet. Postgres and Garage are the real services from docker-compose.yml.
const { enqueued, enqueueFailures } = vi.hoisted(() => ({
  enqueued: [] as string[],
  enqueueFailures: { next: null as Error | null },
}));

vi.mock("../../../src/lib/jobs/queue", () => ({
  enqueueProcessPhoto: async (photoId: string) => {
    if (enqueueFailures.next) {
      const error = enqueueFailures.next;
      enqueueFailures.next = null;
      throw error;
    }
    enqueued.push(photoId);
  },
}));

const store = getObjectStore();

// NFR-3.4's cap, as the feature reads it. Duplicated as a literal so that
// changing the production constant has to be a deliberate change here too.
const MAX_UPLOAD_BYTES = 15 * 1024 * 1024;

/** A verified account, which is the only kind that may upload (NFR-7.5). */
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

describe("createItemFromPhoto", () => {
  // Garage's bucket is volume-backed and shared across runs, so every object
  // any test here writes is cleaned up by prefix afterwards — a leaked object
  // would also silently weaken the "no stored object" assertions below.
  const userPrefixes: string[] = [];

  async function userWithCleanup(
    email: string,
    options: { verified?: boolean } = {},
  ): Promise<string> {
    const userId = await createUser(email, options);
    userPrefixes.push(`users/${userId}/`);
    return userId;
  }

  beforeEach(async () => {
    await resetTestDb();
    enqueued.length = 0;
    enqueueFailures.next = null;
  });

  afterEach(async () => {
    for (const prefix of userPrefixes.splice(0)) {
      const keys = await store.list(prefix);
      if (keys.length > 0) {
        await store.delete(keys);
      }
    }
  });

  it("creates an item with a pending photo and enqueues processing", async () => {
    const userId = await userWithCleanup("create@b.com");

    const result = await createItemFromPhoto({
      userId,
      bytes: fixture("upright.jpg"),
    });

    expect(result.ok).toBe(true);
    const [item] = await db.select().from(items);
    const [photo] = await db.select().from(photos);
    expect(result.ok && result.value.itemId).toBe(item.id);
    expect(result.ok && result.value.photoId).toBe(photo.id);
    expect(item.userId).toBe(userId);
    expect(item.name).toBeNull();
    expect(photo.userId).toBe(userId);
    expect(photo.itemId).toBe(item.id);
    expect(photo.status).toBe("pending");
    expect(photo.originalBytes).toBe(fixture("upright.jpg").length);
    expect(photo.displayBytes).toBeNull();
    expect(photo.thumbBytes).toBeNull();
    // `DecodedImage.width/height` are pre-rotation, so they are not the
    // photo's dimensions. Task 11 fills these in from `renderDisplay`'s
    // post-rotation `info`.
    expect(photo.width).toBeNull();
    expect(photo.height).toBeNull();
    expect(enqueued).toEqual([photo.id]);
  });

  it("stores the original in object storage under the user's prefix", async () => {
    const userId = await userWithCleanup("stores@b.com");
    const bytes = fixture("upright.jpg");

    const result = await createItemFromPhoto({ userId, bytes });

    expect(result.ok).toBe(true);
    const photoId = result.ok ? result.value.photoId : "";
    const key = photoKey(userId, photoId, "original");
    expect(await store.list(`users/${userId}/`)).toEqual([key]);

    // The bytes themselves, not just the key: a `put` of the wrong buffer
    // would otherwise pass.
    const response = await fetch(await store.signedGetUrl(key, 60));
    expect(Buffer.from(await response.arrayBuffer())).toEqual(bytes);
    expect(response.headers.get("content-type")).toBe("image/jpeg");
  });

  it("sets the new photo as the item's primary photo", async () => {
    const userId = await userWithCleanup("primary@b.com");

    const result = await createItemFromPhoto({
      userId,
      bytes: fixture("photo.png"),
    });

    expect(result.ok).toBe(true);
    const [item] = await db.select().from(items);
    expect(item.primaryPhotoId).toBe(result.ok && result.value.photoId);
  });

  it("refuses an unverified user", async () => {
    // NFR-7.5: verification gates uploading, so an unverified address cannot
    // consume storage.
    const userId = await userWithCleanup("unverified@b.com", { verified: false });

    const result = await createItemFromPhoto({
      userId,
      bytes: fixture("upright.jpg"),
    });

    expect(result.ok).toBe(false);
    expect(!result.ok && result.error).toBe("not_verified");
    expect(await db.select().from(items)).toHaveLength(0);
    expect(await db.select().from(photos)).toHaveLength(0);
    expect(await store.list(`users/${userId}/`)).toHaveLength(0);
  });

  it("refuses an unknown user the same way as an unverified one", async () => {
    // A user id that does not exist and one that is not verified take the
    // same code path and give the same answer, so a caller cannot use this
    // to learn whether an account exists.
    const result = await createItemFromPhoto({
      userId: "00000000-0000-0000-0000-000000000000",
      bytes: fixture("upright.jpg"),
    });

    expect(result.ok).toBe(false);
    expect(!result.ok && result.error).toBe("not_verified");
  });

  it("refuses a file over 15MB", async () => {
    // NFR-3.4. Asserted as a boundary pair, because the interesting mistakes
    // are an off-by-one and a cap in decimal megabytes: exactly 15 MiB must
    // get past the size gate (and then fail for what it actually is), and
    // one byte more must not.
    const userId = await userWithCleanup("toolarge@b.com");

    const atCap = await createItemFromPhoto({
      userId,
      bytes: Buffer.alloc(MAX_UPLOAD_BYTES),
    });
    expect(!atCap.ok && atCap.error).toBe("unsupported_format");

    const overCap = await createItemFromPhoto({
      userId,
      bytes: Buffer.alloc(MAX_UPLOAD_BYTES + 1),
    });
    expect(overCap.ok).toBe(false);
    expect(!overCap.ok && overCap.error).toBe("too_large");

    expect(await db.select().from(items)).toHaveLength(0);
    expect(await store.list(`users/${userId}/`)).toHaveLength(0);
  });

  it("leaves no item, no photo row, and no stored object when decoding fails", async () => {
    // Review Focus 2 — NFR-5.2.
    const userId = await userWithCleanup("baddecode@b.com");

    const result = await createItemFromPhoto({
      userId,
      bytes: fixture("not-an-image.pdf"),
    });

    expect(result.ok).toBe(false);
    expect(!result.ok && result.error).toBe("unsupported_format");
    expect(await db.select().from(items)).toHaveLength(0);
    expect(await db.select().from(photos)).toHaveLength(0);
    expect(await store.list(`users/${userId}/`)).toHaveLength(0);
    expect(enqueued).toHaveLength(0);
  });

  it("leaves no item or photo row when the object store put throws", async () => {
    const userId = await userWithCleanup("putfails@b.com");

    // Garage is real and will happily accept any well-formed put, so there
    // is no way to provoke a storage failure from the outside. This stubs
    // the S3 client's transport for exactly one call — the same technique,
    // and the same justification, as the partial-failure case in
    // `tests/lib/storage/s3.test.ts`. The object store boundary itself is
    // not mocked.
    const client = (store as unknown as { client: { send: unknown } }).client;
    const sendSpy = vi
      .spyOn(client as { send: (...args: unknown[]) => unknown }, "send")
      .mockRejectedValueOnce(new Error("storage is down"));

    await expect(
      createItemFromPhoto({ userId, bytes: fixture("upright.jpg") }),
    ).rejects.toThrow(/storage is down/);

    sendSpy.mockRestore();

    expect(await db.select().from(items)).toHaveLength(0);
    expect(await db.select().from(photos)).toHaveLength(0);
    expect(await store.list(`users/${userId}/`)).toHaveLength(0);
    expect(enqueued).toHaveLength(0);
  });

  it("deletes the stored original when the row insert fails", async () => {
    // NFR-5.2's other half, and the only case that actually exercises the
    // compensating delete: the `put` has already succeeded, so a failure
    // here would leave an object in the bucket that no row references —
    // invisible, unreachable, and counted against the user's storage cap
    // from Task 13 forever.
    //
    // The failure is a real one from real Postgres: a `BEFORE INSERT`
    // trigger that raises. Stubbing `db` would have been the alternative,
    // and this project does not mock the database.
    const userId = await userWithCleanup("insertfails@b.com");

    await db.execute(sql`
      create or replace function wardrobe_test_fail_insert() returns trigger as $$
      begin raise exception 'insert refused by test trigger'; end
      $$ language plpgsql
    `);
    await db.execute(
      sql`create trigger wardrobe_test_fail_items before insert on items for each row execute function wardrobe_test_fail_insert()`,
    );

    try {
      const error = await rejection(
        createItemFromPhoto({ userId, bytes: fixture("upright.jpg") }),
      );
      // The original cause survives: the compensating delete must not
      // replace a diagnosable error with one from the cleanup path.
      expect(causeChain(error)).toMatch(/insert refused by test trigger/);
    } finally {
      await db.execute(sql`drop trigger wardrobe_test_fail_items on items`);
      await db.execute(sql`drop function wardrobe_test_fail_insert()`);
    }

    expect(await db.select().from(items)).toHaveLength(0);
    expect(await db.select().from(photos)).toHaveLength(0);
    expect(await store.list(`users/${userId}/`)).toHaveLength(0);
    expect(enqueued).toHaveLength(0);
  });

  it("surfaces the insert failure even if the compensating delete also fails", async () => {
    // The cleanup must never become the story. If the delete throws too, the
    // caller still has to see what actually went wrong — one orphaned object
    // is a cost worth paying for a diagnosable error, and the reverse trade
    // (a storage error from the cleanup path replacing the real cause) is how
    // an afternoon gets lost.
    const userId = await userWithCleanup("deletefails@b.com");
    const deleteSpy = vi
      .spyOn(store, "delete")
      .mockRejectedValueOnce(new Error("delete is down"));

    await db.execute(sql`
      create or replace function wardrobe_test_fail_insert() returns trigger as $$
      begin raise exception 'insert refused by test trigger'; end
      $$ language plpgsql
    `);
    await db.execute(
      sql`create trigger wardrobe_test_fail_items before insert on items for each row execute function wardrobe_test_fail_insert()`,
    );

    try {
      const error = await rejection(
        createItemFromPhoto({ userId, bytes: fixture("upright.jpg") }),
      );
      const chain = causeChain(error);
      expect(chain).toMatch(/insert refused by test trigger/);
      expect(chain).not.toMatch(/delete is down/);
    } finally {
      await db.execute(sql`drop trigger wardrobe_test_fail_items on items`);
      await db.execute(sql`drop function wardrobe_test_fail_insert()`);
      deleteSpy.mockRestore();
    }

    expect(await db.select().from(items)).toHaveLength(0);
    expect(await db.select().from(photos)).toHaveLength(0);
  });

  it("stores the converted bytes for a heic upload, not the uploaded bytes", async () => {
    // `decodeUpload` returns the JPEG `heic-convert` produced, which is
    // ~2.9x the size of the HEIC that was uploaded. Two things depend on
    // storing *that* buffer: Task 11's worker renders from the stored
    // original with sharp, which cannot read HEIC on every platform (the
    // reason heic-convert exists here at all); and `originalBytes` feeds
    // Task 13's storage cap, which would under-count every HEIC upload
    // threefold if it came from the upload's own length.
    const userId = await userWithCleanup("heic@b.com");
    const uploaded = fixture("iphone.heic");

    const result = await createItemFromPhoto({ userId, bytes: uploaded });

    expect(result.ok).toBe(true);
    const photoId = result.ok ? result.value.photoId : "";
    const [photo] = await db.select().from(photos);

    const response = await fetch(
      await store.signedGetUrl(photoKey(userId, photoId, "original"), 60),
    );
    const stored = Buffer.from(await response.arrayBuffer());

    // What was actually stored is the converted JPEG: the stored object
    // starts with a JPEG SOI marker, not an ISOBMFF `ftyp` box.
    expect(stored.subarray(0, 2)).toEqual(Buffer.from([0xff, 0xd8]));
    expect(uploaded.toString("ascii", 4, 8)).toBe("ftyp");
    expect(response.headers.get("content-type")).toBe("image/jpeg");

    // And `originalBytes` is the stored object's length, not the upload's.
    expect(photo.originalBytes).toBe(stored.length);
    expect(photo.originalBytes).not.toBe(uploaded.length);

    // Pinned against the decoder itself rather than against a hardcoded
    // 588,338, so this keeps its meaning if `heic-convert` ever changes its
    // encoder settings.
    const decoded = await decodeUpload(uploaded);
    expect(decoded.ok && decoded.value.buffer.length).toBe(photo.originalBytes);
    expect(photo.originalBytes).toBeGreaterThan(uploaded.length * 2);
  }, 60_000);

  it("two concurrent creates for one user both succeed and produce two items", async () => {
    const userId = await userWithCleanup("concurrent@b.com");

    const [first, second] = await Promise.all([
      createItemFromPhoto({ userId, bytes: fixture("upright.jpg") }),
      createItemFromPhoto({ userId, bytes: fixture("photo.png") }),
    ]);

    expect(first.ok).toBe(true);
    expect(second.ok).toBe(true);
    const rows = await db.select().from(items).where(eq(items.userId, userId));
    expect(rows).toHaveLength(2);
    expect(new Set(rows.map((row) => row.primaryPhotoId)).size).toBe(2);
    expect(await store.list(`users/${userId}/`)).toHaveLength(2);
    expect(enqueued).toHaveLength(2);
  });

  it("keeps the item when enqueueing the processing job fails", async () => {
    // The item, the photo row and the stored original are all consistent by
    // the time the job is enqueued, so a queue outage must not fail the
    // upload: returning an error for an item that exists would make the user
    // retry and create a duplicate — the NFR-5.2 harm, in reverse. The photo
    // stays `pending`, which is a state the app already renders (FR-4.8).
    const userId = await userWithCleanup("noqueue@b.com");
    enqueueFailures.next = new Error("queue is down");

    const result = await createItemFromPhoto({
      userId,
      bytes: fixture("upright.jpg"),
    });

    expect(result.ok).toBe(true);
    const [photo] = await db.select().from(photos);
    expect(photo.status).toBe("pending");
    expect(await store.list(`users/${userId}/`)).toHaveLength(1);
  });
});
