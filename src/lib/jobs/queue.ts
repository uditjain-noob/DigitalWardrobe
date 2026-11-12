import { PgBoss, type Queue } from "pg-boss";

import { env } from "../../env";

/** The queue that renders a captured photo's `display` and `thumb` versions. */
export const PROCESS_PHOTO_QUEUE = "process-photo";

/** What every connection this module opens calls itself to Postgres. */
export const JOB_QUEUE_APPLICATION_NAME = "wardrobe-jobs";

/** The queue that re-enqueues photos left `pending` (see `sweep.ts`). */
export const STRANDED_SWEEP_QUEUE = "photo-stranded-sweep";

/** The queue that reclaims photo objects with no row (see `sweep.ts`). */
export const ORPHAN_SWEEP_QUEUE = "photo-orphan-sweep";

/**
 * The job payload. Just the photo id: everything else the handler needs —
 * the owner, the key prefix, the master's size — is read from the `photos`
 * row, so a stale job can never carry a stale `userId` and write renditions
 * under the wrong prefix.
 */
export type ProcessPhotoJob = { photoId: string };

/**
 * `process-photo`'s retry and expiry policy.
 *
 * - **3 retries with exponential backoff** (the plan's Step 4). The failures
 *   worth retrying are transient: an object-store blip between the two puts,
 *   a database restart between the renders and the row update. A permanently
 *   unrenderable master (a truncated upload that got past `decodeUpload`'s
 *   small validation decode) fails all four attempts and ends `failed`, which
 *   is a state the app renders (FR-4.8).
 * - **`retryDelay: 2`** rather than pg-boss's `retryBackoff` default of 1, so
 *   the four attempts land at roughly 0 s, 2-4 s, 4-8 s and 8-16 s: long
 *   enough for a container restart, short enough that a user watching the
 *   item appear is not left looking at a spinner.
 * - **`expireInSeconds: 120`** against pg-boss's default of 900. This is what
 *   recovers a worker that was *killed mid-job*: the job sits `active` until
 *   it expires, and then pg-boss retries it. A whole job on a 2560x1920
 *   master is 61-63 ms measured, so two minutes is ~2000x the real cost and
 *   still bounds
 *   that recovery to minutes rather than a quarter of an hour. It is a second
 *   line of defence under `requeueStrandedPhotos`, not a substitute for it:
 *   expiry only helps a job that still exists, and the stranded sweep is what
 *   covers an enqueue that never happened at all.
 */
const PROCESS_PHOTO_QUEUE_OPTIONS: Omit<Queue, "name"> = {
  retryLimit: 3,
  retryBackoff: true,
  retryDelay: 2,
  expireInSeconds: 120,
};

/**
 * The sweeps' policy. One retry, and `expireInSeconds` is generous because
 * the orphan sweep lists an entire bucket prefix.
 *
 * **"Re-run by its own schedule a few minutes later anyway" is true of one
 * of the two sweeps sharing this policy and not the other** — an earlier
 * version of this comment said it of both. `STRANDED_SWEEP_CRON`
 * (`worker/index.ts`) runs every five minutes, so the stranded sweep's next
 * attempt really is minutes away. `ORPHAN_SWEEP_CRON` is once a day, so
 * after this one retry at `retryDelay: 60`, a failed orphan-sweep pass's
 * next attempt is roughly 24 hours away, not minutes. The task-11 re-review
 * found this mattered concretely: the fail-closed check in `sweep.ts` can
 * refuse on a harmless ~6 ms backend-startup race, and for the orphan sweep
 * that refusal's cost is a day-long gap in reclaiming, not a five-minute
 * one.
 */
const SWEEP_QUEUE_OPTIONS: Omit<Queue, "name"> = {
  retryLimit: 1,
  retryDelay: 60,
  expireInSeconds: 600,
};

/**
 * The queues this app owns, and the configuration each is created *and kept*
 * with. `createQueue` is `ON CONFLICT DO NOTHING` in pg-boss's own SQL, so a
 * queue that already exists keeps whatever options it was first created with
 * — which would silently pin a development database (or a production one
 * upgraded from an earlier release) to the old retry policy. The matching
 * `updateQueue` below is what makes this list authoritative.
 */
const QUEUES: { name: string; options: Omit<Queue, "name"> }[] = [
  { name: PROCESS_PHOTO_QUEUE, options: PROCESS_PHOTO_QUEUE_OPTIONS },
  { name: STRANDED_SWEEP_QUEUE, options: SWEEP_QUEUE_OPTIONS },
  { name: ORPHAN_SWEEP_QUEUE, options: SWEEP_QUEUE_OPTIONS },
];

/**
 * The one pg-boss instance per process, and the promise that is starting it.
 *
 * Shared between the producer (`enqueueProcessPhoto`, called from the upload
 * request) and the worker, because both processes need exactly the same
 * instance semantics and because the sweeps run *in* the worker and enqueue
 * through this same function. The promise is cached rather than the instance
 * so that two concurrent uploads in a cold process cannot each start pg-boss
 * — which would run its migrations twice and leave one instance unreferenced
 * and polling forever.
 */
let starting: Promise<PgBoss> | null = null;

