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
 * from a clock of their own — this filter from `Date.now()` (this Node
 * process), the guard below from Postgres's `xact_start`: a storage clock a
 * day behind either one passes this filter for every in-flight upload at
 * once. That is why `measureStorageClockSkew` checks *both* pairs as a
 * precondition of the pass, rather than another threshold.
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
 * The difference is made of two terms, and **only one of them is actually
 * bounded by code** — an earlier version of this comment claimed both were,
 * which the task-11 re-review called out:
 *
 * - **the put→BEGIN gap**: a connection acquisition, which `src/db/index.ts`
 *   bounds at 5 s (`CONNECTION_TIMEOUT_MS`), *plus* the put's own response
 *   latency, which is **not** bounded by code. The AWS SDK client here
 *   resolves to `maxAttempts: 3`, `retryMode: standard`, and nothing sets a
 *   `requestTimeout` on the Node HTTP handler, so one `put` can in principle
 *   span tens of seconds of internal retry backoff before it either succeeds
 *   or throws. Measured locally, a realistic ~2.8 MB master to Garage is
 *   31-101 ms — three orders of magnitude inside the 45 s this margin leaves
 *   for the gap — but that is a measurement of this machine and this
 *   network, not a bound. A slow mobile uplink to R2 is a different number,
 *   and nothing in the code stops it from being large.
 *
 *   A `requestTimeout` was considered as the fix that would make "bounded by
 *   code" literally true again, and deliberately not added: this is a
 *   mobile-first app (CLAUDE.md) whose masters are capped by `renderMaster`
 *   at 2560 px long edge rather than by the 15 MiB upload ceiling — measured,
 *   even the 12.2 MP `large-15mb.jpg` fixture renders to ~2.2 MB — so the
 *   realistic body is always a few MB, and a timeout tight enough to sit
 *   inside this margin's 45 s budget (with `maxAttempts: 3`, worst case
 *   roughly 3x that single timeout plus backoff) would risk aborting a
 *   genuine upload from someone on a slow connection, which is a worse
 *   failure than this margin's own residual risk below. Left unbounded, the
 *   backstop is `ORPHAN_MIN_AGE_MS`: exceeding this margin alone does not
 *   delete anything, it only means a *second*, 24-hour-wide condition has to
 *   also be true.
 * - **clock skew**: `LastModified` is stamped by the storage server and
 *   `xact_start` by Postgres, so the subtraction is between two different
 *   clocks. Nothing bounds this by code — a host restored from a snapshot or
 *   running without NTP can be minutes or days out — and the *same* skew also
 *   enters `ORPHAN_MIN_AGE_MS` above, so the two conditions are not
 *   independent against it. A storage clock far enough behind Postgres's
 *   defeats both at once. Nor does the protocol bound it: SigV4 carries a
 *   signing timestamp that S3 documents a 15-minute tolerance for, but
 *   measured against Garage v1.1.0 a request signed with a clock **24 hours**
 *   out was accepted, so a badly skewed host here keeps working rather than
 *   failing loudly.
 *
 * So the skew term is measured rather than assumed: every pass calls
 * `measureStorageClockSkew` and refuses to reclaim anything when the two
 * clocks disagree by more than `MAX_CLOCK_SKEW_MS`. 60 s is then
 * 15 s of tolerated skew plus 45 s for the gap — generous headroom over the
 * 5 s *acquisition* bound, but, per the above, not a bound on the gap as a
 * whole.
 */
const PUT_TO_BEGIN_MARGIN_MS = 60_000;

