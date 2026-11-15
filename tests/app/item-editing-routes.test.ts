import { and, eq } from "drizzle-orm";
import { beforeEach, describe, expect, it } from "vitest";

import { PATCH } from "../../src/app/api/items/[itemId]/route";
import { POST, PUT } from "../../src/app/api/items/[itemId]/tags/route";
import { DELETE } from "../../src/app/api/items/[itemId]/tags/[tagId]/route";
import { db } from "../../src/db";
import { itemTags, items, tagTypes, tags, users } from "../../src/db/schema";
import { listItemTags } from "../../src/features/items/tagging";
import { seedVocabulary } from "../../src/features/vocabulary/seed";
import { createSession } from "../../src/lib/auth/session";
import { resetTestDb } from "../helpers/db";
import { routeContext, routeJson, routeRequest } from "../helpers/route";

/**
 * The routes plan 2 Task 12's editing screen writes through — tagging a
 * piece, replacing a one-value dimension, taking a tag off, and naming the
 * piece (FR-5.13, FR-5.7, FR-2.5, FR-8.1).
 *
 * The behaviour of each change is tested against the database one level down,
 * in `tests/features/items/tagging.test.ts` and `.../detail` — what is tested
 * here is the part only a route can get wrong:
 *
 * - **a stranger's piece and a piece that never existed are the same empty
 *   404**, with no body to read a difference out of (NFR-4.3). These URLs
 *   name rows, so a 403 or a sentence would hand back the existence of an id;
 * - **no session is a 401**, because nothing about "sign in" is identifying;
 * - **`needs_replace` is the one refusal with a sentence** (FR-5.7): the
 *   caller owns both rows and asked for something coherent, and the answer is
 *   something they can act on rather than something to hide;
 * - **a body that says nothing is refused**, so a request that changed
 *   nothing cannot report success.
 */

const APP_ORIGIN = "http://localhost:3000";

function tagsUrl(itemId: string): string {
  return `${APP_ORIGIN}/api/items/${itemId}/tags`;
}

function tagUrl(itemId: string, tagId: string): string {
  return `${tagsUrl(itemId)}/${tagId}`;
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
  await seedVocabulary(row.id);
  const { token } = await createSession(row.id);
  return { userId: row.id, token };
}

/** A piece with no photograph: nothing here reads one. */
async function createItem(userId: string): Promise<string> {
  const [row] = await db
    .insert(items)
    .values({ userId })
    .returning({ id: items.id });
  return row.id;
}

async function typeIdByName(userId: string, name: string): Promise<string> {
  const [row] = await db
    .select({ id: tagTypes.id })
    .from(tagTypes)
    .where(and(eq(tagTypes.userId, userId), eq(tagTypes.name, name)));
  if (row === undefined) throw new Error(`no tag type named ${name}`);
  return row.id;
}

async function tagIdByName(userId: string, name: string): Promise<string> {
  const [row] = await db
    .select({ id: tags.id })
    .from(tags)
    .where(and(eq(tags.userId, userId), eq(tags.name, name)));
  if (row === undefined) throw new Error(`no tag named ${name}`);
  return row.id;
}

async function tagIdsOn(itemId: string): Promise<string[]> {
  const rows = await db
    .select({ tagId: itemTags.tagId })
    .from(itemTags)
    .where(eq(itemTags.itemId, itemId));
  return rows.map((row) => row.tagId);
}

async function nameOf(itemId: string): Promise<string | null> {
  const [row] = await db
    .select({ name: items.name })
    .from(items)
    .where(eq(items.id, itemId));
  return row.name;
}

