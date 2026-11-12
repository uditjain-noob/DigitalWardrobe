import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import path from "node:path";

import { eq, sql } from "drizzle-orm";
import type { Pool } from "pg";
import { afterAll, afterEach, beforeEach, describe, expect, it } from "vitest";

import { db } from "../../../src/db";
import { items, photos, users } from "../../../src/db/schema";
import { renderMaster } from "../../../src/lib/images/render";
import {
  PROCESS_PHOTO_QUEUE,
  getJobQueue,
  stopJobQueue,
} from "../../../src/lib/jobs/queue";
import {
  reclaimOrphanedPhotoObjects,
  requeueStrandedPhotos,
} from "../../../src/lib/jobs/sweep";
import { getObjectStore, photoKey } from "../../../src/lib/storage";
import { resetTestDb } from "../../helpers/db";
import { startWorker } from "../../../worker/index";

const FIXTURES_DIR = path.join(__dirname, "../../fixtures");

function fixture(name: string): Buffer {
  return readFileSync(path.join(FIXTURES_DIR, name));
}

const store = getObjectStore();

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
 * An item plus a photo row in `status`, with its master in object storage —
 * the state `createItemFromPhoto` leaves behind. `createdAt` is settable
 * because that is the only thing the stranded sweep's threshold reads, and a
 * row cannot be backdated any other way.
 */
async function seedPhoto(options: {
  userId: string;
  status?: "pending" | "ready" | "failed";
  createdAt?: Date;
  storeOriginal?: boolean;
}): Promise<string> {
  const photoId = randomUUID();
  const master = (await renderMaster(fixture("upright.jpg"))).buffer;
  if (options.storeOriginal !== false) {
    await store.put(
      photoKey(options.userId, photoId, "original"),
      master,
      "image/jpeg",
    );
  }
  await db.transaction(async (tx) => {
    const [item] = await tx
      .insert(items)
      .values({ userId: options.userId })
      .returning({ id: items.id });
    await tx.insert(photos).values({
      id: photoId,
      userId: options.userId,
      itemId: item.id,
      originalBytes: master.length,
      status: options.status ?? "pending",
      ...(options.createdAt ? { createdAt: options.createdAt } : {}),
    });
    await tx
      .update(items)
      .set({ primaryPhotoId: photoId })
      .where(eq(items.id, item.id));
  });
  return photoId;
}

/** Waits for `check` to hold, polling, so a worker's own latency is tolerated. */
async function eventually<T>(
  check: () => Promise<T | null>,
  timeoutMs = 20_000,
): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  let last: T | null = null;
  while (Date.now() < deadline) {
    last = await check();
    if (last !== null) {
      return last;
    }
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  throw new Error(`condition never held within ${timeoutMs}ms (last: ${last})`);
}

async function photoStatus(photoId: string): Promise<string> {
  const [row] = await db
    .select({ status: photos.status })
    .from(photos)
    .where(eq(photos.id, photoId));
  return row?.status ?? "absent";
}