/**
 * How far the storage server's clock may differ from *either* the Node
 * host's clock or Postgres's before the sweep refuses to run at all — the
 * same budget applies to both pairs `measureStorageClockSkew` checks.
 *
 * Measured locally, Garage's clock runs ~78 ms ahead of this host's (and of
 * Postgres's, which shares the same Docker VM clock here), so ordinary
 * operation is three orders of magnitude inside this. It is sized against
 * `PUT_TO_BEGIN_MARGIN_MS` instead: 15 s of skew leaves 45 s of that 60 s
 * budget for the put→BEGIN gap. Anything larger means the two numbers the
 * guard (or the age filter) subtracts are no longer comparable, and the
 * honest answer is that this sweep cannot tell whether an object is an
 * orphan — so it reclaims nothing and the next pass tries again.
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
 * **On success** that is every key this function decided to reclaim. **On a
 * mid-delete failure**, `store.delete` throws a `PartialDeleteFailure`
 * (`src/lib/storage/s3.ts`) rather than a plain `Error`, and this function
 * does not catch it — it propagates, unmodified, out to the caller (the
 * pg-boss job handler). That error's own `deletedKeys` property names
 * whatever chunk(s) completed before the one that failed, so a caller that
 * wants to know what was really deleted despite the throw can read it there;
 * see that class's doc comment for why this is enough without this function
 * also needing to change its own return type or add a catch.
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
 *   without `pg_read_all_stats` sees `backend_type`, `state` and `xact_start`
 *   as NULL for other roles' sessions, so `min(xact_start)` comes back NULL —
 *   "nothing is open" — while another role holds an upload's transaction
 *   open. `oldestOpenTransactionStart` therefore throws on any row it cannot
 *   read (`backend_type is null`), rather than filtering those rows out. A
 *   backend that is readable but has not yet reported its first `state` —
 *   measured at 5-7 ms wide, on a healthy system — gets one re-read after a
 *   short delay rather than counting as the same failure; see that
 *   function's own doc comment for why the two are distinguishable and why
 *   the retry cannot hide the privilege gap.
 * - **`track_activities` must be on.** A backend with it off reports
 *   `state = 'disabled'` and no `xact_start`, which reads identically to "not
 *   in a transaction". Also a throw, and also not retried — it is a
 *   standing setting, not a race.
 * - **no prepared transactions.** A `PREPARE TRANSACTION` has no backend and
 *   therefore no `xact_start`, while its rows stay invisible until
 *   `COMMIT PREPARED` — the one shape that breaks "absent from the view means
 *   committed-and-visible". `max_prepared_transactions` is 0 on this server
 *   (verified) and `docker-compose.yml` sets no Postgres configuration at
 *   all, so this is the upstream default rather than a decision; the sweep
 *   checks `pg_prepared_xacts` instead of relying on it.
 * - **the clocks must agree.** See `PUT_TO_BEGIN_MARGIN_MS`: the guard
 *   subtracts a storage-server timestamp from a Postgres one, and the age
 *   filter above subtracts it from this Node process's, so a pass begins by
 *   measuring *both* disagreements and refuses when either is larger than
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
 * How long to wait before re-reading `pg_stat_activity` when the only
 * anomaly is a backend reporting `state is null` *with* a `backend_type`
 * (the ambiguous shape below). Measured on this machine: a `client backend`
 * sits in that window for 5-7 ms between registering in the view and
 * reporting its first state (3 of 40 connects caught it). 25 ms is
 * several times that, and costs nothing against a sweep that runs at most
 * once every five minutes — it is not spent on the genuinely-unreadable
 * case, which this retry is never offered (see below).
 */
const STARTUP_WINDOW_RETRY_DELAY_MS = 25;

type BackendCheck = {
  backends: number;
  unreadable: number;
  disabled: number;
  starting: number;
  self: number;
  prepared: number;
  oldest_ms: string | number | null;
};

