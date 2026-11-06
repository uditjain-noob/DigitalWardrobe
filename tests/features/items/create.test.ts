import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import path from "node:path";

import { eq, sql } from "drizzle-orm";
import type { Pool } from "pg";
import sharp from "sharp";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { db } from "../../../src/db";
import { items, photos, users } from "../../../src/db/schema";
import { createItemFromPhoto } from "../../../src/features/items/create";
import { decodeUpload } from "../../../src/lib/images/decode";
import { renderMaster } from "../../../src/lib/images/render";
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

/** The bytes actually sitting in the bucket under `key`. */
async function storedBytes(key: string): Promise<Buffer> {
  const response = await fetch(await store.signedGetUrl(key, 60));
  return Buffer.from(await response.arrayBuffer());
}

/**
 * Compares image buffers by digest rather than with `toEqual`.
 *
 * Not cosmetic: measured here, a failing `expect(a).toEqual(b)` on two
 * unequal half-megabyte Buffers sends the deep-equality diff into a loop that
 * ate 10 minutes of CPU before being killed (plain `assert.deepStrictEqual`
 * on the same pair was OOM-killed outright). A digest comparison has exactly
 * the same discriminating power on bytes and fails in one line.
 */
function digest(buf: Buffer): string {
  return createHash("sha256").update(buf).digest("hex");
}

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
    // The length of what is actually in the bucket, which is Task 13's whole
    // interest in this column. Not the upload's length: `original` is a
    // downscaled master (NFR-3.2), and for this 800x600 fixture the two
    // happen to come out the same number of bytes, so comparing against the
    // upload would pass here for the wrong reason. The downscale itself is
    // asserted in its own test below.
    expect(photo.originalBytes).toBe(
      (await storedBytes(photoKey(userId, photo.id, "original"))).length,
    );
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
    // would otherwise pass. What belongs there is the master rendition, so
    // this is pinned against `renderMaster` rather than against the upload.
    const stored = await storedBytes(key);
    expect(digest(stored)).toBe(digest((await renderMaster(bytes)).buffer));
    // And it is genuinely not a passthrough of the upload. This fixture is
    // small enough that the master comes out the same *length*, which is why
    // the comparison has to be on the bytes.
    expect(digest(stored)).not.toBe(digest(bytes));

    const response = await fetch(await store.signedGetUrl(key, 60));
    expect(response.headers.get("content-type")).toBe("image/jpeg");
  });

  it("stores a downscaled master rather than the full-resolution upload", async () => {
    // NFR-3.2, as clarified after this task's first review: uploaded photos
    // are not kept at full camera resolution. `large-15mb.jpg` is 4032x3024
    // (12.2 MP) and 15,591,647 bytes — 6.5x the infrastructure doc's entire
    // 2.3 MB per-piece budget for all five stored versions if kept verbatim,
    // which is what this used to do.
    const userId = await userWithCleanup("master@b.com");
    const uploaded = fixture("large-15mb.jpg");

    const result = await createItemFromPhoto({ userId, bytes: uploaded });

    expect(result.ok).toBe(true);
    const photoId = result.ok ? result.value.photoId : "";
    const stored = await storedBytes(photoKey(userId, photoId, "original"));
    const metadata = await sharp(stored).metadata();

    // Downscaled to the master edge, not to the display edge: a master at
    // 1600 px could not drive a re-run of normalisation at display quality.
    expect(Math.max(metadata.width ?? 0, metadata.height ?? 0)).toBe(2560);
    expect(metadata.format).toBe("jpeg");

    // Several times smaller, measured at 7.2x on this machine.
    expect(stored.length).toBeLessThan(uploaded.length / 4);
    expect(stored.length).not.toBe(uploaded.length);

    // And `originalBytes` is the stored master's length — Task 13's storage
    // cap sums this column, so counting the upload instead would charge the
    // user ~7x what they actually occupy.
    const [photo] = await db.select().from(photos);
    expect(photo.originalBytes).toBe(stored.length);
  }, 30_000);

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

  it("keeps the stored original when a committed transaction's acknowledgement is lost", async () => {
    // Postgres commits and *then* acknowledges. If the connection dies in
    // that window — a terminated backend, a restart, an OOM kill on the one
    // box where Postgres shares memory with the image decoder —
    // `db.transaction` rejects with the rows already durable. A `catch` that
    // deletes unconditionally then destroys the user's only copy of a photo
    // whose row exists: a committed row pointing at nothing, which is the
    // exact state NFR-5.2 forbids and strictly worse than the orphan the
    // cleanup exists to avoid. Without the compensating delete this case is
    // a harmless orphan; the cleanup is what upgrades it to data loss.
    //
    // Reproduced by letting the real transaction run to completion and then
    // throwing in its place with the message a terminated backend actually
    // produces. Nothing about the database is mocked — the rows asserted
    // below are real committed rows in real Postgres.
    const userId = await userWithCleanup("lostack@b.com");

    const realTransaction = db.transaction.bind(db);
    const txSpy = vi
      .spyOn(db, "transaction")
      .mockImplementationOnce(async (...args: Parameters<typeof db.transaction>) => {
        await realTransaction(...args);
        throw new Error("Connection terminated unexpectedly");
      });

    try {
      const error = await rejection(
        createItemFromPhoto({ userId, bytes: fixture("upright.jpg") }),
      );
      expect(causeChain(error)).toMatch(/Connection terminated unexpectedly/);
    } finally {
      txSpy.mockRestore();
    }

    // It really did commit: both rows are here, and the item points at the
    // photo, so this is not a rollback being mistaken for a commit.
    const [item] = await db.select().from(items);
    const [photo] = await db.select().from(photos);
    expect(item.primaryPhotoId).toBe(photo.id);
    expect(photo.status).toBe("pending");

    // And the photo's bytes are still in the bucket. This is the assertion
    // the guard exists for: with an unconditional `store.delete([key])` in
    // the catch, this list is empty and the user's photo is gone for good.
    const key = photoKey(userId, photo.id, "original");
    expect(await store.list(`users/${userId}/`)).toEqual([key]);
    expect((await storedBytes(key)).length).toBe(photo.originalBytes);

    // The call threw before enqueueing, so the photo is left `pending` with
    // nothing scheduled — the stranded-`pending` gap, which is Task 11's.
    expect(enqueued).toHaveLength(0);
  });

  it("leaves an orphaned object when the transaction's backend is terminated", async () => {
    // The price of the inversion, asserted rather than asserted-about. A
    // terminated backend is the commonest real transaction rejection — a
    // Postgres restart, an OOM kill on the one box where Postgres shares
    // memory with the image decoder — and measured here, the error that
    // escapes Drizzle on that path is "Failed query: rollback" wrapping a
    // bare `Client has encountered a connection error and is not queryable`,
    // with **no SQLSTATE anywhere in the chain**. The server did roll back,
    // and the client cannot prove it did, so the object stays.
    //
    // That is a deliberate trade and this test is its receipt: one orphaned
    // object per occurrence, recoverable by Task 11's sweep, instead of a
    // probe that answers the same question confidently and is wrong whenever
    // a COMMIT was in flight (see the next two tests). It is also the case
    // the old row probe got *right*, so it is exactly what the inversion
    // costs.
    const userId = await userWithCleanup("terminated@b.com");
    const pool = db.$client as Pool;

    const realTransaction = db.transaction.bind(db);
    const txSpy = vi
      .spyOn(db, "transaction")
      .mockImplementationOnce(async (...args: Parameters<typeof db.transaction>) => {
        const [callback, ...rest] = args;
        return realTransaction(async (tx) => {
          const pid = (await tx.execute(sql`select pg_backend_pid() as pid`)).rows[0]
            .pid;
          const value = await callback(tx);
          // From a different connection, so the kill itself survives.
          const killer = await pool.connect();
          await killer.query(`select pg_terminate_backend(${pid})`);
          killer.release();
          // One more statement on the dead session, which is what turns the
          // termination into a rejected transaction.
          await tx.execute(sql`select 1`);
          return value;
        }, ...rest);
      });

    try {
      const error = await rejection(
        createItemFromPhoto({ userId, bytes: fixture("upright.jpg") }),
      );
      // All three spellings a terminated backend produces, not two. Which one
      // arrives is a race between pg marking the client unqueryable and
      // Drizzle's `ROLLBACK` reaching the wire, and measured over 20 runs
      // here it is close to a coin flip: 8 `Connection terminated
      // unexpectedly` against 6 `… is not queryable` in one 14-run sample.
      // The two-way alternation this used to carry failed the test on roughly
      // half of all runs — and because this assertion comes first, it masked
      // the three below, which are the ones that actually pin the orphan.
      //
      // The behaviour is identical under every spelling (measured: `items=0
      // photos=0 objects=1` on all of them), so widening is right and not a
      // weakening. It still discriminates: each of these is a bare transport
      // message, so a statement-level failure or any server `ErrorResponse`
      // fails it — verified by replacing the `pg_terminate_backend` with a
      // `select 1/0`, which goes red here with `division by zero`.
      expect(causeChain(error)).toMatch(
        /not queryable|terminating connection|Connection terminated unexpectedly/,
      );
    } finally {
      txSpy.mockRestore();
    }

    // Rolled back, as Postgres always does for a session it tears down.
    expect(await db.select().from(items)).toHaveLength(0);
    expect(await db.select().from(photos)).toHaveLength(0);
    // And the object is still there: the orphan. `afterEach` sweeps it, the
    // way Task 11 will.
    expect(await store.list(`users/${userId}/`)).toHaveLength(1);
  }, 30_000);

  it("keeps the stored original when the probe cannot reach the database", async () => {
    // Re-review finding 6: the compensating delete's probe needs a *second*
    // pooled connection while the first is being torn down, and pg's
    // `connectionTimeoutMillis` used to be undefined, i.e. "wait forever".
    // `src/db/index.ts` now bounds it — and this is the other half of that
    // change: the timeout has to resolve to the *safe* branch. A probe that
    // cannot answer means "the row may have landed", so the object stays and
    // Task 11's sweep deals with it.
    //
    // The transport is stubbed for the probe's statement only, with the error
    // pg actually raises when an acquisition times out. The transaction runs
    // on a checked-out client (`pool.connect`), so it is untouched; this is
    // the same technique as the object-store failure above, one layer below
    // the boundary under test.
    const userId = await userWithCleanup("probefails@b.com");
    const pool = db.$client as Pool;
    const realQuery = pool.query.bind(pool);
    const querySpy = vi
      .spyOn(pool, "query")
      .mockImplementation((...args: Parameters<typeof pool.query>) => {
        const first = args[0] as string | { text?: string };
        const text = typeof first === "string" ? first : (first?.text ?? "");
        if (/^select .* from "photos"/.test(text)) {
          return Promise.reject(
            new Error("timeout exceeded when trying to connect"),
          );
        }
        return realQuery(...(args as Parameters<typeof realQuery>));
      });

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
      // The real cause still escapes: a probe that could not run must not
      // become the story either.
      expect(causeChain(error)).toMatch(/insert refused by test trigger/);
      expect(causeChain(error)).not.toMatch(/timeout exceeded/);
    } finally {
      querySpy.mockRestore();
      await db.execute(sql`drop trigger wardrobe_test_fail_items on items`);
      await db.execute(sql`drop function wardrobe_test_fail_insert()`);
    }

    // The transaction really did roll back, and the object was kept anyway.
    // That is the trade: an orphan, which Task 11 can sweep, rather than a
    // delete decided on a question nobody could answer.
    expect(await db.select().from(photos)).toHaveLength(0);
    expect(await store.list(`users/${userId}/`)).toHaveLength(1);
  });

  it("keeps the stored original when the row landed despite a SQLSTATE failure", async () => {
    // The row probe's own case, and the only thing that keeps it from being
    // decorative. The compensating delete is authorised by positive rollback
    // evidence — a server `ErrorResponse` carrying a SQLSTATE — and every
    // real shape measured for this project pairs such a SQLSTATE with an
    // actually-rolled-back transaction. This test asserts what happens when
    // that reasoning is wrong anyway: the error says "the server rejected
    // this", the row is nevertheless there, and the bytes must survive.
    //
    // Deliberately synthetic, and said plainly: no real failure produces this
    // combination today, which is exactly why the SQLSTATE check cannot be
    // the only gate. The probe is the backstop for the SQLSTATE this project
    // has not met yet.
    const userId = await userWithCleanup("landed-sqlstate@b.com");

    const realTransaction = db.transaction.bind(db);
    const txSpy = vi
      .spyOn(db, "transaction")
      .mockImplementationOnce(async (...args: Parameters<typeof db.transaction>) => {
        await realTransaction(...args);
        // Shaped like what `pg` builds from a real `ErrorResponse`: a
        // localised `severity` plus a SQLSTATE. See `rollbackEvidence`.
        throw Object.assign(new Error("duplicate key value"), {
          severity: "ERROR",
          code: "23505",
        });
      });

    try {
      const error = await rejection(
        createItemFromPhoto({ userId, bytes: fixture("upright.jpg") }),
      );
      expect(causeChain(error)).toMatch(/duplicate key value/);
    } finally {
      txSpy.mockRestore();
    }

    const [photo] = await db.select().from(photos);
    const key = photoKey(userId, photo.id, "original");
    expect(await store.list(`users/${userId}/`)).toEqual([key]);
  });

  it("keeps the stored original when a COMMIT is still in flight", async () => {
    // Re-review finding 1, and the reason the compensating delete is
    // authorised by the *error* rather than by a row probe. "Committed" and
    // "acknowledged" are not the only two states: there is a third, COMMIT
    // issued and not yet decided, and at `read committed` — which is what
    // this project's Postgres reports — a probe on another pooled connection
    // reads that as *absent*. It then answers confidently and wrongly, and
    // the old guard deleted the photo: the re-review reproduced
    // `photos=1, objects=0`, a committed row pointing at nothing.
    //
    // Reproduced here the way the re-review reproduced it: the real
    // transaction is left running with a delay in front of its COMMIT, so the
    // window is wide open when the client gives up. Nothing about the
    // database is mocked — the rows asserted below are real committed rows,
    // committed *after* the catch has already run.
    const userId = await userWithCleanup("inflight@b.com");

    // 500 ms, as the re-review used: the probe's first acquisition of a fresh
    // pooled connection costs ~14 ms on this machine, so without a delay the
    // probe loses the race and the test would pass for the wrong reason.
    const COMMIT_DELAY_MS = 500;
    const realTransaction = db.transaction.bind(db);
    let committing: Promise<unknown> | null = null;

    const txSpy = vi
      .spyOn(db, "transaction")
      .mockImplementationOnce(async (...args: Parameters<typeof db.transaction>) => {
        const [callback, ...rest] = args;
        committing = realTransaction(async (tx) => {
          const value = await callback(tx);
          // Still inside the transaction: the rows are written and the COMMIT
          // has not been issued yet.
          await tx.execute(sql`select pg_sleep(${COMMIT_DELAY_MS / 1000})`);
          return value;
        }, ...rest);
        // Long enough for the inserts to be on the wire, short enough that
        // the transaction above is nowhere near its COMMIT.
        await new Promise((resolve) => setTimeout(resolve, 100));
        throw new Error("Connection terminated unexpectedly");
      });

    try {
      const error = await rejection(
        createItemFromPhoto({ userId, bytes: fixture("upright.jpg") }),
      );
      expect(causeChain(error)).toMatch(/Connection terminated unexpectedly/);
    } finally {
      txSpy.mockRestore();
    }

    // The transaction the caller abandoned goes on to commit, which is the
    // whole point of the case.
    await committing;
    const [item] = await db.select().from(items);
    const [photo] = await db.select().from(photos);
    expect(item.primaryPhotoId).toBe(photo.id);

    // And the bytes are still there. With the delete authorised by a row
    // probe instead of by positive rollback evidence, this list is empty.
    const key = photoKey(userId, photo.id, "original");
    expect(await store.list(`users/${userId}/`)).toEqual([key]);
    expect((await storedBytes(key)).length).toBe(photo.originalBytes);
  }, 30_000);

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

      // Without this, the test passes with the compensating delete removed
      // entirely: both assertions above are trivially true when `store.delete`
      // is never called and the `mockRejectedValueOnce` is never consumed. The
      // hazard being pinned is "the cleanup was attempted *and* its failure was
      // swallowed", and that needs the attempt asserted.
      expect(deleteSpy).toHaveBeenCalledTimes(1);
      expect(deleteSpy.mock.calls[0][0]).toEqual([
        expect.stringMatching(
          new RegExp(`^users/${userId}/photos/[0-9a-f-]{36}/original$`),
        ),
      ]);
    } finally {
      await db.execute(sql`drop trigger wardrobe_test_fail_items on items`);
      await db.execute(sql`drop function wardrobe_test_fail_insert()`);
      deleteSpy.mockRestore();
    }

    expect(await db.select().from(items)).toHaveLength(0);
    expect(await db.select().from(photos)).toHaveLength(0);
  });

  it("stores a master rendered from the converted heic, not from the upload", async () => {
    // Task 9's fact, still load-bearing: `decodeUpload` returns the JPEG
    // `heic-convert` produced, and the stored master must be derived from
    // *that* buffer. Handing sharp the HEIC container instead would need
    // libheif inside sharp, which is the portability problem heic-convert
    // exists to avoid — and on this machine it would reject outright.
    //
    // What changed in fix round 1: the stored object is no longer the
    // converted buffer itself but a master rendered from it (NFR-3.2).
    // `iphone.heic` is 1440x960, below the 2560 px master edge, so this is
    // the re-encode case rather than the downscale case — measured 588,338
    // converted bytes down to 326,710 stored.
    const userId = await userWithCleanup("heic@b.com");
    const uploaded = fixture("iphone.heic");

    const result = await createItemFromPhoto({ userId, bytes: uploaded });

    expect(result.ok).toBe(true);
    const photoId = result.ok ? result.value.photoId : "";
    const [photo] = await db.select().from(photos);

    const key = photoKey(userId, photoId, "original");
    const stored = await storedBytes(key);

    // JPEG, not the ISOBMFF container that was uploaded.
    expect(stored.subarray(0, 2)).toEqual(Buffer.from([0xff, 0xd8]));
    expect(uploaded.toString("ascii", 4, 8)).toBe("ftyp");
    const response = await fetch(await store.signedGetUrl(key, 60));
    expect(response.headers.get("content-type")).toBe("image/jpeg");

    // Pinned against the decoder and the renderer rather than against
    // hardcoded byte counts, so this keeps its meaning if `heic-convert` or
    // sharp ever change their encoder settings. Byte-exact equality with
    // `renderMaster(converted)` is what proves the derivation chain: the
    // master came from the HEIC's own decoded pixels and nothing else.
    const decoded = await decodeUpload(uploaded);
    expect(decoded.ok).toBe(true);
    const converted = decoded.ok ? decoded.value.buffer : Buffer.alloc(0);
    expect(digest(stored)).toBe(digest((await renderMaster(converted)).buffer));

    // The pixels really are the photo's: 1440x960 is `iphone.heic`'s own
    // size, so the master is not some other image that happens to be a JPEG.
    const metadata = await sharp(stored).metadata();
    expect(metadata.width).toBe(1440);
    expect(metadata.height).toBe(960);

    // `originalBytes` is the stored master's length — neither the upload's
    // nor the raw conversion's. Task 13's storage cap sums this column.
    expect(photo.originalBytes).toBe(stored.length);
    expect(photo.originalBytes).not.toBe(uploaded.length);
    expect(photo.originalBytes).not.toBe(converted.length);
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
