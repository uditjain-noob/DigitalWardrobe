import { readFileSync } from "node:fs";
import path from "node:path";

import { eq } from "drizzle-orm";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import {
  DELETE,
  PATCH,
} from "../../src/app/api/items/[itemId]/photos/[photoId]/route";
import { GET, POST } from "../../src/app/api/items/[itemId]/photos/route";
import { db } from "../../src/db";
import { items, users } from "../../src/db/schema";
import { createItemFromPhoto } from "../../src/features/items/create";
import { addPhotoToItem } from "../../src/features/items/photos";
import { createSession } from "../../src/lib/auth/session";
import { getObjectStore } from "../../src/lib/storage";
import { resetTestDb } from "../helpers/db";
import {
  routeContext,
  routeJson,
  routePost,
  routeRequest,
} from "../helpers/route";

const PHOTO = readFileSync(path.join(__dirname, "../fixtures/upright.jpg"));
const OTHER_PHOTO = readFileSync(path.join(__dirname, "../fixtures/photo.png"));

// The queue is the one boundary stubbed here, as in `create.test.ts`: a real
// `processPhoto` would write renditions underneath these rows.
vi.mock("../../src/lib/jobs/queue", () => ({
  enqueueProcessPhoto: async () => {},
}));

const store = getObjectStore();
const APP_ORIGIN = "http://localhost:3000";

function photosUrl(itemId: string, photoId?: string): string {
  const base = `${APP_ORIGIN}/api/items/${itemId}/photos`;
  return photoId === undefined ? base : `${base}/${photoId}`;
}

describe("the piece-photographs routes", () => {
  const userPrefixes: string[] = [];

  async function signedInUser(
    email: string,
  ): Promise<{ userId: string; token: string }> {
    const [row] = await db
      .insert(users)
      .values({
        email,
        passwordHash: "not-a-real-hash",
        emailVerifiedAt: new Date(),
      })
      .returning({ id: users.id });
    userPrefixes.push(`users/${row.id}/`);
    const { token } = await createSession(row.id);
    return { userId: row.id, token };
  }

  async function itemWithPhoto(
    userId: string,
  ): Promise<{ itemId: string; photoId: string }> {
    const created = await createItemFromPhoto({ userId, bytes: PHOTO });
    if (!created.ok) {
      throw new Error(`fixture setup failed: ${created.error}`);
    }
    return created.value;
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

  it("lists a piece's photographs for its owner", async () => {
    const { userId, token } = await signedInUser("routes@b.com");
    const { itemId, photoId } = await itemWithPhoto(userId);

    const response = await GET(
      routeRequest(photosUrl(itemId), { sessionToken: token }),
      routeContext({ itemId }),
    );

    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({
      photos: [{ id: photoId, isPrimary: true, status: "pending" }],
    });
  });

  it("answers 401 without a session and 404 for someone else's piece", async () => {
    const owner = await signedInUser("routes-owner@b.com");
    const stranger = await signedInUser("routes-stranger@b.com");
    const { itemId, photoId } = await itemWithPhoto(owner.userId);

    const unauthenticated = await GET(
      routeRequest(photosUrl(itemId)),
      routeContext({ itemId }),
    );
    expect(unauthenticated.status).toBe(401);

    // Every method, because each one names a row in its URL and an answer
    // that distinguished "not yours" from "no such id" would confirm the id.
    const listed = await GET(
      routeRequest(photosUrl(itemId), { sessionToken: stranger.token }),
      routeContext({ itemId }),
    );
    expect(listed.status).toBe(404);

    const form = new FormData();
    form.set("photo", new File([new Uint8Array(OTHER_PHOTO)], "p.png"));
    const added = await POST(
      routePost(photosUrl(itemId), { body: form, sessionToken: stranger.token }),
      routeContext({ itemId }),
    );
    expect(added.status).toBe(404);

    const promoted = await PATCH(
      routeJson(photosUrl(itemId, photoId), {
        method: "PATCH",
        body: { primary: true },
        sessionToken: stranger.token,
      }),
      routeContext({ itemId, photoId }),
    );
    expect(promoted.status).toBe(404);

    const deleted = await DELETE(
      routeJson(photosUrl(itemId, photoId), {
        method: "DELETE",
        sessionToken: stranger.token,
      }),
      routeContext({ itemId, photoId }),
    );
    expect(deleted.status).toBe(404);
  });

  it("adds a photograph and reports 201 with its id", async () => {
    const { userId, token } = await signedInUser("routes-add@b.com");
    const { itemId } = await itemWithPhoto(userId);
    const form = new FormData();
    form.set("photo", new File([new Uint8Array(OTHER_PHOTO)], "p.png"));

    const response = await POST(
      routePost(photosUrl(itemId), { body: form, sessionToken: token }),
      routeContext({ itemId }),
    );

    expect(response.status).toBe(201);
    const body = (await response.json()) as { photoId: string };
    expect(body.photoId).toBeTruthy();
    // No signed storage URL in the payload — NFR-3.6, as `POST /api/items`.
    expect(JSON.stringify(body)).not.toContain("X-Amz");
  });

  it("promotes a photograph on PATCH and refuses a body it does not understand", async () => {
    const { userId, token } = await signedInUser("routes-primary@b.com");
    const { itemId, photoId } = await itemWithPhoto(userId);
    const added = await addPhotoToItem({ userId, itemId, bytes: OTHER_PHOTO });
    const secondId = added.ok ? added.value.photoId : "";

    const promoted = await PATCH(
      routeJson(photosUrl(itemId, secondId), {
        method: "PATCH",
        body: { primary: true },
        sessionToken: token,
      }),
      routeContext({ itemId, photoId: secondId }),
    );
    expect(promoted.status).toBe(204);
    const [item] = await db
      .select({ primaryPhotoId: items.primaryPhotoId })
      .from(items)
      .where(eq(items.id, itemId));
    expect(item.primaryPhotoId).toBe(secondId);

    const ignored = await PATCH(
      routeJson(photosUrl(itemId, photoId), {
        method: "PATCH",
        body: { rotate: 90 },
        sessionToken: token,
      }),
      routeContext({ itemId, photoId }),
    );
    expect(ignored.status).toBe(400);
    // And it really did nothing, rather than reporting 400 after a write.
    const [unchanged] = await db
      .select({ primaryPhotoId: items.primaryPhotoId })
      .from(items)
      .where(eq(items.id, itemId));
    expect(unchanged.primaryPhotoId).toBe(secondId);
  });

  it("deletes a photograph on DELETE, and answers 409 for the last one", async () => {
    const { userId, token } = await signedInUser("routes-delete@b.com");
    const { itemId, photoId } = await itemWithPhoto(userId);
    const added = await addPhotoToItem({ userId, itemId, bytes: OTHER_PHOTO });
    const secondId = added.ok ? added.value.photoId : "";

    const deleted = await DELETE(
      routeJson(photosUrl(itemId, secondId), {
        method: "DELETE",
        sessionToken: token,
      }),
      routeContext({ itemId, photoId: secondId }),
    );
    expect(deleted.status).toBe(204);

    const last = await DELETE(
      routeJson(photosUrl(itemId, photoId), {
        method: "DELETE",
        sessionToken: token,
      }),
      routeContext({ itemId, photoId }),
    );
    // 409 with a sentence, not the blanket 404: the caller owns the row and
    // asked for something coherent, so it is told why not (NFR-5.8).
    expect(last.status).toBe(409);
    expect(await last.json()).toEqual({
      error: "last_photo",
      message: expect.stringMatching(/at least one photograph/i),
    });
  });
});
