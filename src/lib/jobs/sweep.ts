import { and, asc, eq, lt, sql } from "drizzle-orm";

import { db } from "../../db";
import { photos } from "../../db/schema";
import { type ObjectStore, getObjectStore } from "../storage";
import { enqueueProcessPhoto } from "./queue";

/**
 * How long a photo may sit `pending` before the sweep assumes nothing is
 * coming for it.
 *
 * It has to clear the longest *legitimate* pending window, or the sweep
 * duplicates work that is already in hand. That window is the job's own retry
 * schedule: four attempts at `retryDelay: 2` with backoff land inside ~30 s
 * (see `PROCESS_PHOTO_QUEUE_OPTIONS`), and a job killed mid-flight is retried
 * when its 120 s claim expires — so ~2.5 minutes covers every case pg-boss
 * recovers on its own. Ten minutes is 4x that, and it is the other end of the
 * trade that matters more: a photo the queue genuinely lost shows as
 * `pending` in the UI (FR-4.8) for at most this plus the sweep's five-minute
 * interval, so the user's worst case is a thumbnail that appears within
 * fifteen minutes rather than never.
 *
 * Duplicating work would be *safe* either way — `processPhoto` is idempotent,
 * which is what pays for every re-enqueue here — so this number trades
 * latency against wasted renders, not correctness.
 */
const STRANDED_AFTER_MS = 10 * 60_000;

/** A bound on one pass, so a large backlog cannot become one enormous burst. */
const STRANDED_BATCH = 500;

/**
 * How old an object with no row must be before it may be deleted.
 *
 * Deliberately far beyond any plausible upload: the thing this threshold
 * exists to prevent is deleting a photograph whose row is about to commit,
 * and 24 hours means a *second* mechanism (the open-transaction check below)
 * has to fail at the same time for that to happen. The cost of being
 * generous is 24 hours of storage for an object that is already paid for by
 * the operator rather than the user — at the ~2.8 MB a master runs to, a
 * rounding error against the trade.
 *
 * The one fault the two conditions do **not** layer against is a disagreeing
 * clock, because both of them subtract the storage server's `LastModified`
 * from this host's idea of the time: a storage clock a day behind passes this
 * filter for every in-flight upload at once. That is why
 * `measureStorageClockSkew` is a precondition of the pass rather than another
 * threshold.
 */
const ORPHAN_MIN_AGE_MS = 24 * 60 * 60_000;

/**
 * How far `xact_start` may exceed an object's `LastModified` and the
 * transaction still be assumed to be the one that wrote that object.
 *
 * **This is a clock-skew budget, not a latency budget, and it is the only
 * thing protecting an in-flight upload.** That reading is the one the
 * ordering forces: `createItemFromPhoto` writes the object and *then* opens
 * the transaction (step 6 then step 7), so in production `xact_start` is
 * *always* later than `LastModified` and the guard below only declines while
 * the difference stays under this number. There is no ordering in which the
 * guard declines unconditionally.
 *
 * The difference is made of two terms, and the dangerous one is the second:
 *
 * - **the put→BEGIN gap**: the put's response latency plus a connection
 *   acquisition, which `src/db/index.ts` bounds at 5 s
 *   (`CONNECTION_TIMEOUT_MS`). Real, small, and bounded by code.
 * - **clock skew**: `LastModified` is stamped by the storage server and
 *   `xact_start` by Postgres, so the subtraction is between two different
 *   clocks. Nothing bounds this by code — a host restored from a snapshot or
 *   running without NTP can be minutes or days out — and the *same* skew also
 *   enters `ORPHAN_MIN_AGE_MS` above, so the two conditions are not
 *   independent against it. A storage clock far enough behind this host
 *   defeats both at once. Nor does the protocol bound it: SigV4 carries a
 *   signing timestamp that S3 documents a 15-minute tolerance for, but
 *   measured against Garage v1.1.0 a request signed with a clock **24 hours**
 *   out was accepted, so a badly skewed host here keeps working rather than
 *   failing loudly.
 *
 * So the skew term is measured rather than assumed: every pass calls
 * `measureStorageClockSkew` and refuses to reclaim anything when the two
 * clocks disagree by more than `MAX_CLOCK_SKEW_MS`. 60 s is then
 * 15 s of tolerated skew plus 45 s for the gap, which is 9x the 5 s
 * acquisition bound.
 */
const PUT_TO_BEGIN_MARGIN_MS = 60_000;