describe("the item tag routes", () => {
  beforeEach(async () => {
    await resetTestDb();
  });

  it("puts a tag on a piece and takes it off again", async () => {
    const { userId, token } = await signedInUser("tags@b.com");
    const itemId = await createItem(userId);
    const shirt = await tagIdByName(userId, "shirt");

    const added = await POST(
      routeJson(tagsUrl(itemId), {
        method: "POST",
        body: { tagId: shirt },
        sessionToken: token,
      }),
      routeContext({ itemId }),
    );
    expect(added.status).toBe(204);
    expect(await tagIdsOn(itemId)).toEqual([shirt]);

    const removed = await DELETE(
      routeRequest(tagUrl(itemId, shirt), { sessionToken: token }),
      routeContext({ itemId, tagId: shirt }),
    );
    expect(removed.status).toBe(204);
    expect(await tagIdsOn(itemId)).toEqual([]);
  });

  it("refuses a second value in a one-value dimension, and says to replace", async () => {
    const { userId, token } = await signedInUser("one@b.com");
    const itemId = await createItem(userId);
    const shirt = await tagIdByName(userId, "shirt");
    const dress = await tagIdByName(userId, "dress");

    await POST(
      routeJson(tagsUrl(itemId), {
        method: "POST",
        body: { tagId: shirt },
        sessionToken: token,
      }),
      routeContext({ itemId }),
    );

    const refused = await POST(
      routeJson(tagsUrl(itemId), {
        method: "POST",
        body: { tagId: dress },
        sessionToken: token,
      }),
      routeContext({ itemId }),
    );

    // FR-5.7. A 409 with a sentence rather than the blanket 404: the caller
    // owns both rows, and the answer is something they can act on.
    expect(refused.status).toBe(409);
    const body = (await refused.json()) as { error: string; message: string };
    expect(body.error).toBe("needs_replace");
    expect(body.message).toMatch(/replace/i);
    // And nothing was written, which is the half that matters: the Category
    // the user set is still the one on the piece.
    expect(await tagIdsOn(itemId)).toEqual([shirt]);
  });

  it("replaces a one-value dimension, and clears it for a null value", async () => {
    const { userId, token } = await signedInUser("replace@b.com");
    const itemId = await createItem(userId);
    const category = await typeIdByName(userId, "Category");
    const shirt = await tagIdByName(userId, "shirt");
    const dress = await tagIdByName(userId, "dress");

    await POST(
      routeJson(tagsUrl(itemId), {
        method: "POST",
        body: { tagId: shirt },
        sessionToken: token,
      }),
      routeContext({ itemId }),
    );

    const replaced = await PUT(
      routeJson(tagsUrl(itemId), {
        method: "PUT",
        body: { tagTypeId: category, tagId: dress },
        sessionToken: token,
      }),
      routeContext({ itemId }),
    );
    expect(replaced.status).toBe(204);
    // Exactly one, and the new one: `replaceItemTag` is the only call that may
    // remove a tag the caller did not name.
    expect(await tagIdsOn(itemId)).toEqual([dress]);

    const cleared = await PUT(
      routeJson(tagsUrl(itemId), {
        method: "PUT",
        body: { tagTypeId: category, tagId: null },
        sessionToken: token,
      }),
      routeContext({ itemId }),
    );
    expect(cleared.status).toBe(204);
    expect(await tagIdsOn(itemId)).toEqual([]);
  });

  it("refuses a body that does not say what to change", async () => {
    const { userId, token } = await signedInUser("empty@b.com");
    const itemId = await createItem(userId);

    const post = await POST(
      routeJson(tagsUrl(itemId), {
        method: "POST",
        body: { nothing: true },
        sessionToken: token,
      }),
      routeContext({ itemId }),
    );
    expect(post.status).toBe(400);

    const put = await PUT(
      routeJson(tagsUrl(itemId), {
        method: "PUT",
        body: { tagId: "whatever" },
        sessionToken: token,
      }),
      routeContext({ itemId }),
    );
    expect(put.status).toBe(400);
  });

  it("answers 401 with no session, on every handler", async () => {
    const { userId } = await signedInUser("nosession@b.com");
    const itemId = await createItem(userId);
    const shirt = await tagIdByName(userId, "shirt");

    const post = await POST(
      routeJson(tagsUrl(itemId), { method: "POST", body: { tagId: shirt } }),
      routeContext({ itemId }),
    );
    const put = await PUT(
      routeJson(tagsUrl(itemId), {
        method: "PUT",
        body: { tagTypeId: shirt, tagId: null },
      }),
      routeContext({ itemId }),
    );
    const remove = await DELETE(
      routeRequest(tagUrl(itemId, shirt)),
      routeContext({ itemId, tagId: shirt }),
    );

    expect([post.status, put.status, remove.status]).toEqual([401, 401, 401]);
    expect(await tagIdsOn(itemId)).toEqual([]);
  });

  it("refuses another account's piece and another account's tag, identically", async () => {
    const mine = await signedInUser("mine@b.com");
    const theirs = await signedInUser("theirs@b.com");
    const myItem = await createItem(mine.userId);
    const theirItem = await createItem(theirs.userId);
    const theirShirt = await tagIdByName(theirs.userId, "shirt");
    const absent = "ffffffff-ffff-4fff-8fff-ffffffffffff";

    // Their piece, my tag.
    const onTheirs = await POST(
      routeJson(tagsUrl(theirItem), {
        method: "POST",
        body: { tagId: await tagIdByName(mine.userId, "shirt") },
        sessionToken: mine.token,
      }),
      routeContext({ itemId: theirItem }),
    );
    // My piece, their tag.
    const withTheirs = await POST(
      routeJson(tagsUrl(myItem), {
        method: "POST",
        body: { tagId: theirShirt },
        sessionToken: mine.token,
      }),
      routeContext({ itemId: myItem }),
    );
    // A piece that never existed at all.
    const nowhere = await POST(
      routeJson(tagsUrl(absent), {
        method: "POST",
        body: { tagId: await tagIdByName(mine.userId, "shirt") },
        sessionToken: mine.token,
      }),
      routeContext({ itemId: absent }),
    );

    expect([onTheirs.status, withTheirs.status, nowhere.status]).toEqual([
      404, 404, 404,
    ]);
    // Indistinguishable all the way down: no body to read a difference from.
    for (const response of [onTheirs, withTheirs, nowhere]) {
      expect(await response.text()).toBe("");
    }
    // And neither account's piece was touched.
    expect(await tagIdsOn(myItem)).toEqual([]);
    expect(await tagIdsOn(theirItem)).toEqual([]);
  });

  it("refuses to take a tag off another account's piece", async () => {
    const mine = await signedInUser("remove-mine@b.com");
    const theirs = await signedInUser("remove-theirs@b.com");
    const theirItem = await createItem(theirs.userId);
    const theirShirt = await tagIdByName(theirs.userId, "shirt");
    await db
      .insert(itemTags)
      .values({ itemId: theirItem, tagId: theirShirt, source: "user" });

    const refused = await DELETE(
      routeRequest(tagUrl(theirItem, theirShirt), {
        sessionToken: mine.token,
      }),
      routeContext({ itemId: theirItem, tagId: theirShirt }),
    );

    expect(refused.status).toBe(404);
    // The tag is still on their piece, which is the point of the assertion.
    expect(await tagIdsOn(theirItem)).toEqual([theirShirt]);
  });

  it("groups what it wrote under the right dimension", async () => {
    // One read back through `listItemTags`, so the route's writes are visible
    // to the shape the editing screen is drawn from rather than only to a
    // `select` written by this test.
    const { userId, token } = await signedInUser("grouped@b.com");
    const itemId = await createItem(userId);
    const category = await typeIdByName(userId, "Category");
    const shirt = await tagIdByName(userId, "shirt");

    await POST(
      routeJson(tagsUrl(itemId), {
        method: "POST",
        body: { tagId: shirt },
        sessionToken: token,
      }),
      routeContext({ itemId }),
    );

    const grouped = await listItemTags({ userId, itemId });
    expect(grouped.ok).toBe(true);
    if (!grouped.ok) return;
    expect(grouped.value[category].map((tag) => tag.name)).toEqual(["shirt"]);
    // Set by the user, because the user is who called the route (FR-5.14).
    expect(grouped.value[category][0].source).toBe("user");
  });
});

