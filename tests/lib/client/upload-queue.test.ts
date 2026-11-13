// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import {
  createUploadQueue,
  MAX_FILES_PER_SESSION,
  type QueuedUpload,
  type UploadQueueOptions,
  UPLOAD_QUEUE_STORAGE_KEY,
  UploadRefused,
} from "../../../src/lib/client/upload-queue";

/**
 * The queue is the only part of the capture screen that can lose a
 * photograph, so the resume test runs against the **real** `localStorage`
 * that ships rather than an injected fake, which would have proved only that
 * the fake works. Measured first (jsdom 31, before relying on any of it):
 * `localStorage` is implemented, the document's origin is
 * `http://localhost:3000`, and a value written by one `createUploadQueue` is
 * readable by the next — which is exactly the "reload" that test needs.
 */
function photos(count: number, from = 0): File[] {
  return Array.from(
    { length: count },
    (_, index) =>
      new File([new Uint8Array([0xff, 0xd8, 0xff])], `piece-${from + index}.jpg`, {
        type: "image/jpeg",
      }),
  );
}

/**
 * Lets the queue's own promise chain run to a standstill. A macrotask flushes
 * every pending microtask first, so with `delay` resolved immediately the
 * retry loop drains inside these turns.
 */
async function settle(turns = 6): Promise<void> {
  for (let i = 0; i < turns; i++) {
    await new Promise((resolve) => setTimeout(resolve, 0));
  }
}

/**
 * An `upload` that does not finish until this test says so.
 *
 * This is the whole reason the concurrency assertion can fail: an `upload`
 * that resolves on its own never has two calls alive at the same instant, so
 * `maxInFlight` would read 1 no matter what the queue did, and a broken
 * concurrency limit would pass. Here nothing resolves until `finish` is
 * called, so the number of simultaneously live calls *is* the queue's
 * concurrency.
 */
function heldUploads() {
  const live: { file: File; settle: (error?: unknown) => void }[] = [];
  const started: string[] = [];
  let inFlight = 0;
  let maxInFlight = 0;

  const upload = (file: File): Promise<void> => {
    started.push(file.name);
    inFlight++;
    maxInFlight = Math.max(maxInFlight, inFlight);
    return new Promise<void>((resolve, reject) => {
      live.push({
        file,
        settle: (error?: unknown) => {
          inFlight--;
          if (error === undefined) resolve();
          else reject(error);
        },
      });
    });
  };

  return {
    upload,
    started: () => [...started],
    inFlight: () => inFlight,
    maxInFlight: () => maxInFlight,
    /** Finishes the oldest live call. */
    finishOne(error?: unknown): void {
      const next = live.shift();
      if (!next) throw new Error("no upload is in flight");
      next.settle(error);
    },
    /** Finishes every call currently live. */
    finishAll(error?: unknown): void {
      for (const call of live.splice(0)) call.settle(error);
    },
  };
}

/**
 * `delay` injected so a backoff costs no wall-clock time, and `storage`
 * switched off so these queues neither read nor write the shared store.
 *
 * The second half was not a tidiness choice: the first run of the retry test
 * below built a second queue in the same test and it *restored the first
 * one's persisted entries*, so an assertion about a fresh queue read a
 * resumed one instead. Two queues over one browser origin really do share a
 * key, which is why the resume test below is the only one that uses the real
 * store.
 */
const isolated: Pick<UploadQueueOptions, "delay" | "storage"> = {
  delay: () => Promise.resolve(),
  storage: null,
};

function states(items: QueuedUpload[]): string[] {
  return items.map((item) => item.state);
}

function withState(items: QueuedUpload[], state: QueuedUpload["state"]) {
  return items.filter((item) => item.state === state);
}

beforeEach(() => {
  localStorage.clear();
});

afterEach(() => {
  localStorage.clear();
});