/**
 * How far the storage server's clock may differ from this host's before the
 * sweep refuses to run at all.
 *
 * Measured locally, Garage's clock runs ~78 ms ahead of this host's, so
 * ordinary operation is three orders of magnitude inside this. It is sized
 * against `PUT_TO_BEGIN_MARGIN_MS` instead: 15 s of skew leaves 45 s of that
 * 60 s budget for the put→BEGIN gap. Anything larger means the two numbers
 * the guard subtracts are no longer comparable, and the honest answer is that
 * this sweep cannot tell whether an object is an orphan — so it reclaims
 * nothing and the next pass tries again.
 */
const MAX_CLOCK_SKEW_MS = 15_000;

/**
 * The key the clock probe writes, deliberately outside `PHOTO_PREFIX` so the
 * sweep can never list, pair or reclaim its own probe. One object, rewritten
 * in place on every pass.
 */
const CLOCK_PROBE_KEY = "maintenance/orphan-sweep-clock-probe";

/** `users/{userId}/photos/{photoId}/{version}`, as `photoKey` builds it. */
const PHOTO_KEY = /^users\/([^/]+)\/photos\/([^/]+)\/(original|display|thumb)$/;

/** The prefix every photo object in the bucket sits under. */
const PHOTO_PREFIX = "users/";

export type StrandedSweepOptions = {
  /** Overrides `STRANDED_AFTER_MS`. */
  olderThanMs?: number;
};

export type OrphanSweepOptions = {
  /** Overrides `ORPHAN_MIN_AGE_MS`. */
  minAgeMs?: number;
  /** Overrides `PUT_TO_BEGIN_MARGIN_MS`. */
  putToBeginMarginMs?: number;
  /** Overrides `MAX_CLOCK_SKEW_MS`. */
  maxClockSkewMs?: number;
};

/**
 * Re-enqueues every photo left `pending` past the threshold, and returns
 * their ids.
 *
 * **This is the mechanism that makes it impossible for a photo to stay
 * `pending` forever**, which Task 10 left open and this task owns. The plan
 * offered two ways; this is option 2, and `src/lib/jobs/queue.ts`'s closing
 * note records why the transactional outbox was not taken instead. The short
 * version: a transaction cannot recover a worker that died after dequeue, and
 * it converts every queue failure into an orphaned object that only a prefix
 * diff can find.
 *
 * Three different failures land in the same `pending` row and all three are
 * recovered here:
 *
 * - the enqueue failed and `createItemFromPhoto` swallowed it, on purpose
 *   (its last step), because failing an upload whose rows and bytes are all
 *   in place would make the user retry and create a duplicate item;
 * - the worker died between dequeue and the row update;
 * - the job was accepted and then lost — a dropped database, a purged queue.
 *
 * It does not mark the rows it has acted on, which is deliberate: there is no
 * state it could write that distinguishes "a job for this is still queued"
 * from "the job is gone", so marking would make a genuinely lost job
 * unrecoverable. Instead the same photo is re-enqueued on every pass until it
 * is no longer `pending`, and `processPhoto`'s idempotency pays for that.
 *
 * Cross-user by nature: this is operator maintenance, not a user action, so
 * there is no `userId` to scope it by. The ownership boundary is still a
 * single one — `processPhoto` reads the owner from the row it was given.
 */
export async function requeueStrandedPhotos(
  options: StrandedSweepOptions = {},
): Promise<string[]> {
  const olderThanMs = options.olderThanMs ?? STRANDED_AFTER_MS;
  const cutoff = new Date(Date.now() - olderThanMs);

  const stranded = await db
    .select({ id: photos.id })
    .from(photos)
    .where(and(eq(photos.status, "pending"), lt(photos.createdAt, cutoff)))
    // Oldest first, so a backlog larger than one batch drains in the order
    // the photos were taken rather than leaving the oldest behind forever.
    .orderBy(asc(photos.createdAt))
    .limit(STRANDED_BATCH);

  const requeued: string[] = [];
  for (const photo of stranded) {
    try {
      await enqueueProcessPhoto(photo.id);
      requeued.push(photo.id);
    } catch {
      // The queue is the thing that is broken; the next pass tries again.
      // One unreachable photo must not stop the rest of the batch.
    }
  }
  return requeued;
}

