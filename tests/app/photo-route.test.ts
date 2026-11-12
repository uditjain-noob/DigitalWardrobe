import { createHash, randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import path from "node:path";

import type { NextResponse } from "next/server";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { GET } from "../../src/app/api/photos/[photoId]/[version]/route";
import { db } from "../../src/db";
import { items, photos, users } from "../../src/db/schema";
import { createSession } from "../../src/lib/auth/session";
import { env } from "../../src/env";
import { getObjectStore, photoKey } from "../../src/lib/storage";
import { resetTestDb } from "../helpers/db";
import { routeContext, routeRequest } from "../helpers/route";

const store = getObjectStore();

const THUMB_BYTES = readFileSync(
  path.join(__dirname, "../fixtures/photo.png"),
);

/** Images are compared by digest, never with `toEqual` — see create.test.ts. */
function digest(buf: Buffer): string {
  return createHash("sha256").update(buf).digest("hex");
}

const APP_ORIGIN = "http://localhost:3000";

/** The stable, per-version app URL NFR-1.4 depends on. */
function photoUrl(photoId: string, version = "thumb"): string {
  return `${APP_ORIGIN}/api/photos/${photoId}/${version}`;
}

/**
 * Calls the real route handler. Nothing is mocked: the cookie is a real
 * session token, resolved against the real Postgres, and the redirect target
 * is signed against the real Garage.
 */
async function callRoute(
  photoId: string,
  options: { version?: string; sessionToken?: string } = {},
): Promise<{ request: Request; response: NextResponse }> {
  const version = options.version ?? "thumb";
  const request = routeRequest(photoUrl(photoId, version), {
    sessionToken: options.sessionToken,
  });
  const response = await GET(request, routeContext({ photoId, version }));
  return { request, response };
}

/**
 * Waits until the wall clock crosses into the next second.
 *
 * Measured: a SigV4 presigned URL is fully determined by the key, the
 * credential, the expiry and `X-Amz-Date`, which has one-second resolution —
 * so two signings of the same key inside one second come back
 * byte-identical. The "signed targets differ" test below is about the target
 * changing over time, not about randomness, so it has to cross a second
 * boundary. This waits for the next tick (at most ~1 s) rather than sleeping
 * a flat second, and is deterministic either way.
 */
async function waitForNextSecond(): Promise<void> {
  await new Promise((resolve) =>
    setTimeout(resolve, 1_000 - (Date.now() % 1_000) + 20),
  );
}

/** Everything about a response that a caller can actually observe. */
async function observable(
  response: NextResponse,
): Promise<{ status: number; headers: [string, string][]; body: string }> {
  return {
    status: response.status,
    headers: [...response.headers.entries()].sort(),
    body: await response.clone().text(),
  };
}

async function createVerifiedUser(email: string): Promise<string> {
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

async function createThumbPhoto(userId: string): Promise<string> {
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
  await store.put(photoKey(userId, photoId, "thumb"), THUMB_BYTES, "image/png");
  await db.insert(photos).values({
    id: photoId,
    userId,
    itemId: item.id,
    originalBytes: THUMB_BYTES.length,
    thumbBytes: THUMB_BYTES.length,
    status: "ready",
  });
  return photoId;
}

describe("GET /api/photos/[photoId]/[version]", () => {
  const userPrefixes: string[] = [];

  async function signedInUser(
    email: string,
  ): Promise<{ userId: string; token: string }> {
    const userId = await createVerifiedUser(email);
    userPrefixes.push(`users/${userId}/`);
    const { token } = await createSession(userId);
    return { userId, token };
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

  it("redirects with 302 to the signed url", async () => {
    const { userId, token } = await signedInUser("owner@example.com");
    const photoId = await createThumbPhoto(userId);

    const { response } = await callRoute(photoId, { sessionToken: token });

    expect(response.status).toBe(302);

    const location = response.headers.get("location");
    expect(location).not.toBeNull();

    // NFR-3.6: the bytes never pass through the app. The redirect points at
    // the object store, not back at this app, and the response itself
    // carries no image.
    const target = new URL(location ?? "");
    expect(target.origin).toBe(new URL(env.S3_ENDPOINT).origin);
    expect(target.origin).not.toBe(APP_ORIGIN);
    expect(Buffer.byteLength(await response.clone().text())).toBeLessThan(512);

    // And it is a *working* signed url for this user's own thumb.
    const followed = await fetch(target);
    expect(followed.status).toBe(200);
    expect(digest(Buffer.from(await followed.arrayBuffer()))).toBe(
      digest(THUMB_BYTES),
    );
  });

  it("returns 404 for a signed-out request", async () => {
    const { userId } = await signedInUser("owner2@example.com");
    const photoId = await createThumbPhoto(userId);

    const { response } = await callRoute(photoId); // no cookie at all

    expect(response.status).toBe(404);
    // 404, never 403: a 403 would confirm the photo exists (NFR-4.3).
    expect(response.status).not.toBe(403);
    expect(response.headers.get("location")).toBeNull();
  });

  it("sets Cache-Control private", async () => {
    const { userId, token } = await signedInUser("owner3@example.com");
    const photoId = await createThumbPhoto(userId);

    const { response } = await callRoute(photoId, { sessionToken: token });

    expect(response.headers.get("cache-control")).toContain("private");
  });

  it("the url is stable across two requests even though the signed targets differ", async () => {
    const { userId, token } = await signedInUser("owner4@example.com");
    const photoId = await createThumbPhoto(userId);

    const first = await callRoute(photoId, { sessionToken: token });
    await waitForNextSecond();
    const second = await callRoute(photoId, { sessionToken: token });

    // The plan writes this as `res1.url`. Measured: a constructed
    // `Response`'s `url` is always `""` (only a response from `fetch` carries
    // one), so asserting on it would compare "" with "" and pin nothing. The
    // property NFR-1.4 actually rests on is about the *request* url — the
    // string a client, or a future service worker's cache, holds on to — so
    // that is what is asserted here.
    expect(second.request.url).toBe(first.request.url);
    expect(first.request.url).toBe(photoUrl(photoId));
    // The stable url carries no signing material of its own: it is a plain
    // path, so it stays valid (and cacheable) long after any signature does.
    expect(new URL(first.request.url).search).toBe("");

    const location1 = first.response.headers.get("location");
    const location2 = second.response.headers.get("location");
    expect(first.response.status).toBe(302);
    expect(second.response.status).toBe(302);
    expect(location1).not.toBeNull();
    expect(location2).not.toBeNull();

    // The targets are freshly signed per request, and short-lived: that is
    // the half that must *not* be stable.
    expect(location2).not.toBe(location1);

    const target1 = new URL(location1 ?? "");
    const target2 = new URL(location2 ?? "");
    expect(target1.pathname).toBe(target2.pathname); // the same object
    expect(target1.searchParams.get("X-Amz-Date")).not.toBe(
      target2.searchParams.get("X-Amz-Date"),
    );
    expect(target1.searchParams.get("X-Amz-Signature")).not.toBe(
      target2.searchParams.get("X-Amz-Signature"),
    );
    // Both are redirects away from the app, not the app serving bytes under
    // a stable url — which is the shape an "optimisation" would collapse to.
    expect(target1.origin).not.toBe(APP_ORIGIN);
    expect(target2.origin).not.toBe(APP_ORIGIN);
  });

  // Not one of the plan's four. Plan line 55 names exactly this case at Task
  // 12 ("a photo URL requested by a signed-in user who does not own it ...
  // must not reveal whether that photo id exists"), and it is the only test
  // that checks the property at the boundary an attacker actually sees:
  // byte-for-byte identical responses, not merely two 404s.
  it("returns an identical 404 for a non-owner and for a photo that does not exist", async () => {
    const { userId } = await signedInUser("owner5@example.com");
    const { token: strangerToken } = await signedInUser("stranger@example.com");
    const realPhotoId = await createThumbPhoto(userId);

    const notYours = await callRoute(realPhotoId, {
      sessionToken: strangerToken,
    });
    const neverExisted = await callRoute(randomUUID(), {
      sessionToken: strangerToken,
    });

    expect(notYours.response.status).toBe(404);
    expect(await observable(notYours.response)).toEqual(
      await observable(neverExisted.response),
    );
  });
});