async function readBackendActivity(): Promise<BackendCheck> {
  const { rows } = await db.execute<BackendCheck>(sql`
    select
      count(*)::int as backends,
      count(*) filter (
        where backend_type is null
      )::int as unreadable,
      count(*) filter (where state = 'disabled')::int as disabled,
      count(*) filter (
        where state is null and backend_type is not null
      )::int as starting,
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
  return row;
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
 * `DATABASE_URL`s — so the filter is gone and the unreadable shapes below
 * throw instead.
 *
 * **There are three distinct reasons a row can show `state is null`, and the
 * task-11 re-review found this function conflating two of them into one
 * message that named the wrong cause.** They are told apart by
 * `backend_type`, which stays populated even when `state` is briefly empty:
 *
 * - `unreadable` (`backend_type is null`): a role without
 *   `pg_read_all_stats` sees `backend_type`, `state` and `xact_start` all
 *   NULL for another role's backend (measured: a plain `LOGIN` role, another
 *   role's backend mid-transaction — `usename` stays visible, everything
 *   else goes NULL). This is a standing privilege gap, not a timing window:
 *   re-reading does not change it, so it throws immediately.
 * - `starting` (`state is null` but `backend_type` is populated, e.g.
 *   `'client backend'`): the harmless startup window. A backend sits in
 *   `pg_stat_activity` for 5-7 ms, measured here, between registering and
 *   reporting its first state — on a perfectly healthy, single-role system
 *   with `track_activities = on`. **This is still a real "cannot tell":** a
 *   backend in that window may already have put its object and be about to
 *   `BEGIN`, with no `xact_start` yet to report, so refusing is the correct
 *   answer — it is more load-bearing than it looks. But refusing on a 6 ms
 *   race is costly (measured: 0.5% of passes refuse under one looping
 *   connector, 8.3% under eight, and `sweep.test.ts` itself went 2 of 10 red
 *   under four), so this shape gets exactly one re-read after
 *   `STARTUP_WINDOW_RETRY_DELAY_MS` before the throw. The re-read cannot mask
 *   the privilege case above: it is gated on `unreadable === 0 && disabled
 *   === 0`, so a row that is actually unreadable never reaches this branch
 *   to be retried away — it throws on the first read, every time.
 * - `disabled` (`state = 'disabled'`): that backend has `track_activities`
 *   off and reports nothing about its own transaction, ever. Also a standing
 *   condition, not a timing window — no retry.
 *
 * `state <> 'idle'` is not used as the test for "open" — a session can hold a
 * transaction open while idle (`idle in transaction`), which is precisely the
 * dangerous case — so the test is `xact_start is not null`, which is set from
 * `BEGIN` (measured) until the transaction ends. And a NULL `xact_start`
 * beside a non-NULL `state` (`'idle'`, most commonly) is the ordinary,
 * healthy shape of every pooled connection that is not currently
 * transacting — testing on `xact_start` alone, with no regard for `state`,
 * would refuse on every pass forever (measured: 5 of 7 backends on an idle,
 * single-role system).
 *
 * The `self` and `prepared` checks below are unchanged from fix round 1 and
 * are not timing windows either — `self` because a view that cannot see the
 * session asking is a structural problem, and `prepared` because
 * `pg_prepared_xacts` does not become populated and then drain inside a
 * sweep pass.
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
  let row = await readBackendActivity();

  // The one retryable shape, and only when it is the *only* anomaly: a
  // genuine privilege gap or a `track_activities`-off backend is a standing
  // fact that a 25 ms wait cannot change, so neither reaches this branch.
  if (row.starting > 0 && row.unreadable === 0 && row.disabled === 0) {
    await new Promise((resolve) =>
      setTimeout(resolve, STARTUP_WINDOW_RETRY_DELAY_MS),
    );
    row = await readBackendActivity();
  }

  if (row.self < 1) {
    throw new Error(
      "pg_stat_activity does not show this backend, so it cannot be trusted to show the others; refusing to reclaim anything",
    );
  }
  if (row.unreadable > 0) {
    throw new Error(
      `${row.unreadable} of ${row.backends} backend(s) on this database are invisible to this role (backend_type is unreadable) — this role likely lacks pg_read_all_stats; refusing to reclaim anything`,
    );
  }
  if (row.disabled > 0) {
    throw new Error(
      `${row.disabled} of ${row.backends} backend(s) on this database have track_activities off and report nothing about their transactions; refusing to reclaim anything`,
    );
  }
  if (row.starting > 0) {
    throw new Error(
      `${row.starting} of ${row.backends} backend(s) on this database reported no state even after a ${STARTUP_WINDOW_RETRY_DELAY_MS}ms retry; refusing to reclaim anything`,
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
 * Postgres's own idea of "now", in epoch milliseconds, read the same way
 * `oldestOpenTransactionStart` reads `xact_start`: `extract(epoch from ...)`
 * rather than letting `db.execute` hand back a `timestamptz`, for the same
 * reason — it arrives as raw, non-ISO-8601 text whose parsing by `new Date()`
 * is implementation-defined, where the numeric-string form is exact.
 * `clock_timestamp()`, not `now()`: `now()` is frozen at transaction start,
 * which inside this sweep's own transaction would report the *sweep's* start
 * time on every call rather than the instant this query actually runs.
 */
async function postgresNowMs(): Promise<number> {
  const { rows } = await db.execute<{ now_ms: string | number }>(
    sql`select extract(epoch from clock_timestamp()) * 1000 as now_ms`,
  );
  return Number(rows[0]?.now_ms);
}

/**
 * How far `stamped` (the storage server's clock) sits outside the
 * `[before, after]` bracket, as a signed number of milliseconds — positive
 * when `stamped` is later than the bracket, negative when earlier, `0`
 * anywhere inside it. Shared by both clock pairs `measureStorageClockSkew`
 * checks, since the arithmetic is identical for either.
 */
function skewOutsideBracket(before: number, after: number, stamped: number): number {
  if (stamped > after) {
    return stamped - after;
  }
  if (stamped < before) {
    return stamped - before;
  }
  return 0;
}

/**
 * How far the storage server's clock disagrees with each of the two clocks
 * this sweep's two conditions actually depend on, in milliseconds (positive:
 * storage ahead; negative: storage behind) — throwing instead when either
 * disagreement exceeds `maxSkewMs`.
 *
 * **Both pairs, not one.** The sweep's two authorising conditions each
 * subtract a storage-server `LastModified` from a *different* clock:
 * `ORPHAN_MIN_AGE_MS`'s age filter subtracts it from `Date.now()`, this Node
 * process's clock; `PUT_TO_BEGIN_MARGIN_MS`'s guard subtracts it from
 * `xact_start`, which *Postgres* stamps. An earlier version of this function
 * bracketed the put with `Date.now()` alone, which the task-11 re-review
 * found was an exact check for the age filter's pair but only an *assumed*
 * proxy for the guard's — exact today only because Node and Postgres happen
 * to share the Docker VM's clock (measured: `clock_timestamp()` +73 ms,
 * `Date.now()` +72 ms, same host clock), and silently invalidated by the
 * infrastructure spec's own escape hatch #1 ("split Postgres out to managed,
 * change `DATABASE_URL`, nothing in the code changes"). Swapping to
 * `postgresNowMs()` alone would invert the problem: measured here, it makes
 * the *age filter's* pair unverified instead (reproduced: mocking
 * `Date.now()` five minutes fast no longer makes this function refuse,
 * because nothing in it reads `Date.now()` any more — the exact regression
 * this project's "measure, don't reason" rule exists to catch). So both
 * pairs are measured, and a disagreement on *either* refuses.
 *
 * *Nothing in the code bounds either disagreement*: a host restored from a
 * snapshot or running without NTP can be out by days, which defeats
 * `PUT_TO_BEGIN_MARGIN_MS` and `ORPHAN_MIN_AGE_MS` together — they are
 * layered against two independent faults, not against this single one. So it
 * is measured, every pass, instead of being argued about.
 *
 * The measurement writes one small object and reads its `LastModified` back
 * through `listEntries` — the same field and the same code path the guard
 * depends on, so a server that stops reporting timestamps fails here too.
 * `before`/`after` bracket the put on *each* clock (`Date.now()` and
 * `postgresNowMs()`, read in the same pair of round trips — the Postgres
 * reads cost two extra, cheap, same-pool queries, not a new connection), so
 * the true write time lies inside both brackets and anything inside counts
 * as zero skew on that pair; that keeps the round trip itself from being
 * read as skew. S3 and R2 report `LastModified` truncated to the second
 * where Garage gives milliseconds, which can show as up to ~1 s of apparent
 * negative skew — immaterial against a budget three orders of magnitude
 * larger, but the reason this tolerates a window rather than demanding a
 * point.
 *
 * **The gate is deliberately one-sided in what it protects against, while
 * staying symmetric in what it refuses on.** Only storage running *behind*
 * either clock is dangerous: it makes an object's `LastModified` look older
 * (which helps it clear `ORPHAN_MIN_AGE_MS`) and widens `xact_start −
 * LastModified` (which helps it clear `PUT_TO_BEGIN_MARGIN_MS`) — both in the
 * direction that makes an in-flight upload look safe to delete. Storage
 * running *ahead* makes both of those stricter, i.e. strictly safer, and
 * could never by itself cause a delete that should not have happened. The
 * check still refuses via `Math.abs` on either side, which costs an
 * unreclaimed pass on the harmless side too — the right conservative default
 * for a function whose other failure mode is deleting a photograph, but not
 * a reason to widen `maxSkewMs` symmetrically if a future reader only needs
 * more room on the dangerous side.
 */
async function measureStorageClockSkew(
  store: ObjectStore,
  maxSkewMs: number,
): Promise<{ nodeSkewMs: number; postgresSkewMs: number }> {
  const nodeBefore = Date.now();
  const postgresBefore = await postgresNowMs();
  await store.put(
    CLOCK_PROBE_KEY,
    Buffer.from("orphan sweep clock probe"),
    "application/octet-stream",
  );
  const nodeAfter = Date.now();
  const postgresAfter = await postgresNowMs();

  const probe = (await store.listEntries(CLOCK_PROBE_KEY)).find(
    (entry) => entry.key === CLOCK_PROBE_KEY,
  );
  if (probe === undefined || probe.lastModified === null) {
    throw new Error(
      "the object store did not report a last-modified time for the sweep's own clock probe, so object ages cannot be trusted; refusing to reclaim anything",
    );
  }
  const stamped = probe.lastModified.getTime();

  const nodeSkewMs = skewOutsideBracket(nodeBefore, nodeAfter, stamped);
  const postgresSkewMs = skewOutsideBracket(postgresBefore, postgresAfter, stamped);

  if (Math.abs(nodeSkewMs) > maxSkewMs) {
    throw new Error(
      `the object store's clock is ${Math.round(nodeSkewMs / 1000)}s from this host's, beyond the ${Math.round(maxSkewMs / 1000)}s budget that makes object ages comparable with this host's clock; refusing to reclaim anything`,
    );
  }
  if (Math.abs(postgresSkewMs) > maxSkewMs) {
    throw new Error(
      `the object store's clock is ${Math.round(postgresSkewMs / 1000)}s from Postgres's, beyond the ${Math.round(maxSkewMs / 1000)}s budget that makes object ages comparable with transaction start times; refusing to reclaim anything`,
    );
  }
  return { nodeSkewMs, postgresSkewMs };
}
