/**
 * A counting semaphore for in-process work, with waiters queued in arrival
 * order.
 *
 * Waiters **queue rather than fail**. That is the whole point of the shape:
 * the first user of this is the HEIC decode (see
 * `HEIC_DECODE_CONCURRENCY` in `src/lib/images/decode.ts`), where a queued
 * upload is merely slow and a refused one loses the user's photo.
 *
 * The scope is one Node process, which is the right scope for the thing it
 * bounds — child processes and their resident memory are charged to the
 * process that spawned them. It is not, and cannot be, a cap across the web
 * process and the worker process together; see the note at
 * `HEIC_DECODE_CONCURRENCY`.
 */
export type Semaphore = {
  /**
   * Runs `task` once a slot is free, releasing the slot whether it resolves
   * or rejects, and returning (or re-throwing) exactly what it did.
   */
  run<T>(task: () => Promise<T>): Promise<T>;
  /** Tasks currently holding a slot. For tests and diagnostics. */
  readonly active: number;
  /** Tasks waiting for a slot. For tests and diagnostics. */
  readonly waiting: number;
};

export function createSemaphore(limit: number): Semaphore {
  if (!Number.isInteger(limit) || limit < 1) {
    // A programmer error, not an expected failure: there is no sensible
    // runtime behaviour for a limit of 0 (every caller waits forever).
    throw new Error(`Semaphore limit must be a positive integer, got ${limit}`);
  }

  let active = 0;
  const waiters: (() => void)[] = [];

  /**
   * Hands the slot to the longest-waiting caller if there is one, and only
   * decrements otherwise.
   *
   * The hand-off has to be a transfer rather than "decrement, then wake
   * someone": a woken waiter resumes in a later microtask, so between the
   * decrement and its resumption a fresh caller would see a free slot, take
   * it, and the woken waiter would then push `active` past `limit`. Keeping
   * the count unchanged across a hand-off closes that window, which is why
   * a waiter does not increment `active` when it resumes — it already owns
   * the slot it was handed.
   */
  function release(): void {
    const next = waiters.shift();
    if (next) {
      next();
      return;
    }
    active -= 1;
  }

  return {
    get active() {
      return active;
    },
    get waiting() {
      return waiters.length;
    },
    async run<T>(task: () => Promise<T>): Promise<T> {
      if (active >= limit) {
        await new Promise<void>((resolve) => waiters.push(resolve));
      } else {
        active += 1;
      }
      try {
        return await task();
      } finally {
        release();
      }
    },
  };
}
