import { eq } from "drizzle-orm";
import { beforeEach, describe, expect, it } from "vitest";

import { GET } from "../../src/app/api/items/route";
import { db } from "../../src/db";
import { items, photos, users } from "../../src/db/schema";
import {
  DEFAULT_PAGE_SIZE,
  type ItemsPage,
  MAX_PAGE_SIZE,
} from "../../src/features/items/list";
import { createSession } from "../../src/lib/auth/session";
import { resetTestDb } from "../helpers/db";
import { routeRequest } from "../helpers/route";

const APP_ORIGIN = "http://localhost:3000";

function itemsUrl(query = ""): string {
  return `${APP_ORIGIN}/api/items${query}`;
}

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
  const { token } = await createSession(row.id);
  return { userId: row.id, token };
}

/**
 * `count` items, each with a `pending` primary photo. Inserted one at a time
 * rather than in one statement: `created_at` defaults to `now()`, which is
 * the *transaction* timestamp, so a bulk insert would give every row the
 * identical value and the pagination assertions below would be testing only
 * the cursor's uuid tiebreak.
 */
async function createItems(userId: string, count: number): Promise<string[]> {
  const ids: string[] = [];
  for (let i = 0; i < count; i++) {
    const [item] = await db
      .insert(items)
      .values({ userId })
      .returning({ id: items.id });
    const [photo] = await db
      .insert(photos)
      .values({ userId, itemId: item.id, originalBytes: 1_024 })
      .returning({ id: photos.id });
    await db
      .update(items)
      .set({ primaryPhotoId: photo.id })
      .where(eq(items.id, item.id));
    ids.push(item.id);
  }
  return ids;
}

async function callRoute(
  query = "",
  options: { sessionToken?: string } = {},
): Promise<{ status: number; headers: Headers; body: unknown }> {
  const response = await GET(
    routeRequest(itemsUrl(query), { sessionToken: options.sessionToken }),
  );
  return {
    status: response.status,
    headers: response.headers,
    body: await response.clone().json(),
  };
}

describe("GET /api/items", () => {
  beforeEach(async () => {
    await resetTestDb();
  });

  it("returns the signed-in user's page as json", async () => {
    const { userId, token } = await signedInUser("owner@example.com");
    const ids = await createItems(userId, 3);

    const { status, headers, body } = await callRoute("", {
      sessionToken: token,
    });

    expect(status).toBe(200);
    const page = body as ItemsPage;
    expect(page.items.map((item) => item.id)).toEqual([...ids].reverse());
    expect(page.total).toBe(3);
    expect(page.nextCursor).toBeNull();
    // One user's wardrobe is not a shared document.
    expect(headers.get("cache-control")).toContain("private");
    // NFR-3.6 again, at the boundary that actually ships bytes to a browser:
    // whatever a cache stores, it must not be storing signed storage URLs.
    expect(JSON.stringify(page)).not.toContain("X-Amz");
  });

  it("returns 401 for a signed-out request", async () => {
    const { userId } = await signedInUser("owner2@example.com");
    await createItems(userId, 2);

    const { status, body } = await callRoute(); // no cookie at all

    expect(status).toBe(401);
    // Unlike the photo route's 404, there is nothing here to confirm: the
    // collection exists for every signed-in user and its URL carries no id,
    // so a 401 leaks nothing and says the true thing.
    expect(body).toEqual({ error: "unauthorized" });
  });

  it("defaults the page size and caps an oversized one", async () => {
    const { userId, token } = await signedInUser("paging@example.com");
    await createItems(userId, MAX_PAGE_SIZE + 5);

    const fallback = (await callRoute("", { sessionToken: token }))
      .body as ItemsPage;
    expect(fallback.items).toHaveLength(DEFAULT_PAGE_SIZE);
    expect(fallback.total).toBe(MAX_PAGE_SIZE + 5);

    const asked = (await callRoute("?limit=5", { sessionToken: token }))
      .body as ItemsPage;
    expect(asked.items).toHaveLength(5);

    // The cap is what stops one query string from asking for the whole
    // wardrobe in a single response.
    const oversized = (await callRoute("?limit=100000", {
      sessionToken: token,
    })).body as ItemsPage;
    expect(oversized.items).toHaveLength(MAX_PAGE_SIZE);

    for (const query of ["?limit=banana", "?limit=0", "?limit=-3", "?limit="]) {
      const page = (await callRoute(query, { sessionToken: token }))
        .body as ItemsPage;
      expect(page.items.length).toBeGreaterThan(0);
      expect(page.items.length).toBeLessThanOrEqual(DEFAULT_PAGE_SIZE);
    }
  });

  it("walks its own nextCursor without repeating an item", async () => {
    const { userId, token } = await signedInUser("cursor@example.com");
    const ids = await createItems(userId, 5);

    const first = (await callRoute("?limit=2", { sessionToken: token }))
      .body as ItemsPage;
    const second = (await callRoute(
      `?limit=2&cursor=${encodeURIComponent(first.nextCursor ?? "")}`,
      { sessionToken: token },
    )).body as ItemsPage;
    const third = (await callRoute(
      `?limit=2&cursor=${encodeURIComponent(second.nextCursor ?? "")}`,
      { sessionToken: token },
    )).body as ItemsPage;

    const seen = [...first.items, ...second.items, ...third.items].map(
      (item) => item.id,
    );
    expect(seen).toEqual([...ids].reverse());
    expect(new Set(seen).size).toBe(5);
    expect(third.nextCursor).toBeNull();
    // The cursor survives a URL round trip — it is handed back as a query
    // parameter, so a character that needs escaping would silently truncate
    // the page rather than fail.
    expect(first.nextCursor).not.toBeNull();
    expect(encodeURIComponent(first.nextCursor ?? "")).toBe(first.nextCursor);
  });

  it("does not return another user's items", async () => {
    const owner = await signedInUser("owner3@example.com");
    const stranger = await signedInUser("stranger@example.com");
    await createItems(owner.userId, 3);

    const page = (await callRoute("", { sessionToken: stranger.token }))
      .body as ItemsPage;

    expect(page.items).toEqual([]);
    expect(page.total).toBe(0);
  });
});