describe("createUploadQueue", () => {
  // FR-2.3: "up to 100 photos in one go".
  it("accepts up to 100 files in one session", () => {
    const held = heldUploads();
    const q = createUploadQueue({
      concurrency: 3,
      maxAttempts: 3,
      upload: held.upload,
      ...isolated,
    });

    q.add(photos(MAX_FILES_PER_SESSION));

    expect(MAX_FILES_PER_SESSION).toBe(100);
    expect(q.items()).toHaveLength(100);
    expect(q.notice()).toBeNull();
    // Only `concurrency` of them are doing anything; the rest wait their turn.
    expect(held.started()).toHaveLength(3);
  });

  it("refuses files beyond 100 and says so", () => {
    const held = heldUploads();
    const q = createUploadQueue({
      concurrency: 3,
      maxAttempts: 3,
      upload: held.upload,
      ...isolated,
    });

    q.add(photos(97));
    q.add(photos(6, 97));

    // The first 100 are in; the overflow is refused rather than silently
    // dropped or silently truncating the session.
    expect(q.items()).toHaveLength(100);
    expect(q.items().at(-1)?.fileName).toBe("piece-99.jpg");
    const notice = q.notice();
    // NFR-5.8, and the design doc's "count what is at stake": the message
    // names the number that did not make it, not "too many files".
    expect(notice).toMatch(/100/);
    expect(notice).toMatch(/\b3\b/);
    expect(notice).not.toMatch(/error|invalid|fail/i);
    // The refused files are nowhere in the list under any state — a refusal
    // that enqueued them as `failed` would be a different, worse thing.
    expect(q.items().some((item) => item.fileName === "piece-100.jpg")).toBe(
      false,
    );
  });

  it("uploads with the given concurrency, not all at once", async () => {
    const held = heldUploads();
    const q = createUploadQueue({
      concurrency: 3,
      maxAttempts: 1,
      upload: held.upload,
      ...isolated,
    });

    q.add(photos(9));
    await settle();

    // Three calls alive at the same instant, not nine.
    expect(held.inFlight()).toBe(3);
    expect(held.maxInFlight()).toBe(3);
    expect(withState(q.items(), "uploading")).toHaveLength(3);
    expect(withState(q.items(), "waiting")).toHaveLength(6);

    // A slot opens only when one finishes, and exactly one more starts.
    held.finishOne();
    await settle();
    expect(held.started()).toHaveLength(4);
    expect(held.inFlight()).toBe(3);

    while (held.inFlight() > 0) {
      held.finishAll();
      await settle();
    }

    expect(held.started()).toHaveLength(9);
    expect(held.maxInFlight()).toBe(3);
    expect(withState(q.items(), "done")).toHaveLength(9);
  });

  it("reports per-file state as each finishes", async () => {
    const held = heldUploads();
    let notifications = 0;
    const q = createUploadQueue({
      concurrency: 2,
      maxAttempts: 1,
      upload: held.upload,
      ...isolated,
    });
    const unsubscribe = q.subscribe(() => {
      notifications++;
    });

    q.add(photos(3));
    await settle();
    expect(notifications).toBeGreaterThan(0);
    expect(states(q.items())).toEqual(["uploading", "uploading", "waiting"]);

    held.finishOne();
    await settle();
    expect(states(q.items())).toEqual(["done", "uploading", "uploading"]);

    const beforeTheRest = notifications;
    held.finishAll();
    await settle();
    expect(states(q.items())).toEqual(["done", "done", "done"]);
    // Each finish is observable, which is what makes the screen update
    // per photo rather than at the end of the session (FR-2.3).
    expect(notifications).toBeGreaterThan(beforeTheRest);

    unsubscribe();
    const afterUnsubscribe = notifications;
    q.add(photos(1, 3));
    await settle();
    expect(notifications).toBe(afterUnsubscribe);
  });

  it("retries a failed upload up to maxAttempts", async () => {
    const calls: string[] = [];
    const q = createUploadQueue({
      concurrency: 1,
      maxAttempts: 3,
      upload: async (file) => {
        calls.push(file.name);
        throw new Error("the connection dropped");
      },
      ...isolated,
    });

    q.add(photos(1));
    await settle(12);

    const [entry] = q.items();
    expect(calls).toHaveLength(3);
    expect(entry.attempts).toBe(3);
    expect(entry.state).toBe("failed");
    // A thrown `Error` that nobody wrote for a person does not reach the
    // screen (NFR-5.8): the reason is the queue's own sentence, not
    // "the connection dropped" out of some library.
    expect(entry.error).not.toContain("the connection dropped");
    expect(entry.error).toMatch(/check your connection/i);

    // A refusal the server will repeat is not retried: three uploads of the
    // same unreadable 15 MB file cost the user's bandwidth and the account's
    // 200/hour budget to learn the same thing three times.
    const permanent: string[] = [];
    const q2 = createUploadQueue({
      concurrency: 1,
      maxAttempts: 3,
      upload: async (file) => {
        permanent.push(file.name);
        throw new UploadRefused("That file is not a photograph.", {
          retryable: false,
        });
      },
      ...isolated,
    });
    q2.add(photos(1, 50));
    await settle(12);
    expect(permanent).toHaveLength(1);
    expect(q2.items()[0].state).toBe("failed");
    expect(q2.items()[0].error).toMatch(/not a photograph/);
  });

  it("marks a file failed after maxAttempts and keeps the others going", async () => {
    const q = createUploadQueue({
      concurrency: 2,
      maxAttempts: 3,
      upload: async (file) => {
        if (file.name === "piece-2.jpg") throw new Error("the connection dropped");
      },
      ...isolated,
    });

    q.add(photos(5));
    await settle(16);

    expect(withState(q.items(), "done")).toHaveLength(4);
    const failed = withState(q.items(), "failed");
    expect(failed).toHaveLength(1);
    expect(failed[0].fileName).toBe("piece-2.jpg");
    // One photograph failing does not strand the queue behind it.
    expect(withState(q.items(), "waiting")).toHaveLength(0);
    expect(withState(q.items(), "uploading")).toHaveLength(0);
  });

  it("retryFailed re-queues only the failed ones", async () => {
    const calls: string[] = [];
    let refuse = true;
    const q = createUploadQueue({
      concurrency: 2,
      maxAttempts: 2,
      upload: async (file) => {
        calls.push(file.name);
        if (refuse && file.name === "piece-1.jpg") {
          throw new Error("the connection dropped");
        }
      },
      ...isolated,
    });

    q.add(photos(3));
    await settle(16);
    expect(withState(q.items(), "failed")).toHaveLength(1);
    const callsBefore = calls.length;

    refuse = false;
    q.retryFailed();
    await settle(16);

    expect(withState(q.items(), "done")).toHaveLength(3);
    // Exactly one more upload happened: the ones that had already succeeded
    // are not uploaded a second time, which would create duplicate items.
    expect(calls.length).toBe(callsBefore + 1);
    expect(calls.slice(callsBefore)).toEqual(["piece-1.jpg"]);
    // The retried entry's attempt count starts again rather than arriving at
    // its ceiling already spent.
    expect(q.items().find((i) => i.fileName === "piece-1.jpg")?.attempts).toBe(1);
  });

  it("persists queue state so a reload resumes the unfinished files", async () => {
    const held = heldUploads();
    // The one test that uses the real `localStorage` the app ships with.
    const options = {
      concurrency: 1,
      maxAttempts: 1,
      upload: held.upload,
      delay: () => Promise.resolve(),
    };
    const q = createUploadQueue(options);
    q.add(photos(3));
    await settle();
    held.finishOne();
    await settle();
    expect(states(q.items())).toEqual(["done", "uploading", "waiting"]);

    // What is actually on disk: the filenames and their states, and no file
    // bytes — a `File` is not serialisable, and persisting a base64 copy of
    // 100 photographs would blow the 5 MB origin quota on the second one.
    const stored = localStorage.getItem(UPLOAD_QUEUE_STORAGE_KEY);
    expect(stored).toBeTruthy();
    expect(stored).toContain("piece-2.jpg");
    const raw = JSON.parse(stored ?? "null") as { entries: unknown[] };
    expect(raw.entries).toHaveLength(3);
    for (const entry of raw.entries as Record<string, unknown>[]) {
      expect(entry).not.toHaveProperty("file");
    }

    // The reload. A second queue over the same storage is what the browser
    // does on a refresh, and it is where a photograph could quietly go
    // missing.
    const resumedUploads: string[] = [];
    const resumed = createUploadQueue({
      ...options,
      upload: async (file) => {
        resumedUploads.push(file.name);
      },
    });
    await settle();

    expect(resumed.items().map((item) => item.fileName)).toEqual([
      "piece-0.jpg",
      "piece-1.jpg",
      "piece-2.jpg",
    ]);
    // Nothing is pretending to still be in flight, and nothing has silently
    // vanished: the two that did not finish are `failed`, and their reason
    // says the file has to be chosen again. Browsers do not let a page keep
    // a `File` across a reload, and claiming otherwise is the worst outcome
    // this screen can produce.
    expect(states(resumed.items())).toEqual(["done", "failed", "failed"]);
    for (const item of withState(resumed.items(), "failed")) {
      expect(item.error).toMatch(/choose|select/i);
      expect(item.needsReselecting).toBe(true);
    }
    expect(resumed.items()[0].needsReselecting).toBe(false);
    // And a resumed queue does not try to upload a file it does not have.
    expect(resumedUploads).toEqual([]);
    resumed.retryFailed();
    await settle();
    expect(resumedUploads).toEqual([]);
    expect(states(resumed.items())).toEqual(["done", "failed", "failed"]);

    // Clearing the list is what lets the next session start, since a
    // restored entry still counts against the 100.
    resumed.clear();
    expect(resumed.items()).toEqual([]);
    expect(localStorage.getItem(UPLOAD_QUEUE_STORAGE_KEY)).toBeNull();
  });
});