/**
 * Deletes photo objects that have no `photos` row at all, and returns the
 * keys deleted.
 *
 * A *different* gap from the stranded rows above, needing different
 * machinery. An upload interrupted between the `put` and the commit leaves an
 * object with no row (Task 10 measured it: `objects: 1, items: 0,
 * photos: 0`), so no query over `photos` can find it — only listing the
 * `users/.../photos/` prefix and pairing each key's id segments against the
 * table will. It is also charged to nobody: Task 13's cap sums `photos` rows,
 * so it never reaches the user's quota and lands on the operator's R2 bill.
 *
 * Lower priority than the stranded sweep, because it costs money rather than
 * losing work — and *far* more dangerous, because the failure mode is
 * deleting a photograph. Task 10's critical finding was exactly that, one
 * layer up. So the delete is authorised by two independent conditions, and
 * the second is a question put to Postgres rather than an argument about
 * timing:
 *
 * 1. **The object is older than `ORPHAN_MIN_AGE_MS`** (24 h), by the storage
 *    server's own `LastModified`. An object with no timestamp is never
 *    deleted.
 * 2. **No transaction old enough to be the one that wrote it is still open.**
 *    This is the condition that actually closes the race, and it is needed
 *    because age alone cannot: an upload holds no lock and Postgres sets no
 *    statement timeout here (measured in `create.ts`'s own notes:
 *    `statement_timeout`, `lock_timeout` and
 *    `idle_in_transaction_session_timeout` are all `0` on this project's
 *    server), so a transaction *can* in principle stay open for a day. At
 *    `read committed` a probe on another connection reads an in-flight
 *    COMMIT as absent — confidently and wrongly, which is the trap Task 10
 *    fell into — so "the row is not there" is never sufficient evidence.
 *
 * Why (2) is sound, in order, because the order is the proof:
 *
 * - the oldest open transaction is read **first**. If an upload's transaction
 *   is still open at that moment, its `xact_start` is at most
 *   `LastModified + PUT_TO_BEGIN_MARGIN_MS` (it opens *after* the put
 *   returns), so it is at or before the cutoff and the pass declines;
 * - if no such transaction is open at that moment, then any transaction that
 *   could have written this object has already ended. Postgres makes a
 *   transaction's effects visible at commit and clears its `xact_start` after
 *   that, so a transaction absent from the view has either committed (and its
 *   row is visible to any read that starts later) or aborted (and no row will
 *   ever exist);
 * - the `photos` rows are read **after**, so a row that committed is seen.
 *   Absent then means it never committed.
 *
 * That argument has preconditions, and every one of them is now checked at
 * run time rather than assumed, because each of them fails *silently* and in
 * the direction that deletes photographs (all four measured on this server):
 *
 * - **every backend on this database must be visible to this role.** A role
 *   without `pg_read_all_stats` sees `state`, `backend_type` and `xact_start`
 *   as NULL for other roles' sessions, so `min(xact_start)` comes back NULL —
 *   "nothing is open" — while another role holds an upload's transaction
 *   open. `oldestOpenTransactionStart` therefore throws on any row it cannot
 *   read, rather than filtering those rows out.
 * - **`track_activities` must be on.** A backend with it off reports
 *   `state = 'disabled'` and no `xact_start`, which reads identically to "not
 *   in a transaction". Also a throw.
 * - **no prepared transactions.** A `PREPARE TRANSACTION` has no backend and
 *   therefore no `xact_start`, while its rows stay invisible until
 *   `COMMIT PREPARED` — the one shape that breaks "absent from the view means
 *   committed-and-visible". `max_prepared_transactions` is 0 on this server
 *   (verified) and `docker-compose.yml` sets no Postgres configuration at
 *   all, so this is the upstream default rather than a decision; the sweep
 *   checks `pg_prepared_xacts` instead of relying on it.
 * - **the two clocks must agree.** See `PUT_TO_BEGIN_MARGIN_MS`: the guard
 *   subtracts a storage-server timestamp from a Postgres one, so a pass
 *   begins by measuring that disagreement and refuses when it is larger than
 *   `MAX_CLOCK_SKEW_MS`.
 *
 * All four refuse by throwing, which fails the sweep closed: nothing is
 * deleted, the job is recorded failed, the next scheduled pass tries again.
 * That is always the right direction for a function whose other outcome is
 * deleting a photograph.
 */
