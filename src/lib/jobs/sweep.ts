import { and, asc, eq, lt, sql } from "drizzle-orm";

import { db } from "../../db";
import { photos } from "../../db/schema";
import { getObjectStore } from "../storage";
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
 */
const ORPHAN_MIN_AGE_MS = 24 * 60 * 60_000;

/**
 * How long after an object is written its creating transaction may still be
 * expected to begin.
 *
 * `createItemFromPhoto` writes the object and *then* opens the transaction
 * (step 6 then step 7), so the transaction's `xact_start` is always later
 * than the object's `LastModified` — by the put's response latency plus a
 * connection acquisition, which `src/db/index.ts` bounds at 5 s. 60 s is 12x
 * that, and it also absorbs clock skew between the storage server (which
 * stamps `LastModified`) and Postgres (which stamps `xact_start`): measured
 * locally, Garage's clock ran 78 ms ahead of this host's.
 */
const PUT_TO_BEGIN_MARGIN_MS = 60_000;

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
 * The filter is `usename = current_user`: those rows always show
 * `xact_start`, whereas a non-superuser role sees NULL for *other* roles'
 * backends (measured — and a NULL is indistinguishable from "this session is
 * not in a transaction", which would turn the guard into a silent no-op under
 * a least-privilege role). The app, the worker and this sweep all connect
 * with the same `DATABASE_URL`, and `createItemFromPhoto` is the only writer
 * of `photos`, so every transaction that could insert a row is in scope. A
 * row inserted by hand from `psql` as another role would not be — worth
 * knowing, not worth defending against, since the sweep's other condition
 * still requires that object to be a day old.
 */
export async function reclaimOrphanedPhotoObjects(
  options: OrphanSweepOptions = {},
): Promise<string[]> {
  const minAgeMs = options.minAgeMs ?? ORPHAN_MIN_AGE_MS;
  const marginMs = options.putToBeginMarginMs ?? PUT_TO_BEGIN_MARGIN_MS;
  const store = getObjectStore();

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
 * milliseconds, or `null` if no session of this role has one open.
 *
 * `state <> 'idle'` is not used as the test — a session can hold a
 * transaction open while idle (`idle in transaction`), which is precisely the
 * dangerous case — so the test is `xact_start is not null`, which is set for
 * exactly as long as a transaction is open.
 *
 * `pg_backend_pid()` is excluded because this very query is inside one. The
 * sweep itself is not a writer of `photos`, so counting it would only make
 * the guard refuse to act on every object younger than the sweep's own
 * statement — i.e. permanently, since the cutoff moves with it.
 *
 * Epoch milliseconds rather than the timestamp itself, because of something
 * the tests caught: Drizzle's `db.execute` does **not** hand back a `Date`
 * for a `timestamptz`. It installs its own type parsers, so this column
 * arrives as Postgres's raw text — measured, `'2026-11-12 12:16:04.787248+00'`
 * — which is not ISO-8601 and whose parsing by `new Date()` is
 * implementation-defined. `extract(epoch from ...)` sidesteps the question
 * entirely; it arrives as a numeric string, which `Number` reads exactly.
 *
 * An unreadable value throws rather than being treated as "nothing is open".
 * That fails the sweep closed: nothing is deleted, the job is recorded failed,
 * and the next scheduled pass tries again — which is the right direction for
 * a function whose other outcome is deleting photographs.
 */
async function oldestOpenTransactionStart(): Promise<number | null> {
  const { rows } = await db.execute<{ oldest_ms: string | number | null }>(sql`
    select extract(epoch from min(xact_start)) * 1000 as oldest_ms
    from pg_stat_activity
    where datname = current_database()
      and usename = current_user
      and pid <> pg_backend_pid()
      and xact_start is not null
  `);
  const raw = rows[0]?.oldest_ms;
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
