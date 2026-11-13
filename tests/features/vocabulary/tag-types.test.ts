import { and, asc, eq, inArray, sql } from "drizzle-orm";
import { beforeEach, describe, expect, it } from "vitest";

import { db } from "../../../src/db";
import { itemTags, items, tagTypes, tags, users } from "../../../src/db/schema";
import { seedVocabulary } from "../../../src/features/vocabulary/seed";
import {
  createTagType,
  deleteTagType,
  listTagTypes,
  previewDeleteTagType,
  reorderTagTypes,
  setTagTypeHidden,
  updateTagType,
} from "../../../src/features/vocabulary/tag-types";
import { env } from "../../../src/env";
import { resetTestDb } from "../../helpers/db";

const RULES = {
  multiValue: true,
  appliesToItems: true,
  appliesToOutfits: false,
  autofillSuggest: true,
  autofillInvent: false,
};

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

async function typeRow(tagTypeId: string): Promise<{
  name: string;
  multiValue: boolean;
  hidden: boolean;
  position: number;
  description: string | null;
  autofillSuggest: boolean;
} | undefined> {
  const [row] = await db
    .select({
      name: tagTypes.name,
      multiValue: tagTypes.multiValue,
      hidden: tagTypes.hidden,
      position: tagTypes.position,
      description: tagTypes.description,
      autofillSuggest: tagTypes.autofillSuggest,
    })
    .from(tagTypes)
    .where(eq(tagTypes.id, tagTypeId));
  return row;
}

/** Every tag id inside one type, straight from the table. */
async function tagsIn(tagTypeId: string): Promise<string[]> {
  const rows = await db
    .select({ id: tags.id })
    .from(tags)
    .where(eq(tags.tagTypeId, tagTypeId))
    .orderBy(asc(tags.position), asc(tags.name));
  return rows.map((row) => row.id);
}

/** The tags of one type that sit on one piece. */
async function tagsOnItem(
  itemId: string,
  tagTypeId: string,
): Promise<string[]> {
  const rows = await db
    .select({ id: tags.id })
    .from(itemTags)
    .innerJoin(tags, eq(tags.id, itemTags.tagId))
    .where(and(eq(itemTags.itemId, itemId), eq(tags.tagTypeId, tagTypeId)))
    .orderBy(asc(tags.name));
  return rows.map((row) => row.id);
}

