import { pathToFileURL } from "node:url";

import type { Job } from "pg-boss";

import { processPhoto } from "../src/lib/jobs/handlers/process-photo";
import {
  ORPHAN_SWEEP_QUEUE,
  PROCESS_PHOTO_QUEUE,
  STRANDED_SWEEP_QUEUE,
  type ProcessPhotoJob,
  getJobQueue,
  stopJobQueue,
} from "../src/lib/jobs/queue";
import {
  reclaimOrphanedPhotoObjects,
  requeueStrandedPhotos,
} from "../src/lib/jobs/sweep";

/**
 * How many photos this process renders at once (the plan's Step 4).
 *
 * Four is safe only because the HEIC conversion stays in the web process.
 * The worker renders the *stored master*, which is always JPEG, so it spawns
 * no decode children and runs only sharp in-process: measured on the largest
 * master this app stores (2560x1920, from `large-15mb.jpg`), one whole job —
 * the header measure plus both renders — is 61-63 ms at a 162 MiB process
 * peak, which is NFR-1.5's "no unusual memory" with room to spare at four.
 *
 * If the HEIC conversion is ever moved here — see this task's report for the
 * measured case for doing so — this number has to be reconsidered *together
 * with* `HEIC_DECODE_CONCURRENCY` in
 * `src/lib/images/decode.ts`, because that limit is per process and four
 * concurrent conversions at 49.8 MP measured 3,109 MiB of combined child RSS,
 * which does not fit the 4 GB host with Postgres co-resident.
 */
const PROCESS_PHOTO_CONCURRENCY = 4;

/**
 * Every five minutes. The stranded sweep is one query over `photos` filtered
 * by `status` and `created_at`, and it enqueues nothing in the normal case,
 * so the interval is chosen for recovery latency rather than cost: with
 * `STRANDED_AFTER_MS` at ten minutes, a photo the queue lost is rendered
 * within fifteen.
 *
 * It is **not** an indexed query, which an earlier version of this comment
 * claimed: `photos` carries no index but its primary key (verified against
 * the live schema — `Indexes: "photos_pkey" PRIMARY KEY, btree (id)` — and
 * against every migration), so this plans as a sequential scan plus a sort.
 * Harmless at one query per five minutes against this app's row count, and
 * the index pass is Task 13's to make deliberately rather than as a side
 * effect of this comment.
 */
const STRANDED_SWEEP_CRON = "*/5 * * * *";

/**
 * Once a day, at an arbitrary off-the-hour minute so it does not coincide
 * with every other cron on the host. The orphan sweep lists a whole bucket
 * prefix, and what it reclaims is an object that has already sat there for
 * 24 hours, so there is nothing to gain from running it often.
 */
const ORPHAN_SWEEP_CRON = "17 4 * * *";

/** Set once `startWorker` has registered handlers in this process. */
let started = false;

/**
 * Starts this process's pg-boss instance and registers every handler it
 * works.
 *
 * The worker is the same image as the web app with a different entrypoint
 * (NFR-1.5), so everything it needs is already in `src/` — this file is
 * wiring and nothing else, which is also what lets the tests exercise the
 * real registration rather than a copy of it.
 */
export async function startWorker(): Promise<void> {
  if (started) {
    return;
  }
  started = true;

  const boss = await getJobQueue();

  await boss.work<ProcessPhotoJob>(
    PROCESS_PHOTO_QUEUE,
    { batchSize: 1, localConcurrency: PROCESS_PHOTO_CONCURRENCY },
    async (jobs: Job<ProcessPhotoJob>[]) => {
      // `batchSize: 1` plus `localConcurrency`, rather than a batch handler:
      // four independent workers each settling one job is what makes one
      // photo's failure cost one retry, where a batch of four would fail and
      // retry all four together.
      for (const job of jobs) {
        await processPhoto(job.data.photoId);
      }
    },
  );

  // The two sweeps run as jobs rather than as timers in this process, so
  // that pg-boss's own cron coordination decides when they run: two worker
  // containers would otherwise each sweep on their own clock.
  await boss.work(STRANDED_SWEEP_QUEUE, async () => {
    await requeueStrandedPhotos();
  });
  await boss.schedule(STRANDED_SWEEP_QUEUE, STRANDED_SWEEP_CRON);

  await boss.work(ORPHAN_SWEEP_QUEUE, async () => {
    await reclaimOrphanedPhotoObjects();
  });
  await boss.schedule(ORPHAN_SWEEP_QUEUE, ORPHAN_SWEEP_CRON);
}

/**
 * Stops the worker: lets a render in flight finish, then closes the pool.
 *
 * Graceful matters here specifically because of what a killed job costs: the
 * row stays `pending` until its 120 s claim expires or the sweep finds it, so
 * a rolling deploy that waits a moment produces no stranded photos at all.
 */
export async function stopWorker(): Promise<void> {
  started = false;
  await stopJobQueue();
}

/**
 * True when this module is the process entrypoint — `npm run worker` — as
 * opposed to being imported (by the test suite, say). Without the guard, a
 * test that imports `startWorker` would start a worker just by loading the
 * module.
 */
function isEntrypoint(): boolean {
  const entry = process.argv[1];
  return entry !== undefined && import.meta.url === pathToFileURL(entry).href;
}

if (isEntrypoint()) {
  for (const signal of ["SIGINT", "SIGTERM"] as const) {
    process.once(signal, () => {
      void stopWorker().then(
        () => process.exit(0),
        () => process.exit(1),
      );
    });
  }
  await startWorker();
}
