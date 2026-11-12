import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import path from "node:path";

import { eq, sql } from "drizzle-orm";
import { Client, type Pool } from "pg";
import {
  afterAll,
  afterEach,
  beforeEach,
  describe,
  expect,
  it,
  vi,
} from "vitest";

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

/** Every backend on this database currently parked inside a transaction. */
async function idleInTransactionPids(): Promise<Set<number>> {
  const { rows } = await db.execute<{ pid: number }>(sql`
    select pid from pg_stat_activity
    where datname = current_database()
      and state = 'idle in transaction'
  `);
  return new Set(rows.map((row) => row.pid));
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
  // Both numbers are *negative*, and both for the same kind of reason: each
  // one deliberately switches off a condition these tests are not about, so
  // that they are about the pairing and nothing else.
  //
  // `minAgeMs` first, which is load-bearing rather than cosmetic: an object's
  // age is measured against the storage server's own clock, and measured here
  // Garage's clock runs ~78 ms ahead of this host's, so a just-written object
  // has a slightly negative age and a `minAgeMs: 0` pass skips it entirely
  // (this is how these tests first failed). In production the same skew is
  // absorbed by a 24-hour threshold without noticing.
  //
  // `putToBeginMarginMs` is negative because a zero margin made these tests
  // depend on *global* database state: at zero, the guard declines whenever
  // any transaction anywhere on the database is older than the object, so one
  // unrelated `idle in transaction` session — `npm run worker`, a parked
  // `psql`, a second vitest process — turned four of them red (reproduced in
  // the Task 11 review). Minus an hour says "only a transaction that began
  // more than an hour before this object could have written it", which no
  // session in a test run is, so the guard is inert here and exercised
  // instead by the two tests that are actually about it: the
  // production-ordering one and the inverted-ordering one below.
  const GUARD_INERT_MARGIN_MS = -60 * 60_000;
  const IMMEDIATE = {
    minAgeMs: -10_000,
    putToBeginMarginMs: GUARD_INERT_MARGIN_MS,
  };

  // For the two "once the transaction has ended" tail assertions below,
  // *not* `IMMEDIATE`. Task-11 re-review finding 2, measured: at
  // `GUARD_INERT_MARGIN_MS` the guard condition is satisfied by any live
  // session at all, so `toEqual([orphan])` there passes whether or not the
  // transaction genuinely ended — reproduced by opening the transaction,
  // *not* rolling it back, and calling the sweep with `IMMEDIATE` anyway: it
  // deleted the object with the transaction still open. A zero margin
  // restores the discrimination (the guard condition is then satisfied only
  // because the session is really gone, not because the margin waived it),
  // at a real cost that has to be paid deliberately rather than implied
  // away: it re-exposes these two assertions to an unrelated open
  // transaction elsewhere on the database — `npm run worker`, a parked
  // `psql` — which is exactly the global-state coupling `GUARD_INERT_MARGIN_MS`
  // exists to remove from the *other* six tests in this block. Scoped to
  // just these two lines, that trade is the right one: a discriminating
  // assertion that can occasionally need a quiet database is worth more than
  // a non-discriminating one that always passes.
  const AFTER_TRANSACTION_ENDED = { minAgeMs: -10_000, putToBeginMarginMs: 0 };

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

  it("declines to delete an object whose upload opened its transaction after the put", async () => {
    // **The ordering production actually has, and the one the guard is for.**
    // `createItemFromPhoto` stores the object (step 6) and only then opens
    // the transaction that inserts the row (step 7), so an upload caught
    // mid-flight always has `xact_start` *later* than the object's
    // `LastModified` — and the only thing standing between it and the delete
    // is that the difference stays inside `PUT_TO_BEGIN_MARGIN_MS`. This test
    // is therefore about the margin as a quantity, which is why it uses the
    // production default rather than passing one: at
    // `putToBeginMarginMs: 0` the real sweep deletes this object, which is
    // how the Task 11 review found the hole the rest of this file could not
    // see.
    //
    // Only `minAgeMs` is overridden, because an object a test wrote is
    // seconds old and the age filter is not what is under test here.
    const userId = await userWithCleanup("putthenbegin@b.com");
    const pool = db.$client as Pool;
    const orphan = await putOrphan(userId);

    const client = await pool.connect();
    try {
      // `xact_start` is set by `begin` itself (measured), not by the first
      // statement after it, so this is the whole in-flight upload as far as
      // the guard can see it.
      await client.query("begin");

      expect(await reclaimOrphanedPhotoObjects({ minAgeMs: -10_000 })).toEqual(
        [],
      );
      expect(await store.exists(orphan)).toBe(true);
    } finally {
      await client.query("rollback");
      client.release();
    }

    // And once that upload has ended, the same object is reclaimable — the
    // guard defers, it does not abandon. `AFTER_TRANSACTION_ENDED`, not
    // `IMMEDIATE` — see that constant's comment for why.
    expect(await reclaimOrphanedPhotoObjects(AFTER_TRANSACTION_ENDED)).toEqual([
      orphan,
    ]);
  });

  it("declines to delete while a transaction older than the object is open", async () => {
    // The race the age threshold alone cannot rule out, and the reason this
    // sweep asks Postgres a question instead of reasoning about timing: an
    // upload that has stored its object and not yet committed its rows reads
    // as an orphan, because at `read committed` a probe on another connection
    // sees an in-flight COMMIT as *absent* (Task 10 reproduced exactly that).
    //
    // The inverted ordering — transaction open *before* the object is
    // written. An earlier version of this comment claimed that was "the
    // ordering a real upload has"; it is not, and `sweep.ts`'s own doc
    // comment says the opposite correctly. Production puts first and begins
    // second, which is the test above. This one is still worth keeping: it is
    // the shape a *future* writer would have if anyone moved the put inside
    // the transaction, and it pins that the guard declines there too (at a
    // zero margin, where the margin cannot be what is doing the work).
    const userId = await userWithCleanup("inflight@b.com");
    const pool = db.$client as Pool;
    const client = await pool.connect();
    let orphan: string;
    try {
      await client.query("begin");
      await client.query("select 1");
      orphan = await putOrphan(userId);

      // A zero margin, not `IMMEDIATE`'s inert one: with the transaction
      // older than the object there is nothing for a margin to absorb, so
      // this asserts the guard alone. Asserting `[]` is also the direction
      // that cannot be made flaky by an unrelated session — another open
      // transaction can only add reasons to decline.
      expect(
        await reclaimOrphanedPhotoObjects({
          minAgeMs: -10_000,
          putToBeginMarginMs: 0,
        }),
      ).toEqual([]);
      expect(await store.exists(orphan)).toBe(true);
    } finally {
      await client.query("rollback");
      client.release();
    }

    // And once that transaction is over, the same object is reclaimable — so
    // the guard defers the delete rather than abandoning it.
    // `AFTER_TRANSACTION_ENDED`, not `IMMEDIATE` — see that constant's
    // comment for why.
    expect(await reclaimOrphanedPhotoObjects(AFTER_TRANSACTION_ENDED)).toEqual(
      [orphan],
    );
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
    //
    // Scoped to what *this call* left behind, by diffing the set of
    // idle-in-transaction backends across it. Counting them database-wide
    // (the earlier version of this assertion) made the test fail on somebody
    // else's parked `psql` session, which is not this sweep's fault and not
    // what it promises.
    const userId = await userWithCleanup("notx@b.com");
    await putOrphan(userId);

    const before = await idleInTransactionPids();
    await reclaimOrphanedPhotoObjects(IMMEDIATE);
    const after = await idleInTransactionPids();

    expect([...after].filter((pid) => !before.has(pid))).toEqual([]);
  });

  it("sees an upload held open by a different database role", async () => {
    // The guard used to read `pg_stat_activity` with `usename = current_user`,
    // which silently excluded every other role's transaction — and the
    // measured consequence (Task 11 review, P2) was the real sweep deleting
    // an object while a second role's transaction was open at the production
    // margin. Nothing enforces one role: web and worker each carry their own
    // `DATABASE_URL`, there is no Dockerfile yet, and a pooler in front would
    // not change `current_user`.
    //
    // So this opens the transaction as a *different* role, in the production
    // ordering (put first), and asserts the sweep still declines.
    const userId = await userWithCleanup("otherrole@b.com");
    const url = new URL(process.env.DATABASE_URL as string);
    await db.execute(sql`drop role if exists wardrobe_sweep_probe`);
    // No grant: `CONNECT` is held by `PUBLIC` by default, and a role holding
    // an explicit database privilege cannot be dropped again (measured —
    // `DROP ROLE` fails with `dependent objects still exist`).
    await db.execute(
      sql`create role wardrobe_sweep_probe login password 'probe'`,
    );
    url.username = "wardrobe_sweep_probe";
    url.password = "probe";
    const other = new Client({ connectionString: url.toString() });

    const orphan = await putOrphan(userId);
    try {
      await other.connect();
      await other.query("begin");

      expect(await reclaimOrphanedPhotoObjects({ minAgeMs: -10_000 })).toEqual(
        [],
      );
      expect(await store.exists(orphan)).toBe(true);
    } finally {
      await other.query("rollback").catch(() => undefined);
      await other.end().catch(() => undefined);
      await db.execute(sql`drop role if exists wardrobe_sweep_probe`);
    }
  });

  it("refuses to reclaim when a backend reports nothing about its transaction", async () => {
    // `track_activities = off` on a session makes it report
    // `state = 'disabled'` and no `xact_start` (measured), which reads
    // exactly like "not in a transaction" — so a sweep that trusted the view
    // would delete an in-flight upload's object while that upload was
    // committing. The same shape appears without anyone turning anything off:
    // a role without `pg_read_all_stats` sees NULL `state` and NULL
    // `xact_start` for *every other role's* backend (measured on this server
    // with a plain LOGIN role), and nothing makes web, worker and sweep share
    // one role.
    //
    // This is the one of those two that a test can provoke, and it exercises
    // the same branch: an unreadable backend is a refusal, not a licence.
    const userId = await userWithCleanup("blind@b.com");
    const pool = db.$client as Pool;
    const client = await pool.connect();
    let orphan: string;
    try {
      // Before `begin`, so the rollback cannot undo it.
      await client.query("set track_activities = off");
      await client.query("begin");
      orphan = await putOrphan(userId);

      await expect(reclaimOrphanedPhotoObjects(IMMEDIATE)).rejects.toThrow(
        /refusing to reclaim/,
      );
      expect(await store.exists(orphan)).toBe(true);
    } finally {
      await client.query("rollback");
      await client.query("reset track_activities");
      // Destroyed rather than returned to the pool: a connection that came
      // back still reporting `disabled` would make every later sweep in this
      // process refuse, which is safe but would look like a flake.
      client.release(true);
    }

    expect(await reclaimOrphanedPhotoObjects(IMMEDIATE)).toEqual([orphan]);
  });

  it("refuses to reclaim when this host's clock disagrees with the storage server's", async () => {
    // The single fault the age threshold and the open-transaction guard do
    // *not* layer against, because both of them subtract a storage-server
    // timestamp from this host's clock: skew enters both. A host five minutes
    // fast already exceeds `PUT_TO_BEGIN_MARGIN_MS`, and one a day fast
    // defeats the 24-hour age filter as well — with no hung transaction and
    // nothing else wrong.
    //
    // `Date.now` is what the sweep reads and the AWS SDK does not sign with,
    // so moving it simulates precisely one thing: this host's clock being
    // wrong while every request still succeeds. That is not a contrived
    // state — measured against Garage v1.1.0, a request signed with a clock
    // 24 hours out was accepted, so nothing in the protocol stops it here.
    const userId = await userWithCleanup("skew@b.com");
    const orphan = await putOrphan(userId);
    const realNow = Date.now.bind(Date);
    const spy = vi
      .spyOn(Date, "now")
      .mockImplementation(() => realNow() + 5 * 60_000);

    try {
      // Without the skew check this deletes the object: the age filter is
      // satisfied, and with no transaction open the guard has nothing to say.
      await expect(reclaimOrphanedPhotoObjects(IMMEDIATE)).rejects.toThrow(
        /clock/,
      );
    } finally {
      spy.mockRestore();
    }
    expect(await store.exists(orphan)).toBe(true);
  });
});
