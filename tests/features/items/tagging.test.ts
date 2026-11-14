import { and, asc, eq, sql } from "drizzle-orm";
import { beforeEach, describe, expect, it } from "vitest";

import { db } from "../../../src/db";
import { itemTags, items, tagTypes, tags, users } from "../../../src/db/schema";
import {
  addItemTag,
  listItemTags,
  removeItemTag,
  replaceItemTag,
} from "../../../src/features/items/tagging";
import { seedVocabulary } from "../../../src/features/vocabulary/seed";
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

async function typeIdByName(userId: string, name: string): Promise<string> {
  const [row] = await db
    .select({ id: tagTypes.id })
    .from(tagTypes)
    .where(and(eq(tagTypes.userId, userId), eq(tagTypes.name, name)));
  if (row === undefined) {
    throw new Error(`no tag type named ${name}`);
  }
  return row.id;
}

async function tagIdByName(
  userId: string,
  tagTypeId: string,
  name: string,
): Promise<string> {
  const [row] = await db
    .select({ id: tags.id })
    .from(tags)
    .where(
      and(
        eq(tags.userId, userId),
        eq(tags.tagTypeId, tagTypeId),
        eq(tags.name, name),
      ),
    );
  if (row === undefined) {
    throw new Error(`no tag named ${name}`);
  }
  return row.id;
}

async function createTag(
  userId: string,
  tagTypeId: string,
  name: string,
): Promise<string> {
  const [row] = await db
    .insert(tags)
    .values({ userId, tagTypeId, name })
    .returning({ id: tags.id });
  return row.id;
}

async function createType(
  userId: string,
  name: string,
  overrides: {
    multiValue?: boolean;
    hidden?: boolean;
    appliesToItems?: boolean;
    position?: number;
  } = {},
): Promise<string> {
  const [row] = await db
    .insert(tagTypes)
    .values({
      userId,
      name,
      multiValue: overrides.multiValue ?? true,
      hidden: overrides.hidden ?? false,
      appliesToItems: overrides.appliesToItems ?? true,
      position: overrides.position ?? 50,
    })
    .returning({ id: tagTypes.id });
  return row.id;
}

/**
 * The tag ids of one type sitting on one piece, read straight from the
 * tables rather than through `listItemTags` — so an assertion about what was
 * written cannot be satisfied by a bug in the read path.
 */
async function tagsOnItem(
  itemId: string,
  tagTypeId: string,
): Promise<string[]> {
  const rows = await db
    .select({ id: tags.id })
    .from(itemTags)
    .innerJoin(tags, eq(tags.id, itemTags.tagId))
    .where(and(eq(itemTags.itemId, itemId), eq(tags.tagTypeId, tagTypeId)))
    .orderBy(asc(tags.name), asc(tags.id));
  return rows.map((row) => row.id);
}

/** Every link on one piece, with its source. */
async function linksOnItem(
  itemId: string,
): Promise<Array<{ tagId: string; source: string }>> {
  return db
    .select({ tagId: itemTags.tagId, source: itemTags.source })
    .from(itemTags)
    .where(eq(itemTags.itemId, itemId))
    .orderBy(asc(itemTags.tagId));
}

/**
 * Counts the statements a block sends to Postgres, by wrapping the pool's own
 * `query` for the duration.
 *
 * `listItemTags` must read the whole grouping in **one** statement, not a
 * query per tag type: a count or a fetch per type is an N+1 whose cost grows
 * with the vocabulary, which is exactly what NFR-2.2 forbids. Asserting the
 * number is the only way to notice the day somebody turns the join into a
 * loop, because the returned values are identical either way. Same device as
 * `tests/features/vocabulary/tag-types.test.ts`.
 */
async function countQueries<T>(
  run: () => Promise<T>,
): Promise<{ result: T; queries: number }> {
  const client = db.$client as unknown as {
    query: (...args: never[]) => unknown;
  };
  const owned = Object.prototype.hasOwnProperty.call(client, "query");
  const original = client.query;
  let queries = 0;
  client.query = function counted(this: unknown, ...args: never[]) {
    queries += 1;
    return original.apply(this, args);
  };
  try {
    const result = await run();
    return { result, queries };
  } finally {
    if (owned) {
      client.query = original;
    } else {
      delete (client as Partial<typeof client>).query;
    }
  }
}

