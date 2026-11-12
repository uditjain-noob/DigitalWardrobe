import { afterAll, describe, expect, it, vi } from "vitest";

import {
  PartialDeleteFailure,
  S3ObjectStore,
  getObjectStore,
  photoKey,
} from "../../../src/lib/storage";

// Integration test against the Garage service from docker-compose.yml (an
// S3-compatible, locally-run stand-in for Cloudflare R2 — see that file's
// header comment for why Garage rather than MinIO). No mocking: every
// assertion here is a real HTTP round trip to a real object store.
describe("S3ObjectStore", () => {
  const store = getObjectStore();

  // Every key any test below writes, so a single `afterAll` can clean up
  // the shared bucket regardless of which assertions passed or failed —
  // this suite's own `delete` is what keeps repeated runs from
  // accumulating stray objects in the (persistent, volume-backed) bucket.
  const allKeys: string[] = [];
  function trackedKey(userId: string, photoId: string): string {
    const key = photoKey(userId, photoId, "original");
    allKeys.push(key);
    return key;
  }

  afterAll(async () => {
    await store.delete(allKeys);
  });

  it("puts an object and returns a signed url that fetches it back", async () => {
    const key = trackedKey("put-user", "p1");
    const buf = Buffer.from("test-image-bytes-put");

    await store.put(key, buf, "image/jpeg");
    const url = await store.signedGetUrl(key, 60);
    const res = await fetch(url);

    expect(res.status).toBe(200);
    expect(Buffer.from(await res.arrayBuffer())).toEqual(buf);
  });

  it("an unsigned url for the same key is refused", async () => {
    const key = trackedKey("unsigned-user", "p1");
    const buf = Buffer.from("test-image-bytes-unsigned");
    await store.put(key, buf, "image/jpeg");

    const url = await store.signedGetUrl(key, 60);
    const signed = new URL(url);
    const plainUrl = `${signed.origin}${signed.pathname}`;

    // Signing enforcement — not just "the request failed somehow" — was the
    // deciding criterion for choosing Garage over the alternatives (see
    // task-8-report.md). A bare >= 400 would also pass on an unrelated
    // 404, so this asserts the literal status Garage is confirmed to
    // return for an unsigned GET (403) plus the access-denied error code
    // in the body, which together can only mean signing was rejected.
    const res = await fetch(plainUrl);
    expect(res.status).toBe(403);
    const body = await res.text();
    expect(body).toMatch(/AccessDenied/);
  });

  it("delete removes the objects", async () => {
    const key = trackedKey("delete-user", "p1");
    const buf = Buffer.from("test-image-bytes-delete");
    await store.put(key, buf, "image/jpeg");
    const url = await store.signedGetUrl(key, 60);

    // Sanity check: the object is actually there before we delete it.
    expect((await fetch(url)).status).toBe(200);

    await store.delete([key]);

    expect((await fetch(url)).status).toBeGreaterThanOrEqual(400);
  });

  it("delete of a mix of present and absent keys resolves", async () => {
    const presentKey = trackedKey("mix-user", "present");
    const absentKey = photoKey("mix-user", "absent", "original");
    await store.put(presentKey, Buffer.from("present"), "image/jpeg");

    await expect(
      store.delete([presentKey, absentKey]),
    ).resolves.toBeUndefined();
    expect(await store.exists(presentKey)).toBe(false);
  });

  it("delete surfaces a genuine per-key failure instead of resolving silently", async () => {
    // Garage (like real S3) only ever returns `NoSuchKey` in `.Errors` for
    // an already-absent key — there is no reliable way to provoke a
    // genuine failure (throttling, an internal error, access denied on one
    // key) against a real running server from a test. So this stubs the
    // S3 client's `send` for this one call to return a partial-failure
    // response carrying a non-`NoSuchKey` code, on a throwaway store
    // instance (not the shared `store`, so no other test is affected).
    const isolatedStore = new S3ObjectStore();
    const client = (isolatedStore as unknown as { client: { send: unknown } })
      .client;
    const sendSpy = vi
      .spyOn(client as { send: (...args: unknown[]) => unknown }, "send")
      .mockResolvedValueOnce({
        Errors: [
          { Key: "users/x/photos/y/original", Code: "AccessDenied" },
        ],
      });

    await expect(isolatedStore.delete(["irrelevant-key"])).rejects.toThrow(
      /AccessDenied/,
    );

    sendSpy.mockRestore();
  });

  it("delete splits more than a thousand keys across requests", async () => {
    // S3 and R2 reject a `DeleteObjects` carrying more than 1,000 keys — the
    // SDK's own types in this repo document the limit — and **Garage does
    // not**: measured, 1,005 keys in one request succeed against the local
    // stack. So no assertion about the real server can discriminate this, and
    // the thing that has to be asserted is the shape of the requests
    // themselves. Hence a stub rather than a round trip, on a throwaway store
    // so nothing else is affected.
    //
    // What it would cost unchunked is not one failed call: the orphan sweep
    // hands `delete` its whole reclaimable set, so once a backlog passes
    // 1,000 the daily sweep throws every time and the backlog only grows.
    const isolatedStore = new S3ObjectStore();
    const client = (isolatedStore as unknown as { client: { send: unknown } })
      .client;
    const sendSpy = vi
      .spyOn(client as { send: (...args: unknown[]) => unknown }, "send")
      .mockResolvedValue({});

    const keys = Array.from(
      { length: 2_001 },
      (_, index) => `users/chunk-user/photos/p${index}/original`,
    );
    await isolatedStore.delete(keys);

    const batches = sendSpy.mock.calls.map(
      (call) =>
        (call[0] as { input: { Delete: { Objects: { Key: string }[] } } }).input
          .Delete.Objects,
    );
    expect(batches.map((batch) => batch.length)).toEqual([1000, 1000, 1]);
    // Every key sent exactly once, in order: a chunker that dropped or
    // duplicated a key would delete the wrong set, which is worse than
    // failing.
    expect(batches.flat().map((object) => object.Key)).toEqual(keys);

    sendSpy.mockRestore();
  });

  it("a mid-chunk delete failure reports what the earlier chunks really deleted", async () => {
    // Task-11 re-review finding 5, measured: `delete` awaits each chunk in
    // order, so a failure on chunk 2 of 3 propagates only after chunk 1's
    // 1,000 objects are genuinely gone — and the plain throw this used to be
    // lost that fact completely, against a documented contract of "returns
    // the keys deleted". `reclaimOrphanedPhotoObjects` and Tasks 16/17's
    // future callers need to be able to tell "deleted some of it" from
    // "deleted none of it", which is what `PartialDeleteFailure.deletedKeys`
    // is for.
    const isolatedStore = new S3ObjectStore();
    const client = (isolatedStore as unknown as { client: { send: unknown } })
      .client;
    const sendSpy = vi
      .spyOn(client as { send: (...args: unknown[]) => unknown }, "send")
      .mockResolvedValueOnce({}) // chunk 1: 1,000 keys, succeeds
      .mockRejectedValueOnce(new Error("chunk 2 exploded")) // chunk 2: fails
      .mockResolvedValueOnce({}); // chunk 3 must never be reached

    const keys = Array.from(
      { length: 2_001 },
      (_, index) => `users/partial-user/photos/p${index}/original`,
    );

    const failure = await isolatedStore.delete(keys).catch((error) => error);

    expect(failure).toBeInstanceOf(PartialDeleteFailure);
    const partial = failure as PartialDeleteFailure;
    // Exactly chunk 1's 1,000 keys — not 0, not 2,001 — and chunk 3 (the
    // last 1) never sent at all.
    expect(partial.deletedKeys).toEqual(keys.slice(0, 1000));
    expect(partial.failedChunkKeys).toEqual(keys.slice(1000, 2000));
    expect(sendSpy).toHaveBeenCalledTimes(2);
    expect(partial.message).toMatch(/deleted 1000 of 2001/);
    expect(partial.message).toMatch(/1 never attempted/);
    expect(partial.message).toMatch(/chunk 2 exploded/);

    sendSpy.mockRestore();
  });

  it("exists reports true for a stored key and false for an absent one", async () => {
    const storedKey = trackedKey("exists-user", "p1");
    const absentKey = photoKey("exists-user", "p1", "thumb");
    await store.put(storedKey, Buffer.from("exists"), "image/jpeg");

    expect(await store.exists(storedKey)).toBe(true);
    expect(await store.exists(absentKey)).toBe(false);
  });

  it("list returns every key under a prefix and nothing outside it", async () => {
    const original = photoKey("list-user", "p1", "original");
    const thumb = photoKey("list-user", "p1", "thumb");
    const outside = photoKey("list-user-other", "p1", "original");
    allKeys.push(original, thumb, outside);

    await store.put(original, Buffer.from("o"), "image/jpeg");
    await store.put(thumb, Buffer.from("t"), "image/jpeg");
    await store.put(outside, Buffer.from("x"), "image/jpeg");

    const listed = await store.list("users/list-user/");

    expect(listed.sort()).toEqual([original, thumb].sort());
  });

  // Added by Task 11: the worker reads the stored master back to render the
  // display and thumb versions from it, which is the one read path that is
  // the server's own rather than a signed URL handed to a browser.
  it("get returns the exact bytes that were put", async () => {
    const key = trackedKey("get-user", "p1");
    // Binary, not text: a `get` that decoded as UTF-8 somewhere in the chain
    // would round-trip a string fine and corrupt every JPEG.
    const buf = Buffer.from([0xff, 0xd8, 0xff, 0x00, 0x80, 0xfe, 0x01]);

    await store.put(key, buf, "image/jpeg");

    const got = await store.get(key);
    expect(got).not.toBeNull();
    expect(Buffer.compare(got as Buffer, buf)).toBe(0);
  });

  it("get returns null for an absent key rather than throwing", async () => {
    // `processPhoto` distinguishes "the master is gone" (a permanent failure
    // for that photo) from a transport error (worth retrying), so this has to
    // be a value and not an exception.
    expect(await store.get(photoKey("get-user", "never-written", "original"))).toBe(
      null,
    );
  });

  it("listEntries carries a last-modified timestamp for every object", async () => {
    // The orphan sweep's age threshold is built on this timestamp and refuses
    // to delete anything without one, so "Garage sends it" is a fact worth
    // asserting rather than assuming — the SDK types it optional.
    const key = trackedKey("listentries-user", "p1");
    const before = Date.now();
    await store.put(key, Buffer.from("e"), "image/jpeg");

    const [entry] = await store.listEntries("users/listentries-user/");

    expect(entry.key).toBe(key);
    expect(entry.lastModified).toBeInstanceOf(Date);
    // Within a minute of now in both directions: enough to prove it is this
    // object's real write time and not a constant, while tolerating the clock
    // skew between the storage container and this host (measured at ~78 ms).
    const age = before - (entry.lastModified as Date).getTime();
    expect(Math.abs(age)).toBeLessThan(60_000);
  });

  it("listEntries refuses to report a listing it could not finish", async () => {
    // A page marked truncated with no continuation token to follow. Garage
    // never does this, which is why it is stubbed; what matters is that the
    // loop cannot *silently* stop early. A partial listing is survivable for
    // the orphan sweep (it reclaims less) and not at all for the prefix
    // deletes Tasks 16 and 17 build on `list`, where it would report a
    // deleted account whose photographs are still in the bucket.
    const isolatedStore = new S3ObjectStore();
    const client = (isolatedStore as unknown as { client: { send: unknown } })
      .client;
    const sendSpy = vi
      .spyOn(client as { send: (...args: unknown[]) => unknown }, "send")
      .mockResolvedValueOnce({
        Contents: [{ Key: "users/u/photos/p/original", LastModified: new Date() }],
        IsTruncated: true,
      });

    await expect(isolatedStore.listEntries("users/")).rejects.toThrow(
      /truncated/,
    );

    sendSpy.mockRestore();
  });

  it("photoKey namespaces by user and version", () => {
    expect(photoKey("u1", "p1", "thumb")).toBe("users/u1/photos/p1/thumb");
  });
});
