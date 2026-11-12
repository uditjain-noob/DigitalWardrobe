import { createHash, randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import path from "node:path";

import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { db } from "../../../src/db";
import { items, photos, users } from "../../../src/db/schema";
import {
  resolvePhotoUrl,
  SIGNED_URL_TTL_SECONDS,
} from "../../../src/features/photos/resolve";
import type { PhotoVersion } from "../../../src/lib/storage";
import { getObjectStore, photoKey } from "../../../src/lib/storage";
import { resetTestDb } from "../../helpers/db";

const store = getObjectStore();

const THUMB_BYTES = readFileSync(
  path.join(__dirname, "../../fixtures/photo.png"),
);

/** Images are compared by digest, never with `toEqual` — see create.test.ts. */
function digest(buf: Buffer): string {
  return createHash("sha256").update(buf).digest("hex");
}

async function createUser(email: string): Promise<string> {
  const [row] = await db
    .insert(users)
    .values({
      email,
      passwordHash: "not-a-real-hash",
      emailVerifiedAt: new Date(),
    })
    .returning({ id: users.id });
  return row.id;
}

/**
 * An item with one photo, with the given renditions actually present in the
 * bucket and recorded on the row. `original` is always written; `thumb` only
 * when asked for, which is what the "not rendered yet" case needs.
 */
async function createPhoto(
  userId: string,
  options: { withThumb?: boolean } = {},
): Promise<string> {
  const [item] = await db
    .insert(items)
    .values({ userId })
    .returning({ id: items.id });
  const photoId = randomUUID();
  await store.put(
    photoKey(userId, photoId, "original"),
    THUMB_BYTES,
    "image/png",
  );
  if (options.withThumb) {
    await store.put(
      photoKey(userId, photoId, "thumb"),
      THUMB_BYTES,
      "image/png",
    );
  }
  await db.insert(photos).values({
    id: photoId,
    userId,
    itemId: item.id,
    originalBytes: THUMB_BYTES.length,
    thumbBytes: options.withThumb ? THUMB_BYTES.length : null,
    status: options.withThumb ? "ready" : "pending",
  });
  return photoId;
}

describe("resolvePhotoUrl", () => {
  const userPrefixes: string[] = [];

  async function userWithCleanup(email: string): Promise<string> {
    const userId = await createUser(email);
    userPrefixes.push(`users/${userId}/`);
    return userId;
  }

  beforeEach(async () => {
    await resetTestDb();
  });

  afterEach(async () => {
    for (const prefix of userPrefixes.splice(0)) {
      const keys = await store.list(prefix);
      if (keys.length > 0) {
        await store.delete(keys);
      }
    }
  });

  it("returns a signed url for the owner", async () => {
    const userId = await userWithCleanup("owner@example.com");
    const photoId = await createPhoto(userId, { withThumb: true });

    const r = await resolvePhotoUrl({ userId, photoId, version: "thumb" });

    expect(r.ok).toBe(true);
    if (!r.ok) return;

    // The URL is only a "signed url for this photo" if it actually fetches
    // this photo's bytes: a signature over the wrong key, or over a key this
    // user does not own, would still look like a URL.
    const parsed = new URL(r.value.url);
    expect(parsed.pathname).toContain(photoKey(userId, photoId, "thumb"));
    expect(parsed.searchParams.get("X-Amz-Expires")).toBe(
      String(SIGNED_URL_TTL_SECONDS),
    );
    expect(SIGNED_URL_TTL_SECONDS).toBe(300);

    const response = await fetch(r.value.url);
    expect(response.status).toBe(200);
    expect(digest(Buffer.from(await response.arrayBuffer()))).toBe(
      digest(THUMB_BYTES),
    );
  });

  // Review Focus 5 — NFR-4.3, and must not confirm the photo exists
  it("returns not_found for another user's photo", async () => {
    const owner = await userWithCleanup("owner2@example.com");
    const stranger = await userWithCleanup("stranger@example.com");
    const photoId = await createPhoto(owner, { withThumb: true });

    const r = await resolvePhotoUrl({
      userId: stranger,
      photoId,
      version: "thumb",
    });

    expect(r.ok).toBe(false);
    if (r.ok) return;
    expect(r.error).toBe("not_found");

    // The requirement is not "both answers say not_found" — it is that the
    // two cases are one code path, so there is nothing for an attacker to
    // compare. A photo that exists but belongs to someone else and a photo
    // id that was never issued must produce indistinguishable results.
    const absent = await resolvePhotoUrl({
      userId: stranger,
      photoId: randomUUID(),
      version: "thumb",
    });
    expect(r).toEqual(absent);
  });

  it("returns not_found for a photo id that does not exist", async () => {
    const userId = await userWithCleanup("nobody@example.com");

    const r = await resolvePhotoUrl({
      userId,
      photoId: randomUUID(),
      version: "thumb",
    });

    expect(r.ok).toBe(false);
    if (r.ok) return;
    expect(r.error).toBe("not_found");
  });

  it("returns not_found for a version that has not been rendered yet", async () => {
    const userId = await userWithCleanup("pending@example.com");
    const photoId = await createPhoto(userId); // original only, still pending

    const r = await resolvePhotoUrl({ userId, photoId, version: "thumb" });

    expect(r.ok).toBe(false);
    if (r.ok) return;
    expect(r.error).toBe("not_found");

    // Discriminating the other way: the same photo's `original` does exist,
    // so this is a per-version answer and not "the row is unreadable".
    const original = await resolvePhotoUrl({
      userId,
      photoId,
      version: "original",
    });
    expect(original.ok).toBe(true);
  });

  it("rejects an unknown version string", async () => {
    const userId = await userWithCleanup("version@example.com");
    const photoId = await createPhoto(userId, { withThumb: true });

    // The cast is the point: `version` is typed, so the only way this
    // reaches the function is from an untyped boundary — the URL path. The
    // check has to exist at runtime, not only in the type.
    const r = await resolvePhotoUrl({
      userId,
      photoId,
      version: "../original" as PhotoVersion,
    });

    expect(r.ok).toBe(false);
    if (r.ok) return;
    expect(r.error).toBe("not_found");
  });

  // Not one of the plan's five. Measured: without a shape check, a photo id
  // that is not a UUID reaches Postgres and raises SQLSTATE 22P02
  // (`invalid input syntax for type uuid`), which escapes the feature as a
  // thrown error and the route as a 500 — on a path any stranger can hit,
  // and one that also distinguishes "malformed" from "not yours".
  it("returns not_found for a photo id that is not a uuid", async () => {
    const userId = await userWithCleanup("malformed@example.com");

    const r = await resolvePhotoUrl({
      userId,
      photoId: "not-a-uuid",
      version: "thumb",
    });

    expect(r.ok).toBe(false);
    if (r.ok) return;
    expect(r.error).toBe("not_found");
  });
});
