import { and, asc, eq, inArray, sql } from "drizzle-orm";
import { beforeEach, describe, expect, it } from "vitest";

import { db } from "../../../src/db";
import { itemTags, items, tagTypes, tags, users } from "../../../src/db/schema";
import { env } from "../../../src/env";
import { seedVocabulary } from "../../../src/features/vocabulary/seed";
import { createTagType } from "../../../src/features/vocabulary/tag-types";
import {
  createTag,
  deleteTag,
  listTags,
  mergeTags,
  previewDeleteTag,
  suggestMerges,
  updateTag,
} from "../../../src/features/vocabulary/tags";
import type { ItemTagSource } from "../../../src/features/vocabulary/types";
import { resetTestDb } from "../../helpers/db";

const RULES = {
  multiValue: true,
  appliesToItems: true,
  appliesToOutfits: false,
  autofillSuggest: true,
  autofillInvent: false,
};

const MISSING_UUID = "00000000-0000-4000-8000-000000000000";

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

async function tagRow(tagId: string): Promise<
  | {
      name: string;
      description: string | null;
      tagTypeId: string;
      userId: string;
    }
  | undefined
> {
  const [row] = await db
    .select({
      name: tags.name,
      description: tags.description,
      tagTypeId: tags.tagTypeId,
      userId: tags.userId,
    })
    .from(tags)
    .where(eq(tags.id, tagId));
  return row;
}

/** Straight from `tags`, bypassing the use cases under test. */
async function insertTag(
  userId: string,
  tagTypeId: string,
  name: string,
  description: string | null = null,
): Promise<string> {
  const [row] = await db
    .insert(tags)
    .values({ userId, tagTypeId, name, description })
    .returning({ id: tags.id });
  return row.id;
}

/** The pieces carrying one tag, by id, in a stable order. */
async function itemsWithTag(tagId: string): Promise<string[]> {
  const rows = await db
    .select({ itemId: itemTags.itemId })
    .from(itemTags)
    .where(eq(itemTags.tagId, tagId))
    .orderBy(asc(itemTags.itemId));
  return rows.map((row) => row.itemId);
}

/** `(itemId, source)` for one tag, so attribution can be asserted. */
async function linksForTag(
  tagId: string,
): Promise<Array<{ itemId: string; source: ItemTagSource }>> {
  return db
    .select({ itemId: itemTags.itemId, source: itemTags.source })
    .from(itemTags)
    .where(eq(itemTags.tagId, tagId))
    .orderBy(asc(itemTags.itemId));
}

/** Every tag name one piece carries, through the join, in name order. */
async function tagNamesOnItem(itemId: string): Promise<string[]> {
  const rows = await db
    .select({ name: tags.name })
    .from(itemTags)
    .innerJoin(tags, eq(tags.id, itemTags.tagId))
    .where(eq(itemTags.itemId, itemId))
    .orderBy(asc(tags.name));
  return rows.map((row) => row.name);
}

async function countItemTags(): Promise<number> {
  const [row] = await db
    .select({ total: sql<string>`count(*)` })
    .from(itemTags);
  return Number(row.total);
}

async function countTags(): Promise<number> {
  const [row] = await db.select({ total: sql<string>`count(*)` }).from(tags);
  return Number(row.total);
}

async function countItems(): Promise<number> {
  const [row] = await db.select({ total: sql<string>`count(*)` }).from(items);
  return Number(row.total);
}

/**
 * Counts the statements a block sends to Postgres, by wrapping the pool's own
 * `query` for the duration.
 *
 * `listTags`' `itemCount` must come from one statement rather than a count per
 * tag: the N+1 version returns identical numbers, so reading the code is the
 * only other way to notice the day somebody "simplifies" the aggregate into a
 * loop — and reading it is what stops happening. A copy of
 * `tag-types.test.ts`' helper; a third caller is what should move it into
 * `tests/helpers/`.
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

function range(start: number, end: number): number[] {
  return Array.from({ length: end - start }, (_, index) => start + index);
}

type FabricFixture = {
  fabricId: string;
  styleId: string;
  itemIds: string[];
  /** Tag name to id, for the Fabric type. */
  tag: Record<string, string>;
  /** The `linen blend` that lives in **Style**, not Fabric. */
  styleBlendId: string;
};

