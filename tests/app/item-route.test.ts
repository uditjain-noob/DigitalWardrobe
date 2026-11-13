import { readFileSync } from "node:fs";
import path from "node:path";

import { eq } from "drizzle-orm";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { GET } from "../../src/app/api/items/archived/route";
import { DELETE, PATCH } from "../../src/app/api/items/[itemId]/route";
import { db } from "../../src/db";
import { items, users } from "../../src/db/schema";
import { createItemFromPhoto } from "../../src/features/items/create";
import { archiveItem } from "../../src/features/items/lifecycle";
import { createSession } from "../../src/lib/auth/session";
import { getObjectStore } from "../../src/lib/storage";
import { resetTestDb } from "../helpers/db";
import { routeContext, routeJson, routeRequest } from "../helpers/route";

const PHOTO = readFileSync(path.join(__dirname, "../fixtures/upright.jpg"));

vi.mock("../../src/lib/jobs/queue", () => ({
  enqueueProcessPhoto: async () => {},
}));

const store = getObjectStore();
const APP_ORIGIN = "http://localhost:3000";

function itemUrl(itemId: string): string {
  return `${APP_ORIGIN}/api/items/${itemId}`;
}

describe("the piece lifecycle routes", () => {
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

  async function archivedAtOf(itemId: string): Promise<Date | null> {
    const [row] = await db
      .select({ archivedAt: items.archivedAt })
      .from(items)
      .where(eq(items.id, itemId));
    return row.archivedAt;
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

  it("archives and restores a piece through PATCH", async () => {
    const { userId, token } = await signedInUser("patch@b.com");
    const { itemId } = await itemWithPhoto(userId);

    const archived = await PATCH(
      routeJson(itemUrl(itemId), {
        method: "PATCH",
        body: { archived: true },
        sessionToken: token,
      }),
      routeContext({ itemId }),
    );
    expect(archived.status).toBe(204);
    expect(await archivedAtOf(itemId)).not.toBeNull();

    const restored = await PATCH(
      routeJson(itemUrl(itemId), {
        method: "PATCH",
        body: { archived: false },
        sessionToken: token,
      }),
      routeContext({ itemId }),
    );
    expect(restored.status).toBe(204);
    expect(await archivedAtOf(itemId)).toBeNull();
  });

  it("refuses a PATCH body it does not understand", async () => {
    const { userId, token } = await signedInUser("patch-bad@b.com");
    const { itemId } = await itemWithPhoto(userId);

    // Not 204: a body shape that is silently ignored is how a request that
    // did nothing reports success (plan 2 Task 8's photograph PATCH).
    const response = await PATCH(
      routeJson(itemUrl(itemId), {
        method: "PATCH",
        body: { archived: "yes" },
        sessionToken: token,
      }),
      routeContext({ itemId }),
    );

    expect(response.status).toBe(400);
    expect(await archivedAtOf(itemId)).toBeNull();
  });

  it("deletes a piece through DELETE", async () => {
    const { userId, token } = await signedInUser("del-route@b.com");
    const { itemId } = await itemWithPhoto(userId);

    const response = await DELETE(
      routeJson(itemUrl(itemId), { method: "DELETE", sessionToken: token }),
      routeContext({ itemId }),
    );

    expect(response.status).toBe(204);
    expect(await db.select().from(items)).toEqual([]);
  });

  it("lists the archived pieces of the signed-in account only", async () => {
    const owner = await signedInUser("arch-route@b.com");
    const stranger = await signedInUser("arch-route-other@b.com");
    const { itemId } = await itemWithPhoto(owner.userId);
    await itemWithPhoto(stranger.userId);
    await archiveItem({ userId: owner.userId, itemId });

    const mine = await GET(
      routeRequest(`${APP_ORIGIN}/api/items/archived`, {
        sessionToken: owner.token,
      }),
    );
    expect(mine.status).toBe(200);
    const body: unknown = await mine.json();
    expect(
      (body as { items: Array<{ id: string }> }).items.map((item) => item.id),
    ).toEqual([itemId]);

    const theirs = await GET(
      routeRequest(`${APP_ORIGIN}/api/items/archived`, {
        sessionToken: stranger.token,
      }),
    );
    expect((await theirs.json()).items).toEqual([]);
  });

  it("answers 401 without a session and 404 for someone else's piece", async () => {
    const owner = await signedInUser("route-owner@b.com");
    const stranger = await signedInUser("route-stranger@b.com");
    const { itemId } = await itemWithPhoto(owner.userId);

    for (const response of [
      await PATCH(
        routeJson(itemUrl(itemId), {
          method: "PATCH",
          body: { archived: true },
        }),
        routeContext({ itemId }),
      ),
      await DELETE(
        routeJson(itemUrl(itemId), { method: "DELETE" }),
        routeContext({ itemId }),
      ),
      await GET(routeRequest(`${APP_ORIGIN}/api/items/archived`)),
    ]) {
      expect(response.status).toBe(401);
    }

    // 404 rather than 403, because the URL names a row and a distinguishable
    // answer would confirm the id exists (NFR-4.3).
    for (const response of [
      await PATCH(
        routeJson(itemUrl(itemId), {
          method: "PATCH",
          body: { archived: true },
          sessionToken: stranger.token,
        }),
        routeContext({ itemId }),
      ),
      await DELETE(
        routeJson(itemUrl(itemId), {
          method: "DELETE",
          sessionToken: stranger.token,
        }),
        routeContext({ itemId }),
      ),
    ]) {
      expect(response.status).toBe(404);
    }
    expect(await archivedAtOf(itemId)).toBeNull();
    expect(await db.select().from(items)).toHaveLength(1);
  });
});