const MISSING_UUID = "00000000-0000-0000-0000-0000000000ff";

describe("tagging a piece", () => {
  let userId: string;
  let otherUserId: string;
  let itemId: string;
  let categoryId: string;
  let colourId: string;
  let styleId: string;
  let shirtId: string;
  let tshirtId: string;

  beforeEach(async () => {
    await resetTestDb();
    userId = await createUser("owner@example.com");
    otherUserId = await createUser("stranger@example.com");
    itemId = await createItem(userId);
    categoryId = await typeIdByName(userId, "Category");
    colourId = await typeIdByName(userId, "Colour");
    styleId = await typeIdByName(userId, "Style");
    shirtId = await tagIdByName(userId, categoryId, "shirt");
    tshirtId = await tagIdByName(userId, categoryId, "t-shirt");
  });

  it("adds a tag to a piece", async () => {
    const result = await addItemTag({ userId, itemId, tagId: shirtId });

    expect(result.ok).toBe(true);
    expect(await tagsOnItem(itemId, categoryId)).toEqual([shirtId]);
  });

  it("records who set it — user or autofill", async () => {
    const beige = await createTag(userId, colourId, "beige");
    await addItemTag({ userId, itemId, tagId: shirtId });
    await addItemTag({ userId, itemId, tagId: beige, source: "auto" });

    const links = await linksOnItem(itemId);
    expect(
      links.find((link) => link.tagId === shirtId)?.source,
    ).toBe("user");
    expect(links.find((link) => link.tagId === beige)?.source).toBe("auto");
  });

  it("adding a tag twice is idempotent", async () => {
    const beige = await createTag(userId, colourId, "beige");
    await addItemTag({ userId, itemId, tagId: beige });
    const again = await addItemTag({ userId, itemId, tagId: beige });

    expect(again.ok).toBe(true);
    expect(await tagsOnItem(itemId, colourId)).toEqual([beige]);
  });

  it("adding the same tag twice in a one-value type is idempotent, not a replace", async () => {
    await addItemTag({ userId, itemId, tagId: shirtId });
    const again = await addItemTag({ userId, itemId, tagId: shirtId });

    expect(again).toEqual({ ok: true, value: undefined });
    expect(await tagsOnItem(itemId, categoryId)).toEqual([shirtId]);
  });

  it("re-adding a user-set tag as autofill does not relabel it", async () => {
    await addItemTag({ userId, itemId, tagId: shirtId });
    const again = await addItemTag({
      userId,
      itemId,
      tagId: shirtId,
      source: "auto",
    });

    expect(again.ok).toBe(true);
    expect(await linksOnItem(itemId)).toEqual([
      { tagId: shirtId, source: "user" },
    ]);
  });

  it("adds several tags from a several-values type", async () => {
    const beige = await createTag(userId, colourId, "beige");
    const cream = await createTag(userId, colourId, "cream");

    expect((await addItemTag({ userId, itemId, tagId: beige })).ok).toBe(true);
    expect((await addItemTag({ userId, itemId, tagId: cream })).ok).toBe(true);

    const colourTags = await tagsOnItem(itemId, colourId);
    expect(colourTags).toHaveLength(2);
    expect([...colourTags].sort()).toEqual([beige, cream].sort());
  });

  // FR-5.7 on a one-value type
  it("refuses a second tag in a one-value type, asking for replace", async () => {
    await addItemTag({ userId, itemId, tagId: shirtId });
    const result = await addItemTag({ userId, itemId, tagId: tshirtId });

    expect(result.ok).toBe(false);
    expect(!result.ok && result.error).toBe("needs_replace");
    // The refusal writes nothing: the value the user set is still the value.
    expect(await tagsOnItem(itemId, categoryId)).toEqual([shirtId]);
  });

  it("refuses a second tag in a one-value type even when autofill asks", async () => {
    await addItemTag({ userId, itemId, tagId: shirtId });
    const result = await addItemTag({
      userId,
      itemId,
      tagId: tshirtId,
      source: "auto",
    });

    expect(!result.ok && result.error).toBe("needs_replace");
    expect(await linksOnItem(itemId)).toEqual([
      { tagId: shirtId, source: "user" },
    ]);
  });

  it("the one-value rule is per type, not per piece", async () => {
    const beige = await createTag(userId, colourId, "beige");
    await addItemTag({ userId, itemId, tagId: shirtId });

    // A second Category is refused; a Colour on the same piece is not.
    expect(
      (await addItemTag({ userId, itemId, tagId: tshirtId })).ok,
    ).toBe(false);
    expect((await addItemTag({ userId, itemId, tagId: beige })).ok).toBe(true);
  });

  it("the one-value rule is per piece, not per account", async () => {
    const otherItemId = await createItem(userId);
    await addItemTag({ userId, itemId, tagId: shirtId });

    expect(
      (await addItemTag({ userId, itemId: otherItemId, tagId: tshirtId })).ok,
    ).toBe(true);
    expect(await tagsOnItem(otherItemId, categoryId)).toEqual([tshirtId]);
  });

  // The one-value rule is read-then-write, so without a lock on the piece
  // two simultaneous adds each see an empty type and both land — leaving the
  // state FR-5.7 forbids, created by the function whose job is to prevent it.
  //
  // **The pool has to be warmed first, and that is the whole reason this test
  // discriminates.** Written without the warm-up it passed with the lock
  // removed (measured): every statement so far in this file has been
  // sequential, so the pool holds exactly one idle client, the first
  // transaction takes it, and the second pays a fresh connection's ~14 ms
  // handshake — by which time the first has committed and the race the test
  // means to run has not happened. Three concurrent statements leave three
  // idle clients, and then both transactions start at once.
  it("two simultaneous adds into a one-value type cannot both land", async () => {
    await Promise.all([
      db.execute(sql`select 1`),
      db.execute(sql`select 1`),
      db.execute(sql`select 1`),
    ]);

    const [first, second] = await Promise.all([
      addItemTag({ userId, itemId, tagId: shirtId }),
      addItemTag({ userId, itemId, tagId: tshirtId }),
    ]);

    const outcomes = [first, second].map((result) =>
      result.ok ? "ok" : result.error,
    );
    expect(outcomes.filter((outcome) => outcome === "ok")).toHaveLength(1);
    expect(outcomes.filter((outcome) => outcome === "needs_replace")).toHaveLength(1);
    expect(await tagsOnItem(itemId, categoryId)).toHaveLength(1);
  });

  it("replaceItemTag swaps the value in a one-value type", async () => {
    await addItemTag({ userId, itemId, tagId: shirtId });
    const result = await replaceItemTag({
      userId,
      itemId,
      tagTypeId: categoryId,
      tagId: tshirtId,
    });

    expect(result.ok).toBe(true);
    expect(await tagsOnItem(itemId, categoryId)).toEqual([tshirtId]);
  });

  it("replaceItemTag with null clears the type", async () => {
    await addItemTag({ userId, itemId, tagId: shirtId });
    const result = await replaceItemTag({
      userId,
      itemId,
      tagTypeId: categoryId,
      tagId: null,
    });

    expect(result.ok).toBe(true);
    expect(await tagsOnItem(itemId, categoryId)).toHaveLength(0);
  });

  it("replaceItemTag touches no other type's tags", async () => {
    const beige = await createTag(userId, colourId, "beige");
    await addItemTag({ userId, itemId, tagId: shirtId });
    await addItemTag({ userId, itemId, tagId: beige });

    await replaceItemTag({
      userId,
      itemId,
      tagTypeId: categoryId,
      tagId: tshirtId,
    });

    expect(await tagsOnItem(itemId, categoryId)).toEqual([tshirtId]);
    expect(await tagsOnItem(itemId, colourId)).toEqual([beige]);
  });

  it("replaceItemTag collapses a several-values type to exactly one", async () => {
    const beige = await createTag(userId, colourId, "beige");
    const cream = await createTag(userId, colourId, "cream");
    const black = await createTag(userId, colourId, "black");
    await addItemTag({ userId, itemId, tagId: beige });
    await addItemTag({ userId, itemId, tagId: cream });

    const result = await replaceItemTag({
      userId,
      itemId,
      tagTypeId: colourId,
      tagId: black,
    });

    expect(result.ok).toBe(true);
    expect(await tagsOnItem(itemId, colourId)).toEqual([black]);
  });

  it("replaceItemTag refuses a tag that lives in another type", async () => {
    const beige = await createTag(userId, colourId, "beige");
    const result = await replaceItemTag({
      userId,
      itemId,
      tagTypeId: categoryId,
      tagId: beige,
    });

    expect(!result.ok && result.error).toBe("tag_not_found");
    expect(await linksOnItem(itemId)).toHaveLength(0);
  });

  it("replaceItemTag on a type that does not exist writes nothing", async () => {
    const otherColourId = await typeIdByName(otherUserId, "Colour");
    const strangersType = await replaceItemTag({
      userId,
      itemId,
      tagTypeId: otherColourId,
      tagId: null,
    });
    const noSuchType = await replaceItemTag({
      userId,
      itemId,
      tagTypeId: MISSING_UUID,
      tagId: null,
    });

    expect(!strangersType.ok && strangersType.error).toBe("tag_not_found");
    expect(!noSuchType.ok && noSuchType.error).toBe("tag_not_found");
  });

  // Review Focus 1, the second half. Reachable today: Task 2 deliberately
  // keeps existing pairs when a type is narrowed to one value.
  describe("a one-value type that already holds two tags", () => {
    let beige: string;
    let cream: string;
    let black: string;

    beforeEach(async () => {
      beige = await createTag(userId, colourId, "beige");
      cream = await createTag(userId, colourId, "cream");
      black = await createTag(userId, colourId, "black");
      await addItemTag({ userId, itemId, tagId: beige });
      await addItemTag({ userId, itemId, tagId: cream });
      // The narrowing Task 2 allows, applied straight to the table so this
      // test does not depend on `updateTagType`.
      await db
        .update(tagTypes)
        .set({ multiValue: false })
        .where(eq(tagTypes.id, colourId));
    });

    it("a piece holding two tags in a now-one-value type must choose on the next write", async () => {
      const result = await addItemTag({ userId, itemId, tagId: black });
      expect(!result.ok && result.error).toBe("needs_replace");

      const replaced = await replaceItemTag({
        userId,
        itemId,
        tagTypeId: colourId,
        tagId: black,
      });
      expect(replaced.ok).toBe(true);
      expect(await tagsOnItem(itemId, colourId)).toEqual([black]);
    });

    it("re-adding one of the two it already holds changes nothing", async () => {
      const result = await addItemTag({ userId, itemId, tagId: beige });

      expect(!result.ok && result.error).toBe("needs_replace");
      expect([...(await tagsOnItem(itemId, colourId))].sort()).toEqual(
        [beige, cream].sort(),
      );
    });

    it("listItemTags returns both, because they are really there", async () => {
      const grouped = await listItemTags({ userId, itemId });

      expect(grouped.ok).toBe(true);
      expect(
        grouped.ok ? grouped.value[colourId].map((tag) => tag.id).sort() : [],
      ).toEqual([beige, cream].sort());
    });

    it("removeItemTag is the other way out: one tag removed leaves a legal piece", async () => {
      expect((await removeItemTag({ userId, itemId, tagId: cream })).ok).toBe(
        true,
      );
      expect(await tagsOnItem(itemId, colourId)).toEqual([beige]);
      // One value now rather than two, and the one-value rule still holds:
      // the next add is a `needs_replace`, not an accident.
      const added = await addItemTag({ userId, itemId, tagId: black });
      expect(!added.ok && added.error).toBe("needs_replace");
    });
  });

  it("removes a tag from a piece, keeping the others", async () => {
    const beige = await createTag(userId, colourId, "beige");
    await addItemTag({ userId, itemId, tagId: shirtId });
    await addItemTag({ userId, itemId, tagId: beige });

    const result = await removeItemTag({ userId, itemId, tagId: beige });

    expect(result.ok).toBe(true);
    expect(await linksOnItem(itemId)).toEqual([
      { tagId: shirtId, source: "user" },
    ]);
    // The tag itself survives — removing it from a piece is not deleting it.
    expect(
      await db.select({ id: tags.id }).from(tags).where(eq(tags.id, beige)),
    ).toHaveLength(1);
  });

  it("removing a tag the piece does not carry is not_found", async () => {
    const result = await removeItemTag({ userId, itemId, tagId: shirtId });

    expect(!result.ok && result.error).toBe("not_found");
  });

  it("never removes a link on another user's piece", async () => {
    const strangersItem = await createItem(otherUserId);
    const strangersCategory = await typeIdByName(otherUserId, "Category");
    const strangersShirt = await tagIdByName(
      otherUserId,
      strangersCategory,
      "shirt",
    );
    await addItemTag({
      userId: otherUserId,
      itemId: strangersItem,
      tagId: strangersShirt,
    });

    const result = await removeItemTag({
      userId,
      itemId: strangersItem,
      tagId: strangersShirt,
    });

    expect(!result.ok && result.error).toBe("not_found");
    expect(await linksOnItem(strangersItem)).toHaveLength(1);
  });

  it("groups listItemTags by type, with the type name and source", async () => {
    const beige = await createTag(userId, colourId, "beige");
    const casual = await tagIdByName(userId, styleId, "casual");
    await addItemTag({ userId, itemId, tagId: shirtId });
    await addItemTag({ userId, itemId, tagId: beige, source: "auto" });
    await addItemTag({ userId, itemId, tagId: casual });

    const grouped = await listItemTags({ userId, itemId });
    if (!grouped.ok) {
      throw new Error("expected ok");
    }

    expect(grouped.value[categoryId]).toEqual([
      {
        id: shirtId,
        userId,
        tagTypeId: categoryId,
        name: "shirt",
        description: null,
        typeName: "Category",
        source: "user",
      },
    ]);
    expect(grouped.value[colourId]).toEqual([
      {
        id: beige,
        userId,
        tagTypeId: colourId,
        name: "beige",
        description: null,
        typeName: "Colour",
        source: "auto",
      },
    ]);
    expect(grouped.value[styleId].map((tag) => tag.name)).toEqual(["casual"]);
  });

  it("includes types the piece has no tags in, as empty arrays", async () => {
    const seasonId = await createType(userId, "Season");
    await addItemTag({ userId, itemId, tagId: shirtId });

    const grouped = await listItemTags({ userId, itemId });
    if (!grouped.ok) {
      throw new Error("expected ok");
    }

    expect(Object.keys(grouped.value)).toContain(seasonId); // FR-5.13
    expect(grouped.value[seasonId]).toEqual([]);
  });

  it("keys listItemTags in the user's display order, with a total tiebreak", async () => {
    // Two types sharing one position — the state a reorder produces, and the
    // state every seeded row starts in. The ids are **explicit and chosen**
    // so that id order is the reverse of insertion order: with the `id`
    // tiebreak the pair reads low-then-high, and without it Postgres hands
    // back heap order, which is high-then-low. A random pair of uuids would
    // make this assertion a coin toss, which is the shape that has already
    // passed falsely twice in this project.
    const high = "ffffffff-ffff-4fff-8fff-ffffffffffff";
    const low = "00000000-0000-4000-8000-000000000001";
    await db.insert(tagTypes).values([
      { id: high, userId, name: "Fit", position: 9 },
      { id: low, userId, name: "Fabric", position: 9 },
    ]);

    const grouped = await listItemTags({ userId, itemId });
    if (!grouped.ok) {
      throw new Error("expected ok");
    }

    const keys = Object.keys(grouped.value);
    expect(keys[0]).toBe(categoryId);
    expect(keys[1]).toBe(colourId);
    expect(keys.slice(-2)).toEqual([low, high]);
  });

  it("orders the tags inside a group by name, not by id", async () => {
    // The ids are **explicit and chosen** so that id order and name order
    // disagree: "cream" gets the low id, "beige" the high one. Measured
    // rather than assumed — written with random ids, dropping the
    // `lower(name)` ordering failed this test on only two runs out of three,
    // because the remaining `id` tiebreak then matched the name order about
    // half the time.
    const cream = "00000000-0000-4000-8000-00000000000c";
    const beige = "ffffffff-ffff-4fff-8fff-fffffffffffb";
    await db.insert(tags).values([
      { id: cream, userId, tagTypeId: colourId, name: "cream" },
      { id: beige, userId, tagTypeId: colourId, name: "beige" },
    ]);
    await addItemTag({ userId, itemId, tagId: cream });
    await addItemTag({ userId, itemId, tagId: beige });

    const grouped = await listItemTags({ userId, itemId });
    if (!grouped.ok) {
      throw new Error("expected ok");
    }

    expect(grouped.value[colourId].map((tag) => tag.name)).toEqual([
      "beige",
      "cream",
    ]);
  });

  it("omits hidden types", async () => {
    const beige = await createTag(userId, colourId, "beige");
    await addItemTag({ userId, itemId, tagId: beige });
    await db
      .update(tagTypes)
      .set({ hidden: true })
      .where(eq(tagTypes.id, colourId));

    const grouped = await listItemTags({ userId, itemId });
    if (!grouped.ok) {
      throw new Error("expected ok");
    }

    expect(Object.keys(grouped.value)).not.toContain(colourId);
    expect(Object.keys(grouped.value)).toContain(categoryId);
  });

  it("omits types that do not apply to items", async () => {
    const occasionId = await createType(userId, "Occasion", {
      appliesToItems: false,
    });

    const grouped = await listItemTags({ userId, itemId });
    if (!grouped.ok) {
      throw new Error("expected ok");
    }

    expect(Object.keys(grouped.value)).not.toContain(occasionId);
  });

  // FR-5.8. The write refuses what the read would hide, so no row can exist
  // that no screen shows and no user can remove.
  it("refuses a tag from a dimension that does not apply to items", async () => {
    const occasionId = await createType(userId, "Occasion", {
      appliesToItems: false,
    });
    const wedding = await createTag(userId, occasionId, "wedding");

    const added = await addItemTag({ userId, itemId, tagId: wedding });
    const replaced = await replaceItemTag({
      userId,
      itemId,
      tagTypeId: occasionId,
      tagId: wedding,
    });

    expect(!added.ok && added.error).toBe("tag_not_found");
    expect(!replaced.ok && replaced.error).toBe("tag_not_found");
    expect(await linksOnItem(itemId)).toHaveLength(0);
  });

  // FR-5.4. Hiding is reversible and keeps its data, so unlike
  // `appliesToItems` it must not block a write — otherwise unhiding could not
  // restore what was there.
  it("a hidden type is still writable, and its tags reappear when unhidden", async () => {
    const beige = await createTag(userId, colourId, "beige");
    await db
      .update(tagTypes)
      .set({ hidden: true })
      .where(eq(tagTypes.id, colourId));

    expect((await addItemTag({ userId, itemId, tagId: beige })).ok).toBe(true);

    await db
      .update(tagTypes)
      .set({ hidden: false })
      .where(eq(tagTypes.id, colourId));
    const grouped = await listItemTags({ userId, itemId });

    expect(
      grouped.ok ? grouped.value[colourId].map((tag) => tag.id) : [],
    ).toEqual([beige]);
  });

  it("reads the whole grouping in one statement", async () => {
    // A vocabulary of some size, so an N+1 would be visibly more than one.
    for (let index = 0; index < 8; index++) {
      await createType(userId, `Extra ${index}`, { position: 10 + index });
    }
    const beige = await createTag(userId, colourId, "beige");
    await addItemTag({ userId, itemId, tagId: shirtId });
    await addItemTag({ userId, itemId, tagId: beige });

    const { result, queries } = await countQueries(() =>
      listItemTags({ userId, itemId }),
    );

    expect(result.ok).toBe(true);
    expect(Object.keys(result.ok ? result.value : {})).toHaveLength(13);
    expect(queries).toBe(1);
  });

  it("orders a built-in type's tags in their shipped order, not alphabetically", async () => {
    // Style ships as casual, formal, business, athletic, … so `position` and
    // `lower(name)` disagree here: by position it is casual then athletic, by
    // name athletic then casual. The vocabulary's own order is the one the
    // user arranged, so it wins and the name only breaks a tie within it.
    const casual = await tagIdByName(userId, styleId, "casual");
    const athletic = await tagIdByName(userId, styleId, "athletic");
    await addItemTag({ userId, itemId, tagId: athletic });
    await addItemTag({ userId, itemId, tagId: casual });

    const grouped = await listItemTags({ userId, itemId });
    if (!grouped.ok) {
      throw new Error("expected ok");
    }

    expect(grouped.value[styleId].map((tag) => tag.name)).toEqual([
      "casual",
      "athletic",
    ]);
  });

  it("reads only this piece's tags, not the account's", async () => {
    const sibling = await createItem(userId);
    const beige = await createTag(userId, colourId, "beige");
    await addItemTag({ userId, itemId, tagId: shirtId });
    await addItemTag({ userId, itemId: sibling, tagId: beige });
    await addItemTag({ userId, itemId: sibling, tagId: tshirtId });

    const grouped = await listItemTags({ userId, itemId });
    if (!grouped.ok) {
      throw new Error("expected ok");
    }

    expect(grouped.value[categoryId].map((tag) => tag.id)).toEqual([shirtId]);
    expect(grouped.value[colourId]).toEqual([]);
  });

  it("never reads another user's tags into the grouping", async () => {
    // Same tag type name on both accounts, both seeded: the grouping must
    // contain only this account's.
    const strangersCategory = await typeIdByName(otherUserId, "Category");
    const grouped = await listItemTags({ userId, itemId });
    if (!grouped.ok) {
      throw new Error("expected ok");
    }

    expect(Object.keys(grouped.value)).not.toContain(strangersCategory);
    expect(Object.keys(grouped.value)).toHaveLength(5);
  });

  it("refuses a tag belonging to another user", async () => {
    const strangersCategory = await typeIdByName(otherUserId, "Category");
    const strangersShirt = await tagIdByName(
      otherUserId,
      strangersCategory,
      "shirt",
    );

    const result = await addItemTag({
      userId,
      itemId,
      tagId: strangersShirt,
    });

    expect(!result.ok && result.error).toBe("tag_not_found");
    expect(await linksOnItem(itemId)).toHaveLength(0);
  });

  it("refuses a piece belonging to another user", async () => {
    const strangersItem = await createItem(otherUserId);

    const result = await addItemTag({
      userId,
      itemId: strangersItem,
      tagId: shirtId,
    });

    expect(!result.ok && result.error).toBe("item_not_found");
    expect(await linksOnItem(strangersItem)).toHaveLength(0);
  });

  it("a piece that does not exist and a stranger's piece answer alike", async () => {
    const strangersItem = await createItem(otherUserId);

    const stranger = await addItemTag({
      userId,
      itemId: strangersItem,
      tagId: shirtId,
    });
    const missing = await addItemTag({
      userId,
      itemId: MISSING_UUID,
      tagId: shirtId,
    });

    expect(stranger).toEqual(missing);
    expect(!missing.ok && missing.error).toBe("item_not_found");
  });

  it("listItemTags refuses another user's piece", async () => {
    const strangersItem = await createItem(otherUserId);

    const stranger = await listItemTags({ userId, itemId: strangersItem });
    const missing = await listItemTags({ userId, itemId: MISSING_UUID });

    expect(!stranger.ok && stranger.error).toBe("item_not_found");
    expect(stranger).toEqual(missing);
  });

  it("listItemTags answers an account with every type hidden, not item_not_found", async () => {
    await db
      .update(tagTypes)
      .set({ hidden: true })
      .where(eq(tagTypes.userId, userId));

    const grouped = await listItemTags({ userId, itemId });

    expect(grouped).toEqual({ ok: true, value: {} });
  });

  // A malformed id reaches Postgres as SQLSTATE 22P02 and escapes a route as
  // a 500 — `src/shared/uuid.ts` exists for exactly this.
  it("a malformed id is not_found, never a thrown 22P02", async () => {
    await expect(
      addItemTag({ userId, itemId: "not-a-uuid", tagId: shirtId }),
    ).resolves.toEqual({ ok: false, error: "item_not_found" });
    await expect(
      addItemTag({ userId, itemId, tagId: "not-a-uuid" }),
    ).resolves.toEqual({ ok: false, error: "tag_not_found" });
    await expect(
      replaceItemTag({
        userId,
        itemId,
        tagTypeId: "not-a-uuid",
        tagId: null,
      }),
    ).resolves.toEqual({ ok: false, error: "tag_not_found" });
    await expect(
      replaceItemTag({
        userId,
        itemId,
        tagTypeId: categoryId,
        tagId: "not-a-uuid",
      }),
    ).resolves.toEqual({ ok: false, error: "tag_not_found" });
    await expect(
      removeItemTag({ userId, itemId: "not-a-uuid", tagId: shirtId }),
    ).resolves.toEqual({ ok: false, error: "not_found" });
    await expect(
      removeItemTag({ userId, itemId, tagId: "not-a-uuid" }),
    ).resolves.toEqual({ ok: false, error: "not_found" });
    await expect(
      listItemTags({ userId, itemId: "not-a-uuid" }),
    ).resolves.toEqual({ ok: false, error: "item_not_found" });
  });
});