describe("requeueStrandedPhotos", () => {
  const userPrefixes: string[] = [];

  async function userWithCleanup(email: string): Promise<string> {
    const userId = await createUser(email);
    userPrefixes.push(`users/${userId}/`);
    return userId;
  }

  beforeEach(async () => {
    await resetTestDb();
    // Jobs outlive the app tables, which `resetTestDb` truncates: a job left
    // by an earlier run would be dequeued here and resolve against a photo id
    // that no longer exists.
    const boss = await getJobQueue();
    await boss.deleteAllJobs(PROCESS_PHOTO_QUEUE);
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

  // The obligation this task inherited: a photo must not be able to stay
  // `pending` forever. Asserted end to end through the real worker — the
  // sweep re-enqueues, pg-boss delivers, `processPhoto` renders — because a
  // test that only checked "the sweep function ran" would pass with a sweep
  // that enqueued onto a queue nothing is working.
  //
  // The second photo is the control, and it is what makes this discriminate:
  // it is `pending` too and seeded in the same run against the same worker,
  // and the only difference is its age. A sweep that ignored the threshold and
  // re-enqueued everything would turn it `ready` as well.
  it("recovers a photo stranded pending, and leaves a fresh one alone", async () => {
    const userId = await userWithCleanup("stranded@b.com");
    const stranded = await seedPhoto({
      userId,
      createdAt: new Date(Date.now() - 30 * 60_000),
    });
    const fresh = await seedPhoto({ userId });

    await startWorker();
    const requeued = await requeueStrandedPhotos();
    expect(requeued).toEqual([stranded]);

    await eventually(async () =>
      (await photoStatus(stranded)) === "ready" ? true : null,
    );
    expect(await store.exists(photoKey(userId, stranded, "thumb"))).toBe(true);
    expect(await store.exists(photoKey(userId, stranded, "display"))).toBe(
      true,
    );

    // The control stayed untouched: still `pending`, still one object.
    expect(await photoStatus(fresh)).toBe("pending");
    expect(await store.list(`users/${userId}/photos/${fresh}/`)).toEqual([
      photoKey(userId, fresh, "original"),
    ]);
  }, 60_000);

  it("ignores photos that are already ready or failed", async () => {
    const userId = await userWithCleanup("notpending@b.com");
    const old = new Date(Date.now() - 30 * 60_000);
    await seedPhoto({ userId, status: "ready", createdAt: old });
    await seedPhoto({ userId, status: "failed", createdAt: old });
    const pending = await seedPhoto({ userId, createdAt: old });

    // Only the `pending` one, so the sweep is not simply re-enqueueing every
    // old photo — a `failed` photo re-rendered on a timer would flap, and a
    // `ready` one would burn the render for nothing.
    expect(await requeueStrandedPhotos()).toEqual([pending]);
  });

  it("re-enqueues the same photo on a later pass, because processing is idempotent", async () => {
    // Why this is the right behaviour rather than a bug: the sweep cannot
    // tell "the job is still queued" from "the job was lost", so it must be
    // safe to enqueue again. `processPhoto`'s idempotency is what pays for
    // that, and this pins that the sweep does not instead mark the row to
    // avoid a second pass — which would make a genuinely lost job
    // unrecoverable.
    const userId = await userWithCleanup("twice@b.com");
    const stranded = await seedPhoto({
      userId,
      createdAt: new Date(Date.now() - 30 * 60_000),
    });

    expect(await requeueStrandedPhotos()).toEqual([stranded]);
    expect(await requeueStrandedPhotos()).toEqual([stranded]);
  });
});

describe("reclaimOrphanedPhotoObjects", () => {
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

  /**
   * An object with no row at all — the state an upload interrupted between
   * the `put` and the commit leaves behind (measured in Task 10:
   * `objects: 1, items: 0, photos: 0`). Nothing in `photos` can find it; only
   * a prefix listing diffed against the table can.
   */
  async function putOrphan(userId: string): Promise<string> {
    const photoId = randomUUID();
    const key = photoKey(userId, photoId, "original");
    await store.put(key, Buffer.from("orphaned bytes"), "image/jpeg");
    return key;
  }

  // Both thresholds are passed explicitly here because the production
  // defaults are a 24-hour object age and a 60-second put-to-begin margin,
  // and an object's `LastModified` is the storage server's to set — a test
  // cannot write a day-old object. The defaults' own behaviour is asserted by
  // the "keeps a freshly written object" test below, which is the direction
  // that matters: a too-small threshold deletes photographs.
  //
  // `minAgeMs` is *negative*, which looks odd and is load-bearing: an
  // object's age is measured against the storage server's own clock, and
  // measured here Garage's clock runs ~78 ms ahead of this host's, so a
  // just-written object has a slightly negative age and a `minAgeMs: 0` pass
  // skips it entirely (this is how these tests first failed). Ten seconds of
  // slack makes the threshold irrelevant to these cases, which is the point —
  // each one is about the *other* conditions. In production the same skew is
  // absorbed by a 24-hour threshold without noticing.
  const IMMEDIATE = { minAgeMs: -10_000, putToBeginMarginMs: 0 };

  it("deletes an object that has no photo row", async () => {
    const userId = await userWithCleanup("orphan@b.com");
    const orphan = await putOrphan(userId);

    expect(await reclaimOrphanedPhotoObjects(IMMEDIATE)).toEqual([orphan]);
    expect(await store.exists(orphan)).toBe(false);
  });

  it("keeps every object belonging to a photo row", async () => {
    const userId = await userWithCleanup("kept@b.com");
    const photoId = await seedPhoto({ userId });
    // The renditions a processed photo has, under the same photo id.
    await store.put(
      photoKey(userId, photoId, "display"),
      Buffer.from("display bytes"),
      "image/jpeg",
    );
    await store.put(
      photoKey(userId, photoId, "thumb"),
      Buffer.from("thumb bytes"),
      "image/jpeg",
    );
    const orphan = await putOrphan(userId);

    // Only the orphan, with three objects of the same shape under the same
    // user prefix left alone. This is the assertion that fails if the diff is
    // inverted or matches on the wrong key segment.
    expect(await reclaimOrphanedPhotoObjects(IMMEDIATE)).toEqual([orphan]);
    expect(await store.exists(photoKey(userId, photoId, "original"))).toBe(
      true,
    );
    expect(await store.exists(photoKey(userId, photoId, "display"))).toBe(true);
    expect(await store.exists(photoKey(userId, photoId, "thumb"))).toBe(true);
  });

  it("matches a photo id against its own user, not against any user", async () => {
    // The id segment is a v4 UUID, so a collision across users cannot happen
    // by accident — which is exactly why the pairing has to be mechanical:
    // this inserts one user's photo id under *another* user's prefix, and a
    // diff that compared id segments globally would keep it forever.
    const owner = await userWithCleanup("pairowner@b.com");
    const stranger = await userWithCleanup("pairstranger@b.com");
    const photoId = await seedPhoto({ userId: owner });
    const misfiled = photoKey(stranger, photoId, "original");
    await store.put(misfiled, Buffer.from("misfiled"), "image/jpeg");

    expect(await reclaimOrphanedPhotoObjects(IMMEDIATE)).toEqual([misfiled]);
    expect(await store.exists(photoKey(owner, photoId, "original"))).toBe(true);
  });

  it("keeps a freshly written object at the production thresholds", async () => {
    // Task 10's critical finding was a cleanup that deleted a photo it should
    // have kept. This is that finding one layer down: the sweep runs while
    // uploads are in flight, so at the real thresholds a just-written object
    // must be out of reach no matter what the `photos` table says about it.
    const userId = await userWithCleanup("fresh@b.com");
    const orphan = await putOrphan(userId);

    expect(await reclaimOrphanedPhotoObjects()).toEqual([]);
    expect(await store.exists(orphan)).toBe(true);
  });

  it("declines to delete while a transaction older than the object is open", async () => {
    // The race the age threshold alone cannot rule out, and the reason this
    // sweep asks Postgres a question instead of reasoning about timing: an
    // upload that has stored its object and not yet committed its rows reads
    // as an orphan, because at `read committed` a probe on another connection
    // sees an in-flight COMMIT as *absent* (Task 10 reproduced exactly that).
    //
    // So the sweep deletes only when no transaction old enough to be that
    // upload is still open. Here one is: the transaction below begins *before*
    // the object is written, which is the ordering a real upload has.
    const userId = await userWithCleanup("inflight@b.com");
    const pool = db.$client as Pool;
    const client = await pool.connect();
    let orphan: string;
    try {
      await client.query("begin");
      await client.query("select 1");
      orphan = await putOrphan(userId);

      expect(await reclaimOrphanedPhotoObjects(IMMEDIATE)).toEqual([]);
      expect(await store.exists(orphan)).toBe(true);
    } finally {
      await client.query("rollback");
      client.release();
    }

    // And once that transaction is over, the same object is reclaimable — so
    // the guard defers the delete rather than abandoning it.
    expect(await reclaimOrphanedPhotoObjects(IMMEDIATE)).toEqual([orphan]);
  });

  it("ignores keys outside the photo prefix shape", async () => {
    // Plan 4 stores outfit covers under their own prefix (FR-9.7, NFR-4.5:
    // photos of people never travel the same path as garment photos), and
    // Tasks 16/17 build prefix deletes on the same key shape. A sweep that
    // deleted anything under `users/` that it could not pair with a `photos`
    // row would reclaim those the moment they are added.
    const userId = await userWithCleanup("otherprefix@b.com");
    const foreign = `users/${userId}/outfits/${randomUUID()}/cover`;
    await store.put(foreign, Buffer.from("a cover"), "image/jpeg");

    expect(await reclaimOrphanedPhotoObjects(IMMEDIATE)).toEqual([]);
    expect(await store.exists(foreign)).toBe(true);
    await store.delete([foreign]);
  });

  it("leaves no stray transaction behind", async () => {
    // The sweep reads `pg_stat_activity` and lists a bucket; neither may hold
    // a transaction open, because this runs on a timer forever and an
    // idle-in-transaction session pins the xmin horizon (and would also make
    // the sweep's own guard refuse to delete anything on the next pass).
    const userId = await userWithCleanup("notx@b.com");
    await putOrphan(userId);

    await reclaimOrphanedPhotoObjects(IMMEDIATE);

    const { rows } = await db.execute<{ count: number }>(sql`
      select count(*)::int as count from pg_stat_activity
      where datname = current_database()
        and usename = current_user
        and state = 'idle in transaction'
    `);
    expect(rows[0].count).toBe(0);
  });
});
