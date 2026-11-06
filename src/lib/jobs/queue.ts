/**
 * The job-queue boundary.
 *
 * Plan 1 Task 11 implements this against pg-boss (same Postgres as the rest
 * of the app, queue name `process-photo`, 3 retries with exponential
 * backoff, concurrency 4) and adds `processPhoto` and the worker
 * entrypoint. It exists already, with its real signature, because Task 10's
 * item creation calls it: the alternative was an inline enqueue in the
 * feature, which would have had to be rewritten rather than filled in.
 *
 * Deliberately not a silent no-op. A stub that resolved would make every
 * upload look fully processed while photos sat `pending` forever, and that
 * is exactly the kind of thing that is noticed three tasks later. Throwing
 * makes the gap visible now and costs nothing: `createItemFromPhoto` treats
 * a failed enqueue as non-fatal (the item, its photo row and the stored
 * original are already consistent and the photo's `pending` status is a
 * state the app renders), so until Task 11 lands an upload still succeeds
 * and simply never renders its versions.
 */
export async function enqueueProcessPhoto(photoId: string): Promise<void> {
  throw new Error(
    `No job queue is configured yet (plan 1 Task 11); cannot enqueue processing for photo ${photoId}`,
  );
}
