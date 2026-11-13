import { and, asc, eq, sql } from "drizzle-orm";
import { beforeEach, describe, expect, it } from "vitest";

import { db } from "../../../src/db";
import { itemTags, items, tagTypes, tags, users } from "../../../src/db/schema";
import { registerAccount } from "../../../src/features/accounts/register";
import { seedVocabulary } from "../../../src/features/vocabulary/seed";
import type { TagType } from "../../../src/features/vocabulary/types";
import { resetTestDb } from "../../helpers/db";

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
 * Every tag type the account owns, in display order (`position`) — the order
 * `seedVocabulary` shipped them in.
 */
async function listTypes(userId: string): Promise<TagType[]> {
  return db
    .select({
      id: tagTypes.id,
      userId: tagTypes.userId,
      name: tagTypes.name,
      description: tagTypes.description,
      builtin: tagTypes.builtin,
      hidden: tagTypes.hidden,
      position: tagTypes.position,
      multiValue: tagTypes.multiValue,
      appliesToItems: tagTypes.appliesToItems,
      appliesToOutfits: tagTypes.appliesToOutfits,
      autofillSuggest: tagTypes.autofillSuggest,
      autofillInvent: tagTypes.autofillInvent,
    })
    .from(tagTypes)
    .where(eq(tagTypes.userId, userId))
    .orderBy(asc(tagTypes.position));
}

/**
 * The tags inside one named type, in the order they were shipped.
 *
 * Ordered by `tags.position` rather than by `created_at`: every seeded row is
 * written in one transaction and `now()` is the transaction timestamp, so all
 * twelve Category tags share a `created_at` to the microsecond. Without a
 * `position` column the shipped garment order below would only ever be
 * Postgres's incidental heap order, which is not an order at all.
 */
async function tagsIn(
  userId: string,
  typeName: string,
): Promise<Array<{ id: string; name: string }>> {
  const [type] = await db
    .select({ id: tagTypes.id })
    .from(tagTypes)
    .where(and(eq(tagTypes.userId, userId), eq(tagTypes.name, typeName)));
  return db
    .select({ id: tags.id, name: tags.name })
    .from(tags)
    .where(and(eq(tags.userId, userId), eq(tags.tagTypeId, type.id)))
    .orderBy(asc(tags.position));
}

describe("seedVocabulary", () => {
  let userId: string;
  let types: TagType[];

  const byName = (name: string): TagType => {
    const found = types.find((type) => type.name === name);
    if (!found) {
      throw new Error(`no seeded type named ${name}`);
    }
    return found;
  };

  beforeEach(async () => {
    await resetTestDb();
    userId = await createUser("owner@example.com");
    await seedVocabulary(userId);
    types = await listTypes(userId);
  });

  it("seeds five types for a new account", async () => {
    expect(types.map((t) => t.name)).toEqual([
      "Category",
      "Colour",
      "Pattern",
      "Style",
      "General",
    ]);
  });

  it("marks all seeded types builtin", async () => {
    expect(types.every((t) => t.builtin)).toBe(true);
  });

  it("gives Category one value and Colour several", async () => {
    expect(byName("Category").multiValue).toBe(false);
    expect(byName("Colour").multiValue).toBe(true);
  });

  it("seeds Category with the twelve shipped garment types", async () => {
    expect((await tagsIn(userId, "Category")).map((t) => t.name)).toEqual([
      "shirt",
      "t-shirt",
      "trousers",
      "jeans",
      "shorts",
      "skirt",
      "dress",
      "jacket",
      "knitwear",
      "shoes",
      "accessory",
      "other",
    ]);
  });

  it("seeds Style with six values", async () => {
    expect(await tagsIn(userId, "Style")).toHaveLength(6);
  });

  it("leaves General empty", async () => {
    expect(await tagsIn(userId, "General")).toHaveLength(0);
  });

  it("seeds automatically when an account is registered", async () => {
    const registered = await registerAccount({
      email: "a@b.com",
      password: "a-good-long-password",
      ip: "1.1.1.1",
    });
    expect(registered.ok).toBe(true);
    const registeredId = registered.ok ? registered.value.userId : "";
    const seeded = await db
      .select()
      .from(tagTypes)
      .where(eq(tagTypes.userId, registeredId));
    expect(seeded).not.toHaveLength(0);
  });

  it("seeds per account, so two users get independent vocabularies", async () => {
    const otherId = await createUser("other@example.com");
    await seedVocabulary(otherId);

    const mine = await listTypes(userId);
    const theirs = await listTypes(otherId);

    expect(theirs.map((t) => t.name)).toEqual(mine.map((t) => t.name));
    // Same names, entirely separate rows (FR-5.16): no id is shared, so
    // renaming one account's Category cannot touch the other's.
    expect(
      theirs.filter((t) => mine.some((m) => m.id === t.id)),
    ).toHaveLength(0);
    expect(theirs.every((t) => t.userId === otherId)).toBe(true);
  });

  it("refuses two types with the same name differing only in case", async () => {
    await db.insert(tagTypes).values({ userId, name: "Season", position: 5 });
    await expect(
      db.insert(tagTypes).values({ userId, name: "season", position: 6 }),
    ).rejects.toThrow();
  });

  it("refuses two tags in one type with names differing only in case", async () => {
    const categoryId = byName("Category").id;
    await expect(
      db
        .insert(tags)
        .values({ userId, tagTypeId: categoryId, name: "Shirt" }),
    ).rejects.toThrow();
  });

  it("allows the same tag name in two different types", async () => {
    // Discriminates the tag index from a too-broad `(userId, lower(name))`:
    // "black" is a plausible Colour *and* a plausible Pattern name.
    const colourId = byName("Colour").id;
    const patternId = byName("Pattern").id;
    await db.insert(tags).values({ userId, tagTypeId: colourId, name: "black" });
    await expect(
      db.insert(tags).values({ userId, tagTypeId: patternId, name: "black" }),
    ).resolves.toBeDefined();
  });

  it("allows two accounts the same type name", async () => {
    // Discriminates the type index from one that ignores `userId`.
    const otherId = await createUser("neighbour@example.com");
    await expect(seedVocabulary(otherId)).resolves.toBeUndefined();
  });

  it("refuses an item tag source the database does not know", async () => {
    const [item] = await db
      .insert(items)
      .values({ userId })
      .returning({ id: items.id });
    const [tag] = await db
      .insert(tags)
      .values({ userId, tagTypeId: byName("Colour").id, name: "beige" })
      .returning({ id: tags.id });

    // Raw SQL on purpose: Drizzle's `text(..., { enum })` is a TypeScript-only
    // narrowing, so this asserts the *database* rejects it.
    await expect(
      db.execute(
        sql`insert into ${itemTags} (item_id, tag_id, source) values (${item.id}, ${tag.id}, 'banana')`,
      ),
    ).rejects.toThrow();
    await expect(
      db.insert(itemTags).values({ itemId: item.id, tagId: tag.id, source: "auto" }),
    ).resolves.toBeDefined();
  });
});