/**
 * One user-created `Fabric` type over **17** pieces, shaped so that every
 * count and every ranking in this file has a wrong answer that differs from
 * the right one:
 *
 * | tag | pieces | why it is here |
 * |---|---|---|
 * | `linen` | 11 (i0–i10) | the subject: rename, move, preview, delete, merge |
 * | `linen blend` | 9 (i6–i14) | overlaps `linen` on 5 pieces — the merge collision |
 * | `linseed` | 7 (i0–i6) | the near miss: prefix 3, distance 3. Ranked **second** by use, so loosening either threshold moves it into the suggestions |
 * | `linnen` | 5 (i0–i4) | a near-duplicate by **edit distance** (1), not prefix (3) |
 * | `wool` | 4 (i13–i16) | reaches two pieces `linen` and `linen blend` do not |
 * | `linens` | 3 (i0–i2) | a near-duplicate by **prefix** (5) |
 * | `50%_cotton` | 2 (i3, i4) | `%` and `_` must be literal in a prefix search |
 * | `linen mix` | 1 (i0) | qualifies, but is the fourth-ranked candidate |
 * | `linoleum` | 0 | matches the prefix search, qualifies for nothing: prefix 3, distance 4 |
 * | `cotton`, `velvet` | 0 | a subject with no neighbours, and zero item counts |
 *
 * `wool`'s last two pieces are what make the merge's `itemsAfter` mean
 * something: `linen ∪ linen blend` is 15 of the 17 pieces, so "every piece
 * the account owns" and "every piece carrying any tag" are both 17 and both
 * visibly wrong.
 *
 * `linen`'s links are `source: 'user'` and `linen blend`'s are `'auto'`, so a
 * merge that re-points them can be checked to carry attribution rather than
 * stamping everything `'user'`.
 *
 * A second `linen blend` sits in the **Style** type: the same name in two
 * types is legal (FR-5.5), and it must never be offered as a merge candidate
 * for a Fabric tag.
 */
async function fabricFixture(userId: string): Promise<FabricFixture> {
  const created = await createTagType({ userId, name: "Fabric", rules: RULES });
  const fabricId = (created.ok && created.value.id) as string;
  const styleId = await typeIdByName(userId, "Style");

  const itemRows = await db
    .insert(items)
    .values(Array.from({ length: 17 }, () => ({ userId })))
    .returning({ id: items.id });
  const itemIds = itemRows.map((row) => row.id);

  const spec: Array<{
    name: string;
    description?: string;
    items: number[];
    source?: ItemTagSource;
  }> = [
    { name: "linen", description: "plain woven flax", items: range(0, 11) },
    {
      name: "linen blend",
      description: "flax with something else in it",
      items: range(6, 15),
      source: "auto",
    },
    { name: "linseed", items: range(0, 7) },
    { name: "linnen", items: range(0, 5) },
    { name: "linens", items: range(0, 3) },
    { name: "linen mix", items: [0] },
    { name: "linoleum", items: [] },
    { name: "wool", items: [13, 14, 15, 16] },
    { name: "cotton", items: [] },
    { name: "velvet", items: [] },
    { name: "50%_cotton", items: [3, 4] },
  ];

  const tag: Record<string, string> = {};
  const links: Array<{ itemId: string; tagId: string; source: ItemTagSource }> =
    [];
  for (const entry of spec) {
    const tagId = await insertTag(
      userId,
      fabricId,
      entry.name,
      entry.description ?? null,
    );
    tag[entry.name] = tagId;
    for (const index of entry.items) {
      links.push({
        itemId: itemIds[index],
        tagId,
        source: entry.source ?? "user",
      });
    }
  }
  await db.insert(itemTags).values(links);

  const styleBlendId = await insertTag(userId, styleId, "linen blend");

  return { fabricId, styleId, itemIds, tag, styleBlendId };
}

