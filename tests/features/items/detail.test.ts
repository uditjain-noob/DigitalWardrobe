import { and, eq } from "drizzle-orm";
import { beforeEach, describe, expect, it } from "vitest";

import { db } from "../../../src/db";
import { itemTags, items, tagTypes, tags, users } from "../../../src/db/schema";
import { getItem, renameItem } from "../../../src/features/items/detail";
import { seedVocabulary } from "../../../src/features/vocabulary/seed";
import { resetTestDb } from "../../helpers/db";

/**
 * **One piece, read on its own** — what the piece screen and the editing
 * screen are drawn from (plan 2 Task 12, FR-7.10, FR-8.1, FR-2.5).
 *
 * `getItem` is a new ownership boundary: two screens exist behind it, and it
 * is the only thing deciding whether they exist for a given id. So the test
 * is mostly about the three ways of not finding a piece being one way —
 * somebody else's, never issued, and not an id at all — because a `select`
 * that forgot `user_id` would still pass every assertion about a piece the
 * caller owns.
 */

async function createUser(email: string): Promise<string> {
  const [row] = await db
    .insert(users)
    .values({
      email,
      passwordHash: "not-a-real-hash",
      emailVerifiedAt: new Date(),
    })
    .returning({ id: users.id });
  await seedVocabulary(row.id);
  return row.id;
}

async function createItem(userId: string): Promise<string> {
  const [row] = await db
    .insert(items)
    .values({ userId })
    .returning({ id: items.id });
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

/** Puts a value in the qualifier dimension, whose first tag Colour has none. */
async function createColour(userId: string, name: string): Promise<string> {
  const [type] = await db
    .select({ id: tagTypes.id })
    .from(tagTypes)
    .where(and(eq(tagTypes.userId, userId), eq(tagTypes.name, "Colour")));
  const [row] = await db
    .insert(tags)
    .values({ userId, tagTypeId: type.id, name })
    .returning({ id: tags.id });
  return row.id;
}

describe("getItem", () => {
  beforeEach(async () => {
    await resetTestDb();
  });

  it("names the piece from its own tags, as every list does", async () => {
    const userId = await createUser("detail@b.com");
    const itemId = await createItem(userId);
    await db.insert(itemTags).values([
      { itemId, tagId: await tagIdByName(userId, "shirt"), source: "user" },
      { itemId, tagId: await createColour(userId, "beige"), source: "user" },
    ]);

    const found = await getItem({ userId, itemId });
    expect(found.ok).toBe(true);
    if (!found.ok) return;

    // FR-2.5, through the same projection `queryItems` uses — so the piece is
    // called the same thing on its own screen as on the tile that opened it.
    expect(found.value.displayName).toBe("Beige shirt");
    // And the user's own name is reported separately, because an empty field
    // has to stay expressible: it means "no name of my own", not "the derived
    // name, frozen".
    expect(found.value.name).toBeNull();
    expect(found.value.archived).toBe(false);
  });

  it("prefers the name the user typed", async () => {
    const userId = await createUser("named@b.com");
    const itemId = await createItem(userId);
    await db.insert(itemTags).values({
      itemId,
      tagId: await tagIdByName(userId, "shirt"),
      source: "user",
    });

    const renamed = await renameItem({ userId, itemId, name: "The linen one" });
    expect(renamed.ok).toBe(true);

    const found = await getItem({ userId, itemId });
    expect(found.ok).toBe(true);
    if (!found.ok) return;
    expect(found.value.name).toBe("The linen one");
    expect(found.value.displayName).toBe("The linen one");
  });

  it("gives the same answer for a stranger's piece, a missing one, and a non-id", async () => {
    const mine = await createUser("mine-detail@b.com");
    const theirs = await createUser("theirs-detail@b.com");
    const theirItem = await createItem(theirs);

    for (const itemId of [
      theirItem,
      "ffffffff-ffff-4fff-8fff-ffffffffffff",
      "not-an-id",
    ]) {
      const found = await getItem({ userId: mine, itemId });
      expect(found.ok, itemId).toBe(false);
      if (found.ok) continue;
      expect(found.error).toBe("not_found");
    }
  });
});

describe("renameItem", () => {
  beforeEach(async () => {
    await resetTestDb();
  });

  it("stores a blank name as null, so the derivation fires again", async () => {
    const userId = await createUser("blank@b.com");
    const itemId = await createItem(userId);

    await renameItem({ userId, itemId, name: "something" });
    const cleared = await renameItem({ userId, itemId, name: "   " });
    expect(cleared.ok).toBe(true);

    const [row] = await db
      .select({ name: items.name })
      .from(items)
      .where(eq(items.id, itemId));
    // `""` would read as "named" to anything that only checks for `null` and
    // as "unnamed" to `toItemSummary`, and one of those is wrong whichever
    // way it is written.
    expect(row.name).toBeNull();
  });

  it("leaves the user's own spacing alone otherwise", async () => {
    // Not sanitised beyond the blank test: the name is the user's text
    // (CLAUDE.md), and only a name made entirely of whitespace is refused.
    const userId = await createUser("spacing@b.com");
    const itemId = await createItem(userId);
    await renameItem({ userId, itemId, name: " The linen one " });

    const [row] = await db
      .select({ name: items.name })
      .from(items)
      .where(eq(items.id, itemId));
    expect(row.name).toBe(" The linen one ");
  });

  it("refuses another account's piece, and changes nothing", async () => {
    const mine = await createUser("rename-mine@b.com");
    const theirs = await createUser("rename-theirs@b.com");
    const theirItem = await createItem(theirs);
    await renameItem({ userId: theirs, itemId: theirItem, name: "theirs" });

    const refused = await renameItem({
      userId: mine,
      itemId: theirItem,
      name: "mine now",
    });
    expect(refused.ok).toBe(false);
    if (refused.ok) return;
    expect(refused.error).toBe("not_found");

    const [row] = await db
      .select({ name: items.name })
      .from(items)
      .where(eq(items.id, theirItem));
    expect(row.name).toBe("theirs");
  });
});