export async function reclaimOrphanedPhotoObjects(
  options: OrphanSweepOptions = {},
): Promise<string[]> {
  const minAgeMs = options.minAgeMs ?? ORPHAN_MIN_AGE_MS;
  const marginMs = options.putToBeginMarginMs ?? PUT_TO_BEGIN_MARGIN_MS;
  const maxSkewMs = options.maxClockSkewMs ?? MAX_CLOCK_SKEW_MS;
  const store = getObjectStore();

  // First, because it is the cheapest refusal and because every comparison
  // below is between the storage server's clock and this host's.
  await measureStorageClockSkew(store, maxSkewMs);

  const entries = await store.listEntries(PHOTO_PREFIX);
  const ageCutoff = Date.now() - minAgeMs;
  const candidates = entries.filter(
    (entry) =>
      PHOTO_KEY.test(entry.key) &&
      entry.lastModified !== null &&
      entry.lastModified.getTime() <= ageCutoff,
  );
  if (candidates.length === 0) {
    return [];
  }

  // Read before the rows. See condition (2) in the doc comment: this ordering
  // is the whole argument, not an incidental.
  const oldestOpenTransactionMs = await oldestOpenTransactionStart();

  // Every photo id the database knows about, paired with its owner. Bounded
  // by the app's own size (one row per captured photo), which is the same
  // bound the listing above already accepted.
  const owned = new Set(
    (
      await db.select({ id: photos.id, userId: photos.userId }).from(photos)
    ).map((photo) => `${photo.userId}/${photo.id}`),
  );

  const reclaimable = candidates.filter((entry) => {
    const match = PHOTO_KEY.exec(entry.key);
    if (!match) {
      return false;
    }
    const [, userId, photoId] = match;
    if (owned.has(`${userId}/${photoId}`)) {
      return false;
    }
    if (oldestOpenTransactionMs === null) {
      // Nothing is open, so nothing can still commit a row for it.
      return true;
    }
    const lastModified = entry.lastModified as Date;
    return oldestOpenTransactionMs > lastModified.getTime() + marginMs;
  });

  const keys = reclaimable.map((entry) => entry.key);
  if (keys.length > 0) {
    await store.delete(keys);
  }
  return keys;
}

/**
 * When the oldest currently-open transaction on this database began, as epoch
 * milliseconds, or `null` if there is genuinely none — having first proved
 * that `null` means that, and not "this role cannot see".
 *
 * **Every backend on the database, not just this role's.** The earlier
 * `usename = current_user` filter was argued from a correct measurement — a
 * role without `pg_read_all_stats` sees NULL for another role's `xact_start`,
 * and NULL is indistinguishable from "not in a transaction" — but it answered
 * it by discarding the rows rather than by refusing to act on them, which
 * turns the guard into a silent no-op exactly when a *different* role holds
 * an upload's transaction open. Measured: with a second role mid-transaction,
 * the filtered query returned NULL while the unfiltered one returned the real
 * timestamp, and the sweep deleted the object at the production margin.
 * Nothing enforces a single role here — web and worker carry their own
 * `DATABASE_URL`s — so the filter is gone and the four unreadable shapes
 * below throw instead.
 *
 * The three trust checks, each from a measurement on this server:
 *
 * - `opaque`: a row whose `state` is NULL is one this role may not inspect
 *   (measured: a plain `LOGIN` role sees `backend_type`, `state` and
 *   `xact_start` all NULL for another role's backend, while `usename` stays
 *   visible). `state = 'disabled'` is the same situation from the other
 *   direction: that backend has `track_activities` off and reports nothing
 *   about its own transaction. Note it is specifically a NULL *state* that is
 *   unreadable — a NULL `xact_start` beside `state = 'idle'` is the ordinary,
 *   healthy shape of every pooled connection, so testing on `xact_start`
 *   alone would refuse on every pass.
 * - `self`: this very backend must appear. If the view cannot even see the
 *   session asking, nothing it says is worth acting on.
 * - `prepared`: a prepared transaction has no backend and no `xact_start`
 *   while its rows stay invisible, so it is the one writer this view cannot
 *   report. `max_prepared_transactions` is 0 here, which makes
 *   `pg_prepared_xacts` permanently empty and this check free.
 *
 * `state <> 'idle'` is not used as the test for "open" — a session can hold a
 * transaction open while idle (`idle in transaction`), which is precisely the
 * dangerous case — so the test is `xact_start is not null`, which is set from
 * `BEGIN` (measured) until the transaction ends.
 *
 * `pg_backend_pid()` is excluded from the *minimum* because this very query
 * is inside a transaction of its own. The sweep is not a writer of `photos`,
 * so counting it would make the guard refuse on every object younger than the
 * sweep's own statement — i.e. permanently, since the cutoff moves with it.
 * It is still counted for the checks above.
 *
 * Epoch milliseconds rather than the timestamp itself, because of something
 * the tests caught: Drizzle's `db.execute` does **not** hand back a `Date`
 * for a `timestamptz`. It installs its own type parsers, so this column
 * arrives as Postgres's raw text — measured, `'2026-11-12 12:16:04.787248+00'`
 * — which is not ISO-8601 and whose parsing by `new Date()` is
 * implementation-defined. `extract(epoch from ...)` sidesteps the question
 * entirely; it arrives as a numeric string, which `Number` reads exactly.
 */