/**
 * The started pg-boss instance for this process, starting it on first use.
 *
 * It runs with supervision and scheduling on in *every* process, including
 * the web one. That is pg-boss's designed shape — maintenance and the cron
 * timekeeper both take an advisory lock, so N instances do not do N times the
 * work — and the alternative (a producer-only configuration) would mean two
 * instances inside the worker process, since the sweeps enqueue through here.
 *
 * Its own small pool, not the app's `db` pool: the app's has
 * `connectionTimeoutMillis` set to 5 s and 10 slots shared with the upload
 * path, so letting pg-boss's polling compete for them would turn a queue
 * detail into a failed upload.
 */
export async function getJobQueue(): Promise<PgBoss> {
  if (starting) {
    return starting;
  }
  starting = (async () => {
    const boss = new PgBoss({
      connectionString: env.DATABASE_URL,
      // Names every backend this instance opens, in `pg_stat_activity` and in
      // Postgres's own logs. pg-boss would otherwise pick `pgboss:<uuid>`,
      // which is harder to recognise next to the app's own unnamed pool; this
      // is also what lets the test suite prove that `stopJobQueue` closes
      // every connection it opened rather than merely resolving.
      application_name: JOB_QUEUE_APPLICATION_NAME,
      // Five, against pg-boss's default of ten. The worker needs one slot per
      // concurrent job (four) plus maintenance; the web process needs one for
      // `send`. Both sit on the same 2-4 GB host as Postgres itself
      // (NFR-1.5), where every idle backend is ~2-5 MB of resident memory and
      // the app's own pool already asks for ten.
      max: 5,
    });
    // There is no logger in this project yet (NFR-4.4 will shape what one may
    // print), and these are `EventEmitter` events: with no listener an
    // `error` event throws, which for an asynchronous event means an uncaught
    // exception and process death — the same hazard `src/db/index.ts`
    // documents for pg's own client errors. A job handler's failures do not
    // arrive here (pg-boss records those on the job), so what is swallowed is
    // pg-boss's internal maintenance noise, which must not be able to kill a
    // web request. When there is a logger, this is the place to log at warn.
    boss.on("error", () => {});
    boss.on("warning", () => {});
    await boss.start();
    for (const { name, options } of QUEUES) {
      await boss.createQueue(name, options);
      await boss.updateQueue(name, options);
    }
    return boss;
  })();
  try {
    return await starting;
  } catch (error) {
    // A failed start must not be cached: `createItemFromPhoto` treats a
    // failed enqueue as non-fatal and the stranded sweep will re-enqueue
    // later, but the *next* call has to be allowed to try starting again
    // rather than inheriting a permanently rejected promise.
    starting = null;
    throw error;
  }
}

/**
 * Enqueues the rendering of `photoId`'s display and thumb versions.
 *
 * Called last in `createItemFromPhoto`, after the rows are committed and the
 * master is stored, and its failure there is deliberately non-fatal: see that
 * function's closing comment, and `requeueStrandedPhotos` for what then
 * recovers the photo.
 *
 * Not enqueued inside the creating transaction, which was the other option
 * the plan offered. See the note at the end of this file.
 */
export async function enqueueProcessPhoto(photoId: string): Promise<void> {
  const boss = await getJobQueue();
  const payload: ProcessPhotoJob = { photoId };
  await boss.send(PROCESS_PHOTO_QUEUE, payload);
}

/**
 * Stops this process's pg-boss instance and closes its pool.
 *
 * `graceful` lets a job in flight finish, which for `processPhoto` means the
 * row reaches `ready` instead of being left `pending` for the sweep. Resets
 * the cached promise so a later call can start a fresh instance — which is
 * what lets the test suite start and stop the worker repeatedly without
 * leaking either connections or a half-stopped instance.
 */
export async function stopJobQueue(): Promise<void> {
  if (!starting) {
    return;
  }
  const pending = starting;
  starting = null;
  const boss = await pending.catch(() => null);
  await boss?.stop({ close: true, graceful: true });
}

// ---------------------------------------------------------------------------
// Why the enqueue is not inside `createItemFromPhoto`'s transaction.
//
// The plan offered a transactional outbox as option 1: pg-boss lives in this
// same Postgres, so `send()` on the creating transaction's connection would
// make "the rows exist" and "the job exists" one atomic fact, and nothing
// would need reconciling. pg-boss 12 even supports it directly — `send`
// takes a `db` option, and `fromDrizzle` adapts a Drizzle transaction to it —
// so this was a live option, not a theoretical one.
//
// It is not taken, for the reason the plan's own caveat gives and one more:
//
//  1. It converts a findable problem into an unfindable one. Any pg-boss
//     failure inside the callback rolls the rows back *after* the master is
//     stored, and such an error carries no Postgres SQLSTATE, so
//     `rollbackEvidence()` reads it as ambiguous and keeps the object (case 5
//     in that function's enumeration). A stranded `pending` row is visible to
//     a `photos` query; an orphaned object is findable only by diffing a
//     bucket prefix. Teaching `rollbackEvidence` that "our own code threw"
//     is positive evidence of rollback would work, but it widens the
//     authorisation for a delete that Task 10 nearly lost a photograph to.
//  2. It fixes strictly less. A transaction cannot help with a worker that
//     died after dequeue and before the row update, or with a job pg-boss
//     accepted and then lost to a dropped partition. Those are the same
//     `pending` row, and only a sweep recovers them.
//
// So `requeueStrandedPhotos` is the single mechanism, and the enqueue stays
// where it is: last, outside the transaction, non-fatal.
// ---------------------------------------------------------------------------