describe("tag use cases", () => {
  let userId: string;
  let otherUserId: string;

  beforeEach(async () => {
    await resetTestDb();
    userId = await createUser("owner@example.com");
    otherUserId = await createUser("stranger@example.com");
  });

  it("creates a tag in a type", async () => {
    const fabric = await createTagType({ userId, name: "Fabric", rules: RULES });
    const fabricId = (fabric.ok && fabric.value.id) as string;

    const result = await createTag({
      userId,
      tagTypeId: fabricId,
      name: "  linen  ",
      description: "plain woven flax",
    });

    expect(result.ok).toBe(true);
    if (!result.ok) {
      return;
    }
    // Trimmed, because the unique index compares `lower(name)` and not
    // `lower(trim(name))` — "linen" and "linen " would otherwise be two tags.
    expect(result.value.name).toBe("linen");
    expect(result.value.description).toBe("plain woven flax");
    expect(result.value.tagTypeId).toBe(fabricId);
    expect(result.value.userId).toBe(userId);

    // The returned row is the stored row, not an echo of the input.
    const stored = await tagRow(result.value.id);
    expect(stored?.name).toBe("linen");
    expect(stored?.description).toBe("plain woven flax");

    const again = await createTag({
      userId,
      tagTypeId: fabricId,
      name: "LINEN ",
    });
    expect(again.ok === false && again.error).toBe("name_taken");

    for (const name of ["", "   ", "\t\n"]) {
      const invalid = await createTag({ userId, tagTypeId: fabricId, name });
      expect(invalid.ok === false && invalid.error).toBe("invalid_name");
    }

    // A type that does not exist, a type belonging to somebody else, and a
    // string that is not an id at all are one answer.
    for (const tagTypeId of [
      MISSING_UUID,
      await typeIdByName(otherUserId, "Category"),
      "not-a-uuid",
    ]) {
      const elsewhere = await createTag({ userId, tagTypeId, name: "linen" });
      expect(elsewhere.ok === false && elsewhere.error).toBe("type_not_found");
    }

    // Exactly one `linen` was written, by the one call that succeeded.
    expect(
      await db.select().from(tags).where(eq(tags.tagTypeId, fabricId)),
    ).toHaveLength(1);
  });

  it("allows the same tag name in two different types", async () => {
    const { styleId } = await fabricFixture(userId);

    // `linen blend` already exists in Fabric, and in Style, and `velvet` only
    // in Fabric. Uniqueness is per `(user, type)`.
    const result = await createTag({
      userId,
      tagTypeId: styleId,
      name: "velvet",
    });
    expect(result.ok).toBe(true);
    expect(result.ok && result.value.tagTypeId).toBe(styleId);

    const sameName = await db
      .select({ tagTypeId: tags.tagTypeId })
      .from(tags)
      .where(and(eq(tags.userId, userId), eq(tags.name, "velvet")));
    expect(sameName).toHaveLength(2);

    // And another account may hold the same name in its own type.
    const elsewhere = await createTag({
      userId: otherUserId,
      tagTypeId: await typeIdByName(otherUserId, "Style"),
      name: "velvet",
    });
    expect(elsewhere.ok).toBe(true);
  });

  // Review Focus 2.
  it("refuses a rename onto an existing name in the same type, case-insensitively", async () => {
    const { tag } = await fabricFixture(userId);

    const result = await updateTag({
      userId,
      tagId: tag["linen blend"],
      patch: { name: "LINEN" },
    });

    expect(result.ok === false && result.error).toBe("name_taken");
    // Refused, not applied: both tags are still there, under their own names.
    expect((await tagRow(tag["linen blend"]))?.name).toBe("linen blend");
    expect((await tagRow(tag.linen))?.name).toBe("linen");
    expect(await itemsWithTag(tag["linen blend"])).toHaveLength(9);

    // The same name in a *different* type is not a collision, so moving the
    // Style `linen blend` is refused only when the name is already in the
    // destination.
    const toStyle = await updateTag({
      userId,
      tagId: tag["linen blend"],
      patch: { tagTypeId: await typeIdByName(userId, "Style") },
    });
    expect(toStyle.ok === false && toStyle.error).toBe("name_taken");
    expect((await tagRow(tag["linen blend"]))?.tagTypeId).toBe(
      (await tagRow(tag.linen))?.tagTypeId,
    );
  });

  it("refuses a rename onto an existing name differing only by trailing space", async () => {
    const { tag } = await fabricFixture(userId);

    const result = await updateTag({
      userId,
      tagId: tag["linen blend"],
      patch: { name: "linen " },
    });

    expect(result.ok === false && result.error).toBe("name_taken");
    expect((await tagRow(tag["linen blend"]))?.name).toBe("linen blend");

    // Leading space too, and a whitespace-only rename is `invalid_name`
    // rather than a tag named " ".
    expect(
      (
        await updateTag({
          userId,
          tagId: tag["linen blend"],
          patch: { name: "  Linen" },
        })
      ).ok === false,
    ).toBe(true);
    const blank = await updateTag({
      userId,
      tagId: tag["linen blend"],
      patch: { name: "   " },
    });
    expect(blank.ok === false && blank.error).toBe("invalid_name");
    expect((await tagRow(tag["linen blend"]))?.name).toBe("linen blend");

    // Trailing space against *itself* is a rename to the same name, not a
    // collision with itself.
    const itself = await updateTag({
      userId,
      tagId: tag.linen,
      patch: { name: "linen " },
    });
    expect(itself.ok && itself.value.name).toBe("linen");
  });

  it("renames across every piece at once", async () => {
    const { tag, itemIds } = await fabricFixture(userId);
    const linen = tag.linen;
    const before = await itemsWithTag(linen);
    expect(before).toHaveLength(11);

    const result = await updateTag({
      userId,
      tagId: linen,
      patch: { name: "flax", description: null },
    });

    expect(result.ok).toBe(true);
    expect(result.ok && result.value.id).toBe(linen);
    expect(result.ok && result.value.name).toBe("flax");
    expect(result.ok && result.value.description).toBe(null);

    // The name every piece shows is the new one, read back *through* the
    // links: there is one row holding it, so a rename cannot leave a piece
    // displaying the old name. (The links themselves are untouched — same
    // pieces, same tag id.)
    expect(await itemsWithTag(linen)).toEqual(before);
    const named = await db
      .select({ name: tags.name, itemId: itemTags.itemId })
      .from(itemTags)
      .innerJoin(tags, eq(tags.id, itemTags.tagId))
      .where(eq(itemTags.tagId, linen));
    expect(named).toHaveLength(11);
    expect(named.every((row) => row.name === "flax")).toBe(true);
    expect(await tagNamesOnItem(itemIds[0])).toContain("flax");
    expect(await tagNamesOnItem(itemIds[0])).not.toContain("linen");
  });

  it("moves a tag to another type and it moves on every piece", async () => {
    const { tag, styleId, fabricId, itemIds } = await fabricFixture(userId);
    const linen = tag.linen;
    const before = await itemsWithTag(linen);

    const result = await updateTag({
      userId,
      tagId: linen,
      patch: { tagTypeId: styleId },
    });

    expect(result.ok).toBe(true);
    expect(result.ok && result.value.tagTypeId).toBe(styleId);
    expect((await tagRow(linen))?.tagTypeId).toBe(styleId);

    // The same tag row, so every piece that had it has it under the new
    // dimension — a move implemented as "insert into the new type, delete
    // from the old" would have dropped all eleven links.
    expect(await itemsWithTag(linen)).toEqual(before);
    const throughStyle = await db
      .selectDistinct({ itemId: itemTags.itemId })
      .from(itemTags)
      .innerJoin(tags, eq(tags.id, itemTags.tagId))
      .where(and(eq(tags.tagTypeId, styleId), eq(tags.name, "linen")));
    expect(throughStyle).toHaveLength(11);
    expect(await tagNamesOnItem(itemIds[0])).toContain("linen");

    // Fabric lost it, and the name is now free in Fabric.
    expect(
      await db.select().from(tags).where(eq(tags.tagTypeId, fabricId)),
    ).toHaveLength(10);
    const reused = await createTag({
      userId,
      tagTypeId: fabricId,
      name: "linen",
    });
    expect(reused.ok).toBe(true);
  });

  it("refuses a move to a type that does not exist or belongs to someone else", async () => {
    const { tag, fabricId } = await fabricFixture(userId);
    const linen = tag.linen;

    for (const tagTypeId of [
      MISSING_UUID,
      await typeIdByName(otherUserId, "Style"),
      "not-a-uuid",
    ]) {
      const result = await updateTag({
        userId,
        tagId: linen,
        patch: { tagTypeId },
      });
      expect(result.ok === false && result.error).toBe("type_not_found");
      // Unmoved, every time — checked immediately rather than once at the
      // end, so a refusal that nevertheless wrote is visible.
      expect((await tagRow(linen))?.tagTypeId).toBe(fabricId);
      expect(await itemsWithTag(linen)).toHaveLength(11);
    }

    // A rename bundled with a refused move is refused whole: nothing is
    // half-applied.
    const bundled = await updateTag({
      userId,
      tagId: linen,
      patch: { name: "flax", tagTypeId: await typeIdByName(otherUserId, "Style") },
    });
    expect(bundled.ok === false && bundled.error).toBe("type_not_found");
    expect((await tagRow(linen))?.name).toBe("linen");
  });

  it("refuses creation at the tag cap", async () => {
    const cap = env.MAX_TAGS_PER_ACCOUNT;
    const fabric = await createTagType({ userId, name: "Fabric", rules: RULES });
    const fabricId = (fabric.ok && fabric.value.id) as string;

    const [existing] = await db
      .select({ total: sql<string>`count(*)` })
      .from(tags)
      .where(eq(tags.userId, userId));
    const used = Number(existing.total);
    expect(used).toBeGreaterThan(0); // the seeded vocabulary

    // One short of the cap.
    await db.insert(tags).values(
      Array.from({ length: cap - used - 1 }, (_, index) => ({
        userId,
        tagTypeId: fabricId,
        name: `filler-${index}`,
      })),
    );

    const last = await createTag({ userId, tagTypeId: fabricId, name: "linen" });
    expect(last.ok).toBe(true);

    const over = await createTag({ userId, tagTypeId: fabricId, name: "wool" });
    expect(over.ok === false && over.error).toBe("tag_cap_reached");

    const [counted] = await db
      .select({ total: sql<string>`count(*)` })
      .from(tags)
      .where(eq(tags.userId, userId));
    expect(Number(counted.total)).toBe(cap);

    // The cap is per account: the stranger's vocabulary is unaffected, and
    // renaming an existing tag is never capped.
    const elsewhere = await createTag({
      userId: otherUserId,
      tagTypeId: await typeIdByName(otherUserId, "Style"),
      name: "linen",
    });
    expect(elsewhere.ok).toBe(true);
    const renamed = await updateTag({
      userId,
      tagId: (last.ok && last.value.id) as string,
      patch: { name: "flax" },
    });
    expect(renamed.ok).toBe(true);
  });

  it("reports what deleting a tag would cost", async () => {
    const { tag } = await fabricFixture(userId);

    const preview = await previewDeleteTag({ userId, tagId: tag.linen });

    expect(preview.ok).toBe(true);
    // Eleven of the seventeen pieces. The two plausible-but-wrong answers are
    // both 17: every piece the account owns, and every piece carrying *any*
    // Fabric tag.
    expect(preview.ok && preview.value).toEqual({ itemsAffected: 11 });

    // A tag on nothing previews as zero rather than as no row at all —
    // `cotton` is the common case for a tag just created.
    const unused = await previewDeleteTag({ userId, tagId: tag.cotton });
    expect(unused.ok && unused.value).toEqual({ itemsAffected: 0 });
  });

  it("deletes a tag from every piece but keeps the pieces", async () => {
    const { tag, itemIds } = await fabricFixture(userId);
    const linen = tag.linen;

    const preview = await previewDeleteTag({ userId, tagId: linen });
    const affectedBefore = await itemsWithTag(linen);
    const linksBefore = await countItemTags();
    const tagsBefore = await countTags();

    const result = await deleteTag({ userId, tagId: linen });

    expect(result.ok).toBe(true);
    expect(await tagRow(linen)).toBeUndefined();
    expect(await itemsWithTag(linen)).toHaveLength(0);

    // The pieces survive, all fifteen of them, and so does every other tag
    // and every other link.
    expect(
      await db.select().from(items).where(eq(items.userId, userId)),
    ).toHaveLength(itemIds.length);
    expect(await countTags()).toBe(tagsBefore - 1);
    expect(await countItemTags()).toBe(linksBefore - 11);
    expect(await itemsWithTag(tag["linen blend"])).toHaveLength(9);
    expect(await itemsWithTag(tag.linnen)).toHaveLength(5);
    expect(await tagNamesOnItem(itemIds[0])).not.toContain("linen");
    expect(await tagNamesOnItem(itemIds[0])).toContain("linnen");

    // Preview and delete read one definition of the set: what the user
    // consented to is what happened.
    expect(preview.ok && preview.value.itemsAffected).toBe(
      affectedBefore.length,
    );

    // Deleting it twice is "not found", not a silent success.
    const again = await deleteTag({ userId, tagId: linen });
    expect(again.ok === false && again.error).toBe("not_found");
  });

  // Review Focus 4.
  it("merges two tags and leaves one, counting a shared piece once", async () => {
    const { tag, itemIds, styleBlendId } = await fabricFixture(userId);
    const linen = tag.linen;
    const blend = tag["linen blend"];
    const shared = itemIds.slice(6, 11); // the five pieces carrying both
    const blendOnly = itemIds.slice(11, 15);
    const itemsBefore = await countItems();

    const result = await mergeTags({
      userId,
      keepTagId: linen,
      absorbTagId: blend,
    });

    expect(result.ok).toBe(true);
    // Fifteen pieces carry `linen` afterwards. Every near-miss is a different
    // number: 20 is the sum of the two sides (the double count), 17 is every
    // piece the account owns *and* every piece carrying any tag at all, and a
    // re-point without `on conflict do nothing` is a primary-key violation
    // rather than any number — `item_tags` is keyed `(item_id, tag_id)` and
    // five pieces carried both tags.
    expect(result.ok && result.value.itemsAfter).toBe(15);
    expect(itemsBefore).toBe(17);

    const links = await linksForTag(linen);
    expect(links).toHaveLength(15);
    expect(new Set(links.map((link) => link.itemId)).size).toBe(15);

    // The absorbed tag is gone, and with it every link that still pointed at
    // it (there are none to find either way).
    expect(await db.select().from(tags).where(eq(tags.id, blend))).toHaveLength(
      0,
    );
    expect(await itemsWithTag(blend)).toHaveLength(0);

    // No piece ends up listing the tag twice, and the absorbed name is gone
    // from the pieces that had it.
    for (const itemId of shared) {
      const names = await tagNamesOnItem(itemId);
      expect(names.filter((name) => name === "linen")).toHaveLength(1);
      expect(names).not.toContain("linen blend");
    }

    // Attribution survives the move: a piece that only had the absorbed tag
    // keeps that link's `source`, and a piece that had both keeps the one it
    // already had.
    const bySource = new Map(links.map((link) => [link.itemId, link.source]));
    for (const itemId of blendOnly) {
      expect(bySource.get(itemId)).toBe("auto");
    }
    for (const itemId of shared) {
      expect(bySource.get(itemId)).toBe("user");
    }

    // Pieces are never touched by a vocabulary merge.
    expect(await countItems()).toBe(itemsBefore);

    // The identically-named tag in the Style type is a different tag, and a
    // merge inside Fabric never reached it.
    expect((await tagRow(styleBlendId))?.name).toBe("linen blend");
  });

  it("merging discards the absorbed tag's description", async () => {
    const { fabricId } = await fabricFixture(userId);

    const keep = await insertTag(userId, fabricId, "silk", "the plain one");
    const absorb = await insertTag(userId, fabricId, "silk blend", "55% silk");
    const merged = await mergeTags({
      userId,
      keepTagId: keep,
      absorbTagId: absorb,
    });
    expect(merged.ok).toBe(true);
    expect((await tagRow(keep))?.description).toBe("the plain one");

    // And a kept tag with no description does not inherit one — a merge that
    // coalesced would turn "I never described this" into the absorbed tag's
    // words.
    const bare = await insertTag(userId, fabricId, "hemp", null);
    const described = await insertTag(
      userId,
      fabricId,
      "hemp blend",
      "hemp and cotton",
    );
    const second = await mergeTags({
      userId,
      keepTagId: bare,
      absorbTagId: described,
    });
    expect(second.ok).toBe(true);
    expect((await tagRow(bare))?.description).toBe(null);
    expect((await tagRow(bare))?.name).toBe("hemp");
  });

  it("refuses merging a tag into itself", async () => {
    const { tag } = await fabricFixture(userId);
    const linen = tag.linen;

    const result = await mergeTags({
      userId,
      keepTagId: linen,
      absorbTagId: linen,
    });

    expect(result.ok === false && result.error).toBe("same_tag");
    // Still there, with all eleven pieces — a merge into itself that ran
    // would delete the tag it was asked to keep.
    expect((await tagRow(linen))?.name).toBe("linen");
    expect(await itemsWithTag(linen)).toHaveLength(11);
  });

  it("refuses merging across types", async () => {
    const { tag, styleBlendId } = await fabricFixture(userId);
    const linen = tag.linen;

    const result = await mergeTags({
      userId,
      keepTagId: linen,
      absorbTagId: styleBlendId,
    });

    expect(result.ok === false && result.error).toBe("different_types");
    expect(await tagRow(styleBlendId)).toBeDefined();
    expect((await tagRow(linen))?.name).toBe("linen");
    expect(await itemsWithTag(linen)).toHaveLength(11);

    // The other direction too.
    const reversed = await mergeTags({
      userId,
      keepTagId: styleBlendId,
      absorbTagId: linen,
    });
    expect(reversed.ok === false && reversed.error).toBe("different_types");
    expect(await tagRow(linen)).toBeDefined();
  });

  it("suggests near-duplicates in the same type, by edit distance and prefix", async () => {
    const { tag, fabricId } = await fabricFixture(userId);

    const suggestions = await suggestMerges({ userId, tagId: tag.linen });

    // At most three, ranked by how many pieces are at stake. `linen blend`
    // and `linens` qualify on a five-character shared prefix; `linnen`
    // qualifies on an edit distance of 1 and a shared prefix of only 3, so
    // dropping either rule changes this list.
    expect(suggestions.map((candidate) => candidate.name)).toEqual([
      "linen blend",
      "linnen",
      "linens",
    ]);
    expect(suggestions.map((candidate) => candidate.itemCount)).toEqual([
      9, 5, 3,
    ]);

    // `linen mix` qualifies and is the fourth — the cap, not the filter, is
    // what excludes it. `linseed` and `linoleum` are the near misses that
    // must not qualify (prefix 3, distance 3 and 4), and `linseed` sits on
    // seven pieces, so loosening either threshold by one puts it **second**
    // in this list rather than somewhere nobody looks.
    const names = suggestions.map((candidate) => candidate.name);
    expect(names).not.toContain("linen mix");
    expect(names).not.toContain("linseed");
    expect(names).not.toContain("linoleum");
    expect(names).not.toContain("wool");
    expect(names).not.toContain("linen"); // never itself

    // Same type, same account, every time — the Style `linen blend` is an
    // exact name match and is still not a candidate.
    expect(
      suggestions.every(
        (candidate) =>
          candidate.tagTypeId === fabricId && candidate.userId === userId,
      ),
    ).toBe(true);
    expect(suggestions.map((candidate) => candidate.id)).not.toContain(
      tag.linen,
    );
  });

  it("suggests nothing for a tag with no near neighbours", async () => {
    const { tag } = await fabricFixture(userId);

    expect(await suggestMerges({ userId, tagId: tag.velvet })).toHaveLength(0);

    // A tag that is the only one in its type, a tag that is not this
    // account's, and an id that is not a tag are all "nothing to suggest"
    // rather than an error.
    const general = await typeIdByName(userId, "General");
    const lonely = await createTag({
      userId,
      tagTypeId: general,
      name: "needs ironing",
    });
    expect(
      await suggestMerges({
        userId,
        tagId: (lonely.ok && lonely.value.id) as string,
      }),
    ).toHaveLength(0);
    expect(await suggestMerges({ userId, tagId: MISSING_UUID })).toHaveLength(0);
    expect(await suggestMerges({ userId, tagId: "not-a-uuid" })).toHaveLength(0);

    // The length gate: two thirteen-character names one edit apart, sharing
    // only three leading characters. A distance of 2 between two long phrases
    // is a much weaker signal than between two short words, so this is
    // deliberately not offered.
    const long = await insertTag(userId, general, "international");
    await insertTag(userId, general, "intarnational");
    expect(await suggestMerges({ userId, tagId: long })).toHaveLength(0);
  });

  it("listTags with a prefix returns matches ordered by item count", async () => {
    const { fabricId, tag } = await fabricFixture(userId);

    const { result: matches, queries } = await countQueries(() =>
      listTags({ userId, tagTypeId: fabricId, prefix: "lin" }),
    );

    expect(matches.map((row) => [row.name, row.itemCount])).toEqual([
      ["linen", 11],
      ["linen blend", 9],
      ["linseed", 7],
      ["linnen", 5],
      ["linens", 3],
      ["linen mix", 1],
      ["linoleum", 0],
    ]);
    // One statement, whatever the vocabulary's size: a count per tag returns
    // the same numbers, so only the statement count notices it.
    expect(queries).toBe(1);

    // Across types, the Style `linen blend` joins the list — and the two
    // zero-count rows are ordered by name, so the list is total rather than
    // left to the heap.
    const everywhere = await listTags({ userId, prefix: "lin" });
    expect(everywhere.map((row) => row.name)).toEqual([
      "linen",
      "linen blend",
      "linseed",
      "linnen",
      "linens",
      "linen mix",
      // Both on no piece at all, so `lower(name)` breaks the tie: without it
      // these two come back in whatever order the heap gives them, and this
      // assertion would pass about half the time.
      "linen blend",
      "linoleum",
    ]);

    const limited = await listTags({
      userId,
      tagTypeId: fabricId,
      prefix: "lin",
      limit: 2,
    });
    expect(limited.map((row) => row.name)).toEqual(["linen", "linen blend"]);

    // No prefix: every tag in the type, same order.
    const all = await listTags({ userId, tagTypeId: fabricId });
    expect(all).toHaveLength(11);
    expect(all.map((row) => [row.name, row.itemCount])).toEqual([
      ["linen", 11],
      ["linen blend", 9],
      ["linseed", 7],
      ["linnen", 5],
      ["wool", 4],
      ["linens", 3],
      ["50%_cotton", 2],
      ["linen mix", 1],
      // Three tags on nothing: zero is the common case, not the edge, and
      // their order is the name tiebreak again.
      ["cotton", 0],
      ["linoleum", 0],
      ["velvet", 0],
    ]);
    expect(all.find((row) => row.name === "linen")?.description).toBe(
      "plain woven flax",
    );

    // `%`, `_` and `\` are literal characters in a prefix, not wildcards
    // (Review Focus 5's rule, one task early because this is where the first
    // `like` is written).
    expect(
      (await listTags({ userId, tagTypeId: fabricId, prefix: "50%" })).map(
        (row) => row.name,
      ),
    ).toEqual(["50%_cotton"]);
    expect(
      (await listTags({ userId, tagTypeId: fabricId, prefix: "50%_c" })).map(
        (row) => row.name,
      ),
    ).toEqual(["50%_cotton"]);
    expect(
      await listTags({ userId, tagTypeId: fabricId, prefix: "%" }),
    ).toHaveLength(0);
    expect(
      await listTags({ userId, tagTypeId: fabricId, prefix: "_" }),
    ).toHaveLength(0);
    expect(
      await listTags({ userId, tagTypeId: fabricId, prefix: "\\" }),
    ).toHaveLength(0);

    // Case-insensitive, and never another account's tags.
    expect(
      (await listTags({ userId, tagTypeId: fabricId, prefix: "LIN" })).map(
        (row) => row.name,
      ),
    ).toEqual(matches.map((row) => row.name));
    expect(
      await listTags({ userId: otherUserId, tagTypeId: fabricId }),
    ).toHaveLength(0);
    expect(tag.linen).toBeDefined();
  });

  it("never touches another user's tags", async () => {
    const mine = await fabricFixture(userId);
    const theirStyle = await typeIdByName(otherUserId, "Style");
    const theirs = await insertTag(
      otherUserId,
      theirStyle,
      "linen",
      "their words",
    );
    const theirItem = await db
      .insert(items)
      .values({ userId: otherUserId })
      .returning({ id: items.id });
    await db
      .insert(itemTags)
      .values({ itemId: theirItem[0].id, tagId: theirs });

    const renamed = await updateTag({
      userId,
      tagId: theirs,
      patch: { name: "mine now" },
    });
    expect(renamed.ok === false && renamed.error).toBe("not_found");

    const moved = await updateTag({
      userId,
      tagId: theirs,
      patch: { tagTypeId: mine.fabricId },
    });
    expect(moved.ok === false && moved.error).toBe("not_found");

    const preview = await previewDeleteTag({ userId, tagId: theirs });
    expect(preview.ok === false && preview.error).toBe("not_found");

    const deleted = await deleteTag({ userId, tagId: theirs });
    expect(deleted.ok === false && deleted.error).toBe("not_found");

    // Neither direction of a cross-account merge works, and neither reveals
    // which half was the problem.
    const absorbTheirs = await mergeTags({
      userId,
      keepTagId: mine.tag.linen,
      absorbTagId: theirs,
    });
    expect(absorbTheirs.ok === false && absorbTheirs.error).toBe("not_found");
    const absorbMine = await mergeTags({
      userId,
      keepTagId: theirs,
      absorbTagId: mine.tag.linen,
    });
    expect(absorbMine.ok === false && absorbMine.error).toBe("not_found");

    // A missing id and a stranger's id are the same answer, everywhere.
    for (const tagId of [MISSING_UUID, "not-a-uuid"]) {
      const renamedMissing = await updateTag({
        userId,
        tagId,
        patch: { name: "x" },
      });
      expect(renamedMissing.ok === false && renamedMissing.error).toBe(
        "not_found",
      );
      const previewMissing = await previewDeleteTag({ userId, tagId });
      expect(previewMissing.ok === false && previewMissing.error).toBe(
        "not_found",
      );
      const gone = await deleteTag({ userId, tagId });
      expect(gone.ok === false && gone.error).toBe("not_found");
      const mergedMissing = await mergeTags({
        userId,
        keepTagId: mine.tag.linen,
        absorbTagId: tagId,
      });
      expect(mergedMissing.ok === false && mergedMissing.error).toBe(
        "not_found",
      );
    }

    // Their tag, its description and its link are exactly as they were.
    const stored = await tagRow(theirs);
    expect(stored?.name).toBe("linen");
    expect(stored?.description).toBe("their words");
    expect(stored?.tagTypeId).toBe(theirStyle);
    expect(await itemsWithTag(theirs)).toHaveLength(1);
    expect(await itemsWithTag(mine.tag.linen)).toHaveLength(11);
    expect(
      await db.select().from(tags).where(inArray(tags.id, [mine.tag.linen])),
    ).toHaveLength(1);
  });
});
