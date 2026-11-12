import { randomUUID } from "node:crypto";

import { sql } from "drizzle-orm";
import { afterEach, describe, expect, it } from "vitest";

import { db } from "../../../src/db";
import {
  JOB_QUEUE_APPLICATION_NAME,
  PROCESS_PHOTO_QUEUE,
  type ProcessPhotoJob,
  enqueueProcessPhoto,
  getJobQueue,
  stopJobQueue,
} from "../../../src/lib/jobs/queue";

/** Backends this module's pg-boss instance has open, by its application name. */
async function jobQueueBackends(): Promise<number> {
  const { rows } = await db.execute<{ count: number }>(sql`
    select count(*)::int as count
    from pg_stat_activity
    where datname = current_database()
      and application_name = ${JOB_QUEUE_APPLICATION_NAME}
  `);
  return rows[0].count;
}

async function eventually(
  check: () => Promise<boolean>,
  timeoutMs = 10_000,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    if (await check()) {
      return;
    }
    if (Date.now() >= deadline) {
      throw new Error(`condition never held within ${timeoutMs}ms`);
    }
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
}

describe("the job queue's lifecycle", () => {
  afterEach(async () => {
    await stopJobQueue();
  });

  it("opens its own connections on start and closes all of them on stop", async () => {
    // The property the whole test suite depends on, and the reason this is
    // asserted on a *named* application rather than on a backend count: the
    // app's own pool is open throughout, so a plain count cannot tell a
    // leaked pg-boss connection from an ordinary one. A pg-boss instance that
    // is never stopped keeps polling Postgres forever — in a test run that
    // means a process that will not exit, and in production a rolling deploy
    // that leaves the old worker competing with the new one.
    expect(await jobQueueBackends()).toBe(0);

    await getJobQueue();
    expect(await jobQueueBackends()).toBeGreaterThan(0);

    await stopJobQueue();
    // Polled rather than read once: the client sends Terminate and returns,
    // so the backend's own exit is a moment behind. A connection that really
    // leaked never goes away, so the deadline distinguishes the two.
    await eventually(async () => (await jobQueueBackends()) === 0);
  }, 30_000);

  it("can be started again after being stopped", async () => {
    // `stopJobQueue` clears the cached start promise. Without that a stopped
    // queue would stay stopped for the life of the process and every later
    // `enqueueProcessPhoto` would reject against a dead instance — which is
    // exactly what a worker restart inside a long-lived process looks like.
    await getJobQueue();
    await stopJobQueue();

    const boss = await getJobQueue();
    expect(await boss.getQueue(PROCESS_PHOTO_QUEUE)).not.toBeNull();
    await enqueueProcessPhoto(randomUUID());
  }, 30_000);

  it("stopping a queue that was never started is a no-op", async () => {
    await expect(stopJobQueue()).resolves.toBeUndefined();
    expect(await jobQueueBackends()).toBe(0);
  });

  it("configures process-photo with three retries, backoff, and a bounded claim", async () => {
    // The plan's Step 4, pinned as behaviour rather than as a literal in the
    // source. `expireInSeconds` is the one that is not in the plan: it is
    // what retries a job whose worker was killed mid-render, and pg-boss's
    // default of 900 would make that recovery a quarter of an hour.
    const boss = await getJobQueue();
    const queue = await boss.getQueue(PROCESS_PHOTO_QUEUE);

    expect(queue?.retryLimit).toBe(3);
    expect(queue?.retryBackoff).toBe(true);
    expect(queue?.retryDelay).toBe(2);
    expect(queue?.expireInSeconds).toBe(120);
  }, 30_000);

  it("reconciles the options of a queue that already exists", async () => {
    // pg-boss's own `create_queue` is `ON CONFLICT DO NOTHING`, so a queue
    // created by an earlier release keeps that release's retry policy
    // forever and `createQueue` reports success while changing nothing. This
    // is the test for the `updateQueue` that follows it: it stands in for
    // "this database has seen an older version of this app".
    const boss = await getJobQueue();
    await boss.updateQueue(PROCESS_PHOTO_QUEUE, { retryLimit: 99 });
    expect((await boss.getQueue(PROCESS_PHOTO_QUEUE))?.retryLimit).toBe(99);

    await stopJobQueue();
    const restarted = await getJobQueue();

    expect((await restarted.getQueue(PROCESS_PHOTO_QUEUE))?.retryLimit).toBe(3);
  }, 30_000);

  it("enqueues the photo id, and nothing else, onto process-photo", async () => {
    const boss = await getJobQueue();
    await boss.deleteAllJobs(PROCESS_PHOTO_QUEUE);
    const photoId = randomUUID();

    await enqueueProcessPhoto(photoId);

    // Read back through pg-boss's own fetch, so this asserts what a worker
    // would actually receive. The payload is deliberately only the id: the
    // handler reads the owner from the row, so a stale job can never carry a
    // stale `userId` and write renditions under the wrong prefix.
    const jobs = await boss.fetch<ProcessPhotoJob>(PROCESS_PHOTO_QUEUE);
    expect(jobs).toHaveLength(1);
    expect(jobs[0].data).toEqual({ photoId });
    await boss.complete(PROCESS_PHOTO_QUEUE, jobs[0].id);
  }, 30_000);
});
