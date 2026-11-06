import { describe, expect, it } from "vitest";

import { createSemaphore } from "../../../src/lib/concurrency/semaphore";

/**
 * A deferred promise, so each task below finishes exactly when the test says
 * it does — the only way to assert on how many tasks are *in flight* without
 * leaning on timers.
 */
function deferred(): { promise: Promise<void>; resolve: () => void; reject: (e: unknown) => void } {
  let resolve!: () => void;
  let reject!: (e: unknown) => void;
  const promise = new Promise<void>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

// Unit tests for the limiter itself. They are not a substitute for the
// end-to-end assertion in `decode.test.ts` ("never runs more than ... heic
// child processes at once"), which watches real child processes; they cover
// the properties that end-to-end test cannot see — FIFO order, and that a
// rejected task still hands its slot on.
describe("createSemaphore", () => {
  it("never lets more than `limit` tasks run at once", async () => {
    const semaphore = createSemaphore(2);
    const gates = Array.from({ length: 6 }, () => deferred());
    let running = 0;
    let peak = 0;

    const runs = gates.map((gate) =>
      semaphore.run(async () => {
        running += 1;
        peak = Math.max(peak, running);
        await gate.promise;
        running -= 1;
      }),
    );

    // Nothing has been released yet, so exactly `limit` tasks may have begun.
    await Promise.resolve();
    expect(running).toBe(2);

    for (const gate of gates) {
      gate.resolve();
      // One microtask turn per release is not enough: the waiter resumes,
      // runs, and only then awaits. Draining the queue is what makes the
      // `peak` assertion meaningful.
      await new Promise((r) => setTimeout(r, 0));
    }

    await Promise.all(runs);
    expect(peak).toBe(2);
    expect(running).toBe(0);
  });

  it("queues waiters rather than failing them, in arrival order", async () => {
    const semaphore = createSemaphore(1);
    const gates = Array.from({ length: 4 }, () => deferred());
    const started: number[] = [];

    const runs = gates.map((gate, index) =>
      semaphore.run(async () => {
        started.push(index);
        await gate.promise;
      }),
    );

    for (const gate of gates) {
      gate.resolve();
      await new Promise((r) => setTimeout(r, 0));
    }
    const settled = await Promise.allSettled(runs);

    // Queueing, not failing: a slow upload is acceptable, a refused one
    // loses the user's photo.
    expect(settled.every((r) => r.status === "fulfilled")).toBe(true);
    expect(started).toEqual([0, 1, 2, 3]);
  });

  it("releases the slot when a task rejects, and propagates the rejection", async () => {
    const semaphore = createSemaphore(1);
    const first = deferred();
    const second = deferred();

    const failing = semaphore.run(() => first.promise);
    let secondStarted = false;
    const following = semaphore.run(async () => {
      secondStarted = true;
      await second.promise;
      return "done";
    });

    first.reject(new Error("boom"));
    await expect(failing).rejects.toThrow("boom");
    await new Promise((r) => setTimeout(r, 0));

    // A leaked slot here would be permanent: the HEIC path would seize up
    // after `limit` failed decodes, which is every decode of a damaged file.
    expect(secondStarted).toBe(true);
    second.resolve();
    await expect(following).resolves.toBe("done");
  });

  it("returns each task's own value", async () => {
    const semaphore = createSemaphore(2);
    const values = await Promise.all(
      [1, 2, 3, 4, 5].map((n) => semaphore.run(async () => n * 2)),
    );
    expect(values).toEqual([2, 4, 6, 8, 10]);
  });

  it("rejects a nonsensical limit as a programmer error", () => {
    expect(() => createSemaphore(0)).toThrow();
    expect(() => createSemaphore(-1)).toThrow();
    expect(() => createSemaphore(1.5)).toThrow();
  });
});