describe("naming a piece through PATCH /api/items/[itemId]", () => {
  beforeEach(async () => {
    await resetTestDb();
  });

  it("saves a name, and clears it back to the derived one", async () => {
    const { userId, token } = await signedInUser("name@b.com");
    const itemId = await createItem(userId);

    const named = await PATCH(
      routeJson(`${APP_ORIGIN}/api/items/${itemId}`, {
        method: "PATCH",
        body: { name: "The linen one" },
        sessionToken: token,
      }),
      routeContext({ itemId }),
    );
    expect(named.status).toBe(204);
    expect(await nameOf(itemId)).toBe("The linen one");

    // FR-2.5. An emptied field is `null`, not `""` — `toItemSummary` tests
    // for a blank name and a second spelling of "unnamed" is how the grid and
    // the detail screen come to disagree about what a piece is called.
    const cleared = await PATCH(
      routeJson(`${APP_ORIGIN}/api/items/${itemId}`, {
        method: "PATCH",
        body: { name: "   " },
        sessionToken: token,
      }),
      routeContext({ itemId }),
    );
    expect(cleared.status).toBe(204);
    expect(await nameOf(itemId)).toBeNull();
  });

  it("refuses a name on another account's piece", async () => {
    const mine = await signedInUser("name-mine@b.com");
    const theirs = await signedInUser("name-theirs@b.com");
    const theirItem = await createItem(theirs.userId);

    const refused = await PATCH(
      routeJson(`${APP_ORIGIN}/api/items/${theirItem}`, {
        method: "PATCH",
        body: { name: "mine now" },
        sessionToken: mine.token,
      }),
      routeContext({ itemId: theirItem }),
    );

    expect(refused.status).toBe(404);
    expect(await nameOf(theirItem)).toBeNull();
  });

  it("refuses a rename and an archive in one request", async () => {
    // Two writes with no transaction around them would report one status for
    // two outcomes (HARDENING H36's shape). No screen sends both.
    const { userId, token } = await signedInUser("both@b.com");
    const itemId = await createItem(userId);

    const refused = await PATCH(
      routeJson(`${APP_ORIGIN}/api/items/${itemId}`, {
        method: "PATCH",
        body: { name: "renamed", archived: true },
        sessionToken: token,
      }),
      routeContext({ itemId }),
    );

    expect(refused.status).toBe(400);
    expect(await nameOf(itemId)).toBeNull();
  });

  it("still archives when the body says only that", async () => {
    // The handler grew a second property; this is the assertion that the
    // first one still works, which is the regression a shared PATCH invites.
    const { userId, token } = await signedInUser("archive-still@b.com");
    const itemId = await createItem(userId);

    const archived = await PATCH(
      routeJson(`${APP_ORIGIN}/api/items/${itemId}`, {
        method: "PATCH",
        body: { archived: true },
        sessionToken: token,
      }),
      routeContext({ itemId }),
    );
    expect(archived.status).toBe(204);

    const [row] = await db
      .select({ archivedAt: items.archivedAt })
      .from(items)
      .where(eq(items.id, itemId));
    expect(row.archivedAt).not.toBeNull();
  });
});