async function createItem(userId: string): Promise<string> {
  const [row] = await db
    .insert(items)
    .values({ userId })
    .returning({ id: items.id });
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

/**
 * Counts the statements a block sends to Postgres, by wrapping the pool's
 * own `query` for the duration.
 *
 * This exists for one assertion — `listTagTypes` must get its `tagCount`
 * from a single statement, not a count per type (an N+1 that grows with the
 * vocabulary, which is exactly what NFR-2.2 forbids). Asserting the number
 * is the only way to notice the day somebody "simplifies" the aggregate into
 * a loop: the returned values are identical either way.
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

describe("tag type use cases", () => {
  let userId: string;
  let otherUserId: string;

  beforeEach(async () => {
    await resetTestDb();
    userId = await createUser("owner@example.com");
    otherUserId = await createUser("stranger@example.com");
  });

  it("creates a type with its rules", async () => {
    const result = await createTagType({
      userId,
      name: "Fabric",
      description: "What it is made of",
      rules: { ...RULES, multiValue: true, autofillInvent: true },
    });

    expect(result.ok).toBe(true);
    if (!result.ok) {
      return;
    }
    expect(result.value.name).toBe("Fabric");
    expect(result.value.description).toBe("What it is made of");
    expect(result.value.multiValue).toBe(true);
    expect(result.value.autofillInvent).toBe(true);
    expect(result.value.builtin).toBe(false);
    expect(result.value.hidden).toBe(false);
    expect(result.value.userId).toBe(userId);

    // The returned row is the stored row, not a hopeful echo of the input.
    const stored = await typeRow(result.value.id);
    expect(stored?.name).toBe("Fabric");
    expect(stored?.multiValue).toBe(true);

    // New types land after the five seeded ones (FR-5.3's display order).
    expect(result.value.position).toBe(5);
  });

  it("refuses a duplicate name, case-insensitively", async () => {
    const seeded = await createTagType({
      userId,
      name: "COLOUR",
      rules: RULES,
    });
    expect(seeded.ok).toBe(false);
    expect(seeded.ok === false && seeded.error).toBe("name_taken");

    await createTagType({ userId, name: "Fabric", rules: RULES });
    const again = await createTagType({
      userId,
      name: "  fabric ",
      rules: RULES,
    });
    expect(again.ok === false && again.error).toBe("name_taken");

    // Refused, not written: the account still has exactly its five seeded
    // types plus the one Fabric.
    const stored = await db
      .select({ name: tagTypes.name })
      .from(tagTypes)
      .where(eq(tagTypes.userId, userId));
    expect(stored).toHaveLength(6);

    // Another account may hold the same name — uniqueness is per account.
    const elsewhere = await createTagType({
      userId: otherUserId,
      name: "Fabric",
      rules: RULES,
    });
    expect(elsewhere.ok).toBe(true);
  });

  it("refuses an empty or whitespace-only name", async () => {
    for (const name of ["", "   ", "\t\n"]) {
      const result = await createTagType({ userId, name, rules: RULES });
      expect(result.ok === false && result.error).toBe("invalid_name");
    }

    const renamed = await updateTagType({
      userId,
      tagTypeId: await typeIdByName(userId, "Style"),
      patch: { name: " " },
    });
    expect(renamed.ok === false && renamed.error).toBe("invalid_name");
    expect((await typeRow(await typeIdByName(userId, "Style")))?.name).toBe(
      "Style",
    );
  });

  it("trims surrounding whitespace from a name", async () => {
    const result = await createTagType({
      userId,
      name: "  Fit  ",
      rules: RULES,
    });
    expect(result.ok && result.value.name).toBe("Fit");
    expect((await typeRow((result.ok && result.value.id) as string))?.name).toBe(
      "Fit",
    );
  });

  it("refuses creation at the type cap", async () => {
    const cap = env.MAX_TAG_TYPES_PER_ACCOUNT;
    const seeded = 5;
    // One short of the cap.
    await db.insert(tagTypes).values(
      Array.from({ length: cap - seeded - 1 }, (_, index) => ({
        userId,
        name: `Filler ${index}`,
        position: seeded + index,
      })),
    );

    const last = await createTagType({ userId, name: "Fabric", rules: RULES });
    expect(last.ok).toBe(true);

    const over = await createTagType({ userId, name: "Fit", rules: RULES });
    expect(over.ok === false && over.error).toBe("type_cap_reached");

    const [counted] = await db
      .select({ total: sql<string>`count(*)` })
      .from(tagTypes)
      .where(eq(tagTypes.userId, userId));
    expect(Number(counted.total)).toBe(cap);

    // The cap is per account: the stranger's own vocabulary is unaffected.
    const elsewhere = await createTagType({
      userId: otherUserId,
      name: "Fit",
      rules: RULES,
    });
    expect(elsewhere.ok).toBe(true);
  });

  it("updates rules independently of name", async () => {
    const tagTypeId = await typeIdByName(userId, "Colour");

    const rulesOnly = await updateTagType({
      userId,
      tagTypeId,
      patch: { autofillSuggest: false, appliesToOutfits: true },
    });
    expect(rulesOnly.ok).toBe(true);
    expect(rulesOnly.ok && rulesOnly.value.name).toBe("Colour");
    expect(rulesOnly.ok && rulesOnly.value.autofillSuggest).toBe(false);
    expect(rulesOnly.ok && rulesOnly.value.appliesToOutfits).toBe(true);
    expect(rulesOnly.ok && rulesOnly.value.multiValue).toBe(true);

    const nameOnly = await updateTagType({
      userId,
      tagTypeId,
      patch: { name: "Shade", description: "Dominant colours" },
    });
    expect(nameOnly.ok && nameOnly.value.name).toBe("Shade");
    expect(nameOnly.ok && nameOnly.value.description).toBe("Dominant colours");
    // The rules set a moment ago survived a name-only patch.
    expect(nameOnly.ok && nameOnly.value.autofillSuggest).toBe(false);
    expect(nameOnly.ok && nameOnly.value.appliesToOutfits).toBe(true);

    // A rename onto another type's name is still refused, by the same index.
    const collide = await updateTagType({
      userId,
      tagTypeId,
      patch: { name: "style" },
    });
    expect(collide.ok === false && collide.error).toBe("name_taken");
    expect((await typeRow(tagTypeId))?.name).toBe("Shade");
  });

  // Review Focus 1.
  it("allows switching several-values to one and keeps existing pairs", async () => {
    const colourId = await typeIdByName(userId, "Colour");
    const itemId = await createItem(userId);
    const beige = await createTag(userId, colourId, "beige");
    const cream = await createTag(userId, colourId, "cream");
    await db.insert(itemTags).values([
      { itemId, tagId: beige },
      { itemId, tagId: cream },
    ]);

    const result = await updateTagType({
      userId,
      tagTypeId: colourId,
      patch: { multiValue: false },
    });

    expect(result.ok).toBe(true);
    expect((await typeRow(colourId))?.multiValue).toBe(false);
    // Narrowing a type is a declaration about future edits, not a migration:
    // both tags the user put on this piece are still on it. Task 4's
    // `setItemTags` is what forces the choice on the next write.
    // `tagsOnItem` orders by tag name, so "beige" then "cream".
    expect(await tagsOnItem(itemId, colourId)).toEqual([beige, cream]);
    expect(await tagsIn(colourId)).toHaveLength(2);
  });

  it("hides a type without deleting its tags", async () => {
    const created = await createTagType({
      userId,
      name: "Fabric",
      rules: RULES,
    });
    const tagTypeId = (created.ok && created.value.id) as string;
    for (let index = 0; index < 9; index++) {
      await createTag(userId, tagTypeId, `fabric-${index}`);
    }
    const itemId = await createItem(userId);
    await db
      .insert(itemTags)
      .values({ itemId, tagId: (await tagsIn(tagTypeId))[0] });

    const result = await setTagTypeHidden({ userId, tagTypeId, hidden: true });

    expect(result.ok).toBe(true);
    expect((await typeRow(tagTypeId))?.hidden).toBe(true);
    expect(await tagsIn(tagTypeId)).toHaveLength(9);
    expect(await tagsOnItem(itemId, tagTypeId)).toHaveLength(1);

    const shown = await setTagTypeHidden({ userId, tagTypeId, hidden: false });
    expect(shown.ok).toBe(true);
    expect((await typeRow(tagTypeId))?.hidden).toBe(false);
  });

  it("lists hidden types only when asked", async () => {
    const patternId = await typeIdByName(userId, "Pattern");
    await setTagTypeHidden({ userId, tagTypeId: patternId, hidden: true });

    const { result: visible, queries } = await countQueries(() =>
      listTagTypes({ userId }),
    );
    expect(visible.map((type) => type.name)).toEqual([
      "Category",
      "Colour",
      "Style",
      "General",
    ]);
    // `tagCount` comes from one statement, whatever the vocabulary's size.
    expect(queries).toBe(1);

    // Zero is the common case, not the edge case: three of the five seeded
    // types ship empty, so a `count(*)` over the join (which counts the
    // null-extended row as one) would be wrong for most of the list.
    const byName = new Map(visible.map((type) => [type.name, type.tagCount]));
    expect(byName.get("Category")).toBe(12);
    expect(byName.get("Style")).toBe(6);
    expect(byName.get("Colour")).toBe(0);
    expect(byName.get("General")).toBe(0);

    const all = await listTagTypes({ userId, includeHidden: true });
    expect(all.map((type) => type.name)).toEqual([
      "Category",
      "Colour",
      "Pattern",
      "Style",
      "General",
    ]);
    expect(all.find((type) => type.name === "Pattern")?.hidden).toBe(true);

    // Scoped: the stranger's identical vocabulary never appears here.
    expect(all.every((type) => type.userId === userId)).toBe(true);
  });

  it("reports what deleting a type would cost", async () => {
    const { tagTypeId } = await fabricFixture(userId);

    const preview = await previewDeleteTagType({ userId, tagTypeId });

    expect(preview.ok).toBe(true);
    // Nine tags (one of them on no piece at all) across 54 of the 60 pieces,
    // with ten pieces carrying two of them — so `itemsAffected` is a distinct
    // count of pieces, not a count of links (which would be 64), and
    // `tagsRemoved` counts the type's tags, not the tags in use (which would
    // be 8).
    expect(preview.ok && preview.value).toEqual({
      tagsRemoved: 9,
      itemsAffected: 54,
    });
  });

  it("deletes a type, its tags, and their item links", async () => {
    const { tagTypeId, tagIds, itemIds, styleTaggedItem, styleTagId } =
      await fabricFixture(userId);

    const preview = await previewDeleteTagType({ userId, tagTypeId });
    const before = await taggedItemIds(tagIds);

    const result = await deleteTagType({ userId, tagTypeId });

    expect(result.ok).toBe(true);
    expect(await typeRow(tagTypeId)).toBeUndefined();
    expect(await tagsIn(tagTypeId)).toHaveLength(0);
    expect(
      await db.select().from(tags).where(inArray(tags.id, tagIds)),
    ).toHaveLength(0);
    expect(await taggedItemIds(tagIds)).toHaveLength(0);

    // The pieces themselves are untouched, and so is every tag that was not
    // in this type.
    expect(
      await db.select().from(items).where(eq(items.userId, userId)),
    ).toHaveLength(itemIds.length);
    expect(await tagsOnItem(styleTaggedItem, await typeIdByName(userId, "Style")))
      .toEqual([styleTagId]);

    // Preview and delete read the same definition: what the preview promised
    // is what the delete actually did.
    expect(preview.ok && preview.value.tagsRemoved).toBe(tagIds.length);
    expect(preview.ok && preview.value.itemsAffected).toBe(before.length);
  });

  it("refuses to delete a builtin type, offering hide instead", async () => {
    const tagTypeId = await typeIdByName(userId, "Category");

    const result = await deleteTagType({ userId, tagTypeId });

    expect(result.ok === false && result.error).toBe("builtin");
    expect(await typeRow(tagTypeId)).toBeDefined();
    expect(await tagsIn(tagTypeId)).toHaveLength(12);

    // FR-5.4's alternative works on the same row.
    const hidden = await setTagTypeHidden({ userId, tagTypeId, hidden: true });
    expect(hidden.ok).toBe(true);
    expect((await typeRow(tagTypeId))?.hidden).toBe(true);

    // A preview is still allowed — the UI shows the cost before explaining
    // that hiding is the option.
    const preview = await previewDeleteTagType({ userId, tagTypeId });
    expect(preview.ok && preview.value.tagsRemoved).toBe(12);
  });

  it("refuses a reorder that omits a type", async () => {
    const before = await listTagTypes({ userId, includeHidden: true });
    const ids = before.map((type) => type.id);
    const stored = async (): Promise<Array<[string, number]>> =>
      (await listTagTypes({ userId, includeHidden: true })).map((type) => [
        type.name,
        type.position,
      ]);
    const unchanged = await stored();

    // Each refusal is checked against the stored order **immediately**, not
    // once at the end. Three refusals then one comparison is not the same
    // assertion: a partially-applied reorder can leave two types tied on one
    // position, and the tiebreak is their uuid — so the end state matched
    // the original around half the time, and the test passed or failed by
    // coin toss. Measured, twice, before this was split up.
    //
    // Each case omits the last type *and* reorders the rest, so applying the
    // prefix before noticing the omission is visible rather than
    // coincidentally identical to what was already stored.
    const omitted = await reorderTagTypes({
      userId,
      orderedIds: ids.slice(0, 4).reverse(),
    });
    expect(omitted.ok === false && omitted.error).toBe("incomplete_order");
    expect(await stored()).toEqual(unchanged);

    const duplicated = await reorderTagTypes({
      userId,
      orderedIds: [ids[3], ids[3], ids[2], ids[1], ids[0]],
    });
    expect(duplicated.ok === false && duplicated.error).toBe(
      "incomplete_order",
    );
    expect(await stored()).toEqual(unchanged);

    const foreign = await reorderTagTypes({
      userId,
      orderedIds: [
        ...ids.slice(1).reverse(),
        await typeIdByName(otherUserId, "Category"),
      ],
    });
    expect(foreign.ok === false && foreign.error).toBe("incomplete_order");
    expect(await stored()).toEqual(unchanged);

    const reversed = [...ids].reverse();
    const ok = await reorderTagTypes({ userId, orderedIds: reversed });
    expect(ok.ok).toBe(true);
    expect(
      (await listTagTypes({ userId, includeHidden: true })).map(
        (type) => type.id,
      ),
    ).toEqual(reversed);
    // Positions are the given order, densely, so a later insert lands last.
    expect(
      (await listTagTypes({ userId, includeHidden: true })).map(
        (type) => type.position,
      ),
    ).toEqual([0, 1, 2, 3, 4]);

    // And the stranger's positions were never in scope.
    expect(
      (await listTagTypes({ userId: otherUserId })).map((type) => type.name),
    ).toEqual(["Category", "Colour", "Pattern", "Style", "General"]);
  });

  it("never touches another user's types", async () => {
    const foreignId = await typeIdByName(otherUserId, "Colour");
    const foreignBuiltin = await typeIdByName(otherUserId, "Category");

    const updated = await updateTagType({
      userId,
      tagTypeId: foreignId,
      patch: { name: "Mine now", multiValue: false },
    });
    expect(updated.ok === false && updated.error).toBe("not_found");

    const hidden = await setTagTypeHidden({
      userId,
      tagTypeId: foreignId,
      hidden: true,
    });
    expect(hidden.ok === false && hidden.error).toBe("not_found");

    const preview = await previewDeleteTagType({
      userId,
      tagTypeId: foreignId,
    });
    expect(preview.ok === false && preview.error).toBe("not_found");

    const deleted = await deleteTagType({ userId, tagTypeId: foreignId });
    expect(deleted.ok === false && deleted.error).toBe("not_found");

    // A non-owner's call for a *builtin* type reads as "not found" too, not
    // as "builtin": ownership is decided first, so the error never confirms
    // the row exists.
    const deletedBuiltin = await deleteTagType({
      userId,
      tagTypeId: foreignBuiltin,
    });
    expect(deletedBuiltin.ok === false && deletedBuiltin.error).toBe(
      "not_found",
    );

    // A missing row and a stranger's row are the same answer.
    const missing = await deleteTagType({
      userId,
      tagTypeId: "00000000-0000-4000-8000-000000000000",
    });
    expect(missing.ok === false && missing.error).toBe("not_found");

    const stored = await typeRow(foreignId);
    expect(stored?.name).toBe("Colour");
    expect(stored?.multiValue).toBe(true);
    expect(stored?.hidden).toBe(false);
    expect(await tagsIn(foreignBuiltin)).toHaveLength(12);
  });
});

/** The pieces carrying any of `tagIds`, deduplicated. */
async function taggedItemIds(tagIds: string[]): Promise<string[]> {
  const rows = await db
    .selectDistinct({ itemId: itemTags.itemId })
    .from(itemTags)
    .where(inArray(itemTags.tagId, tagIds));
  return rows.map((row) => row.itemId);
}

/**
 * A user-created `Fabric` type with nine tags, 60 pieces, and links shaped so
 * that the three plausible-but-wrong counts all differ from the right ones:
 *
 * - 54 of the 60 pieces carry a Fabric tag (so a count of *all* pieces is 60);
 * - ten of those carry two, giving 64 links (so a count of links is 64);
 * - one of the nine tags sits on nothing (so a count of tags *in use* is 8).
 *
 * One piece also carries a Style tag, which deleting Fabric must not touch.
 */
async function fabricFixture(userId: string): Promise<{
  tagTypeId: string;
  tagIds: string[];
  itemIds: string[];
  styleTaggedItem: string;
  styleTagId: string;
}> {
  const created = await createTagType({ userId, name: "Fabric", rules: RULES });
  const tagTypeId = (created.ok && created.value.id) as string;

  const tagRows = await db
    .insert(tags)
    .values(
      Array.from({ length: 9 }, (_, index) => ({
        userId,
        tagTypeId,
        name: `fabric-${index}`,
        position: index,
      })),
    )
    .returning({ id: tags.id });
  const tagIds = tagRows.map((row) => row.id);

  const itemRows = await db
    .insert(items)
    .values(Array.from({ length: 60 }, () => ({ userId })))
    .returning({ id: items.id });
  const itemIds = itemRows.map((row) => row.id);

  const links: Array<{ itemId: string; tagId: string }> = [];
  for (let index = 0; index < 54; index++) {
    // Only eight of the nine tags are ever used.
    links.push({ itemId: itemIds[index], tagId: tagIds[index % 8] });
    if (index < 10) {
      links.push({ itemId: itemIds[index], tagId: tagIds[(index + 1) % 8] });
    }
  }
  await db.insert(itemTags).values(links);

  const styleTagId = (await tagsIn(await typeIdByName(userId, "Style")))[0];
  const styleTaggedItem = itemIds[0];
  await db.insert(itemTags).values({ itemId: styleTaggedItem, tagId: styleTagId });

  return { tagTypeId, tagIds, itemIds, styleTaggedItem, styleTagId };
}