async function oldestOpenTransactionStart(): Promise<number | null> {
  const { rows } = await db.execute<{
    backends: number;
    opaque: number;
    self: number;
    prepared: number;
    oldest_ms: string | number | null;
  }>(sql`
    select
      count(*)::int as backends,
      count(*) filter (
        where state is null or state = 'disabled'
      )::int as opaque,
      count(*) filter (where pid = pg_backend_pid())::int as self,
      (
        select count(*)::int from pg_prepared_xacts
        where database = current_database()
      ) as prepared,
      extract(
        epoch from min(xact_start) filter (where pid <> pg_backend_pid())
      ) * 1000 as oldest_ms
    from pg_stat_activity
    where datname = current_database()
  `);
  const row = rows[0];
  if (row === undefined) {
    throw new Error(
      "pg_stat_activity returned nothing at all; refusing to reclaim anything",
    );
  }
  if (row.self < 1) {
    throw new Error(
      "pg_stat_activity does not show this backend, so it cannot be trusted to show the others; refusing to reclaim anything",
    );
  }
  if (row.opaque > 0) {
    throw new Error(
      `${row.opaque} of ${row.backends} backend(s) on this database report no state — this role cannot read their transactions (grant pg_read_all_stats) or track_activities is off; refusing to reclaim anything`,
    );
  }
  if (row.prepared > 0) {
    throw new Error(
      `${row.prepared} prepared transaction(s) on this database are invisible to pg_stat_activity and may still commit a photo row; refusing to reclaim anything`,
    );
  }

  const raw = row.oldest_ms;
  if (raw === null || raw === undefined) {
    return null;
  }
  const milliseconds = Number(raw);
  if (!Number.isFinite(milliseconds)) {
    throw new Error(
      "could not read the oldest open transaction's start time; refusing to reclaim anything",
    );
  }
  return milliseconds;
}

/**
 * How far the storage server's clock is ahead of (positive) or behind
 * (negative) this host's, in milliseconds — throwing instead when the two
 * disagree by more than `maxSkewMs`.
 *
 * The sweep subtracts an object's `LastModified`, stamped by the storage
 * server, from a transaction's `xact_start`, stamped by Postgres. That
 * subtraction is only meaningful while the two clocks agree, and *nothing in
 * the code bounds their disagreement*: a host restored from a snapshot or
 * running without NTP can be out by days, which defeats
 * `PUT_TO_BEGIN_MARGIN_MS` and `ORPHAN_MIN_AGE_MS` together — they are
 * layered against two independent faults, not against this single one. So it
 * is measured, every pass, instead of being argued about.
 *
 * The measurement writes one small object and reads its `LastModified` back
 * through `listEntries` — the same field and the same code path the guard
 * depends on, so a server that stops reporting timestamps fails here too.
 * The true write time lies between the calls either side of the put, so
 * anything inside that window counts as zero skew and only the excess is
 * reported; that keeps the round trip itself from being read as skew. S3 and
 * R2 report `LastModified` truncated to the second where Garage gives
 * milliseconds, which can show as up to ~1 s of apparent negative skew —
 * immaterial against a budget three orders of magnitude larger, but the
 * reason this tolerates a window rather than demanding a point.
 */
async function measureStorageClockSkew(
  store: ObjectStore,
  maxSkewMs: number,
): Promise<number> {
  const before = Date.now();
  await store.put(
    CLOCK_PROBE_KEY,
    Buffer.from("orphan sweep clock probe"),
    "application/octet-stream",
  );
  const after = Date.now();

  const probe = (await store.listEntries(CLOCK_PROBE_KEY)).find(
    (entry) => entry.key === CLOCK_PROBE_KEY,
  );
  if (probe === undefined || probe.lastModified === null) {
    throw new Error(
      "the object store did not report a last-modified time for the sweep's own clock probe, so object ages cannot be trusted; refusing to reclaim anything",
    );
  }

  const stamped = probe.lastModified.getTime();
  const skewMs =
    stamped > after ? stamped - after : stamped < before ? stamped - before : 0;
  if (Math.abs(skewMs) > maxSkewMs) {
    throw new Error(
      `the object store's clock is ${Math.round(skewMs / 1000)}s from this host's, beyond the ${Math.round(maxSkewMs / 1000)}s budget that makes object ages comparable with transaction start times; refusing to reclaim anything`,
    );
  }
  return skewMs;
}
