import { and, asc, eq, sql } from "drizzle-orm";
import { beforeEach, describe, expect, it } from "vitest";

import { db } from "../../../src/db";
import {
  items,
  outfitItems,
  outfitTags,
  outfits,
  tagTypes,
  tags,
  users,
} from "../../../src/db/schema";
import { env } from "../../../src/env";
import {
  createOutfit,
  deleteOutfit,
  getOutfit,
  renameOutfit,
} from "../../../src/features/outfits/manage";
import { seedVocabulary } from "../../../src/features/vocabulary/seed";
import { resetTestDb } from "../../helpers/db";

/** A well-formed id that was never issued. */
const MISSING_UUID = "00000000-0000-4000-8000-000000000000";

/** Not an id at all — the shape that raises SQLSTATE 22P02 unguarded. */
const MALFORMED_ID = "not-a-uuid";

/**
 * **Pinned piece ids, and the ordering test is the reason.**
 *
 * `getOutfit` orders by the stored `position`, and an assertion that the
 * pieces come back `[c, a, b]` is worthless if `[c, a, b]` is also the order
 * the heap, the ids or `created_at` would give. These three are inserted in
 * the order a, b, c and ascend in that same order as uuids, so the expected
 * order below differs from insertion order, from id order and from
 * `created_at` order at once. This project has shipped four assertions
 * resolved by a uuid coin toss; this is not a fifth.
 */
const PIECE_IDS = {
  a: "11111111-1111-4111-8111-111111111111",
  b: "22222222-2222-4222-8222-222222222222",
  c: "33333333-3333-4333-8333-333333333333",
} as const;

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

/**
 * A piece, straight into `items` — no photograph and no upload. The capture
 * path is plan 1's and is tested there; what these tests need is a row with
 * an owner, and `createItemFromPhoto` would add an object store and a worker
 * stub to every one of them.
 */
async function insertItem(userId: string, id?: string): Promise<string> {
  const [row] = await db
    .insert(items)
    .values(id === undefined ? { userId } : { id, userId })
    .returning({ id: items.id });
  return row.id;
}

async function insertItems(userId: string, count: number): Promise<string[]> {
  const ids: string[] = [];
  for (let index = 0; index < count; index++) {
    ids.push(await insertItem(userId));
  }
  return ids;
}

/** A tag of this account's, for the cascade assertions. */
async function insertTag(userId: string, name: string): Promise<string> {
  const [type] = await db
    .select({ id: tagTypes.id })
    .from(tagTypes)
    .where(and(eq(tagTypes.userId, userId), eq(tagTypes.name, "Style")));
  const [row] = await db
    .insert(tags)
    .values({ userId, tagTypeId: type.id, name })
    .returning({ id: tags.id });
  return row.id;
}

/** A tag in a named built-in dimension, for the rules that dimension carries. */
async function insertTagIn(
  userId: string,
  typeName: string,
  name: string,
): Promise<string> {
  const [type] = await db
    .select({ id: tagTypes.id })
    .from(tagTypes)
    .where(and(eq(tagTypes.userId, userId), eq(tagTypes.name, typeName)));
  const [row] = await db
    .insert(tags)
    .values({ userId, tagTypeId: type.id, name })
    .returning({ id: tags.id });
  return row.id;
}

/** The membership rows of one outfit, in stored order. */
async function membership(
  outfitId: string,
): Promise<Array<{ itemId: string; position: number }>> {
  return db
    .select({ itemId: outfitItems.itemId, position: outfitItems.position })
    .from(outfitItems)
    .where(eq(outfitItems.outfitId, outfitId))
    .orderBy(asc(outfitItems.position), asc(outfitItems.itemId));
}

async function countOutfits(userId: string): Promise<number> {
  const [row] = await db
    .select({ total: sql<string>`count(*)` })
    .from(outfits)
    .where(eq(outfits.userId, userId));
  return Number(row.total);
}

/** Forces a row's creation timestamp, so a date-derived name is assertable. */
async function backdateOutfit(outfitId: string, when: Date): Promise<void> {
  await db
    .update(outfits)
    .set({ createdAt: when })
    .where(eq(outfits.id, outfitId));
}

describe("outfit creation, renaming, reading and deletion", () => {
  let userId: string;
  let strangerId: string;

  beforeEach(async () => {
    await resetTestDb();
    userId = await createUser("owner@example.com");
    strangerId = await createUser("stranger@example.com");
  });

  it("creates an outfit from three pieces", async () => {
    const [a, b, c] = await insertItems(userId, 3);

    const created = await createOutfit({ userId, itemIds: [a, b, c] });
    expect(created.ok).toBe(true);
    const outfitId = created.ok ? created.value.outfitId : "";

    // Not just `ok`: the three pieces are really attached, in the order they
    // were given, at dense positions — which is what the moodboard reads.
    expect(await membership(outfitId)).toEqual([
      { itemId: a, position: 0 },
      { itemId: b, position: 1 },
      { itemId: c, position: 2 },
    ]);
  });

  // FR-9.3
  it("refuses fewer than two pieces", async () => {
    const [a] = await insertItems(userId, 1);

    const one = await createOutfit({ userId, itemIds: [a] });
    expect(one.ok === false && one.error).toBe("too_few_items");

    const none = await createOutfit({ userId, itemIds: [] });
    expect(none.ok === false && none.error).toBe("too_few_items");

    // The same piece twice is one piece, not two — and must not reach the
    // primary key as a duplicate-row error either.
    const twice = await createOutfit({ userId, itemIds: [a, a] });
    expect(twice.ok === false && twice.error).toBe("too_few_items");

    expect(await countOutfits(userId)).toBe(0);
  });

  it("refuses a piece belonging to another user", async () => {
    // Two well-formed ids, so the refusal cannot come from the arity check or
    // from id validation — the only thing wrong with this input is the owner.
    const mine = await insertItem(userId);
    const theirs = await insertItem(strangerId);

    const foreign = await createOutfit({ userId, itemIds: [mine, theirs] });
    expect(foreign.ok === false && foreign.error).toBe("item_not_found");

    // A never-issued id, a stranger's id and a deleted id are one answer.
    const deleted = await insertItem(userId);
    await db.delete(items).where(eq(items.id, deleted));
    const missing = await createOutfit({
      userId,
      itemIds: [mine, MISSING_UUID],
    });
    const gone = await createOutfit({ userId, itemIds: [mine, deleted] });
    const malformed = await createOutfit({
      userId,
      itemIds: [mine, MALFORMED_ID],
    });
    expect([missing, gone, malformed]).toEqual([foreign, foreign, foreign]);

    // Nothing half-created.
    expect(await countOutfits(userId)).toBe(0);
    expect(await db.select().from(outfitItems)).toHaveLength(0);
  });

  // FR-9.3 — "the same item can belong to any number of outfits".
  it("allows the same piece in several outfits", async () => {
    const [a, b, c] = await insertItems(userId, 3);

    const first = await createOutfit({ userId, itemIds: [a, b] });
    const second = await createOutfit({ userId, itemIds: [a, c] });
    const third = await createOutfit({ userId, itemIds: [a, b, c] });

    expect([first.ok, second.ok, third.ok]).toEqual([true, true, true]);

    const [row] = await db
      .select({ total: sql<string>`count(*)` })
      .from(outfitItems)
      .where(eq(outfitItems.itemId, a));
    expect(Number(row.total)).toBe(3);
  });

  it("allows two outfits with the same name", async () => {
    const [a, b] = await insertItems(userId, 2);

    const first = await createOutfit({ userId, name: "Sunday", itemIds: [a, b] });
    // Asserted against a real second insert rather than against the absence
    // of an index: a unique index added later must turn this red.
    const second = await createOutfit({ userId, name: "Sunday", itemIds: [a, b] });

    expect([first.ok, second.ok]).toEqual([true, true]);
    const named = await db
      .select({ id: outfits.id })
      .from(outfits)
      .where(and(eq(outfits.userId, userId), eq(outfits.name, "Sunday")));
    expect(named).toHaveLength(2);
    expect(new Set(named.map((row) => row.id)).size).toBe(2);
  });

  // FR-9.4
  it("falls back to a date-based display name when unnamed", async () => {
    const [a, b] = await insertItems(userId, 2);
    const created = await createOutfit({ userId, itemIds: [a, b] });
    const outfitId = created.ok ? created.value.outfitId : "";
    await backdateOutfit(outfitId, new Date("2026-11-03T09:00:00Z"));

    const read = await getOutfit({ userId, outfitId });
    expect(read.ok).toBe(true);
    // The whole string, not just the prefix: a placeholder that ignored
    // `created_at` would still match /^Outfit, /.
    expect(read.ok && read.value.displayName).toBe("Outfit, 3 November 2026");
    expect(read.ok && read.value.name).toBeNull();
  });

  it("renaming to null restores the placeholder", async () => {
    const [a, b] = await insertItems(userId, 2);
    const created = await createOutfit({ userId, itemIds: [a, b] });
    const outfitId = created.ok ? created.value.outfitId : "";
    await backdateOutfit(outfitId, new Date("2026-11-03T09:00:00Z"));

    const named = await renameOutfit({ userId, outfitId, name: "Sunday" });
    expect(named.ok && named.value.displayName).toBe("Sunday");
    expect(named.ok && named.value.name).toBe("Sunday");

    const cleared = await renameOutfit({ userId, outfitId, name: null });
    expect(cleared.ok && cleared.value.displayName).toBe("Outfit, 3 November 2026");
    expect(cleared.ok && cleared.value.name).toBeNull();

    // A name of nothing but spaces is no name, not a blank one.
    await renameOutfit({ userId, outfitId, name: "Sunday" });
    const blanked = await renameOutfit({ userId, outfitId, name: "   " });
    expect(blanked.ok && blanked.value.name).toBeNull();
    expect(blanked.ok && blanked.value.displayName).toBe(
      "Outfit, 3 November 2026",
    );
  });

  it("refuses creation at the outfit cap", async () => {
    const cap = env.MAX_OUTFITS_PER_ACCOUNT;
    const [a, b] = await insertItems(userId, 2);

    // Real rows, one short of the cap — the counter is not stubbed, so a cap
    // that read the wrong table or the wrong account would not fire here.
    await db
      .insert(outfits)
      .values(
        Array.from({ length: cap - 1 }, (_, index) => ({
          userId,
          name: `filler-${index}`,
        })),
      );

    const last = await createOutfit({ userId, itemIds: [a, b] });
    expect(last.ok).toBe(true);

    const over = await createOutfit({ userId, itemIds: [a, b] });
    expect(over.ok === false && over.error).toBe("outfit_cap_reached");
    expect(await countOutfits(userId)).toBe(cap);

    // The cap is per account: the stranger is unaffected.
    const [theirA, theirB] = await insertItems(strangerId, 2);
    const theirs = await createOutfit({
      userId: strangerId,
      itemIds: [theirA, theirB],
    });
    expect(theirs.ok).toBe(true);
  });

  // FR-9.8
  it("deleting an outfit keeps every piece", async () => {
    const [a, b, c] = await insertItems(userId, 3);
    const created = await createOutfit({ userId, itemIds: [a, b, c] });
    const outfitId = created.ok ? created.value.outfitId : "";

    const removed = await deleteOutfit({ userId, outfitId });
    expect(removed.ok).toBe(true);
    expect(await db.select().from(items)).toHaveLength(3);
    expect(await countOutfits(userId)).toBe(0);
  });

  it("deleting an outfit removes its membership and tag rows", async () => {
    const [a, b] = await insertItems(userId, 2);
    const created = await createOutfit({ userId, itemIds: [a, b] });
    const outfitId = created.ok ? created.value.outfitId : "";
    const tagId = await insertTag(userId, "voyage");
    await db.insert(outfitTags).values({ outfitId, tagId });

    // A second outfit, so the delete has to be scoped rather than total.
    const other = await createOutfit({ userId, itemIds: [a, b] });
    const otherId = other.ok ? other.value.outfitId : "";
    await db.insert(outfitTags).values({ outfitId: otherId, tagId });

    expect((await deleteOutfit({ userId, outfitId })).ok).toBe(true);

    expect(await membership(outfitId)).toHaveLength(0);
    expect(
      await db
        .select()
        .from(outfitTags)
        .where(eq(outfitTags.outfitId, outfitId)),
    ).toHaveLength(0);

    // The vocabulary itself survives, and so does the other outfit's tag.
    expect(await db.select().from(tags).where(eq(tags.id, tagId))).toHaveLength(
      1,
    );
    expect(await membership(otherId)).toHaveLength(2);
    expect(
      await db.select().from(outfitTags).where(eq(outfitTags.outfitId, otherId)),
    ).toHaveLength(1);
  });

  it("getOutfit returns pieces in their stored order", async () => {
    const a = await insertItem(userId, PIECE_IDS.a);
    const b = await insertItem(userId, PIECE_IDS.b);
    const c = await insertItem(userId, PIECE_IDS.c);

    // Inserted a, b, c; stored as c, a, b — so the expected order is not the
    // insertion order, not ascending by id, and not by `created_at`.
    const created = await createOutfit({ userId, itemIds: [c, a, b] });
    const outfitId = created.ok ? created.value.outfitId : "";

    const read = await getOutfit({ userId, outfitId });
    expect(read.ok).toBe(true);
    expect(read.ok && read.value.items.map((item) => item.id)).toEqual([
      c,
      a,
      b,
    ]);
  });

  it("getOutfit returns the outfit's own tags", async () => {
    const [a, b] = await insertItems(userId, 2);
    const created = await createOutfit({ userId, itemIds: [a, b] });
    const outfitId = created.ok ? created.value.outfitId : "";
    const tagId = await insertTag(userId, "voyage");
    await db.insert(outfitTags).values({ outfitId, tagId });

    const read = await getOutfit({ userId, outfitId });
    expect(read.ok && read.value.tags.map((tag) => tag.name)).toEqual([
      "voyage",
    ]);
    expect(read.ok && read.value.tags[0].typeName).toBe("Style");
  });

  /**
   * **The two reads of an outfit's tags must agree** (H52).
   *
   * `listOutfitTags` (plan 4 Task 3) applies `hidden` and
   * `applies_to_outfits`; this one did not, so the outfit hero could render a
   * chip from a dimension the user has hidden, beside a tagging sheet that
   * correctly refuses to show it. Reachable without anything unusual: plan 2
   * Task 2 deliberately does **not** cull existing pairs when a type is
   * hidden or flipped, so every outfit tagged before that change keeps the
   * chip. FR-5.4 hides a dimension from the vocabulary surfaces, and an
   * outfit's own chips are one of those surfaces.
   */
  it("getOutfit omits tags whose dimension is hidden or not for outfits", async () => {
    const [a, b] = await insertItems(userId, 2);
    const created = await createOutfit({ userId, itemIds: [a, b] });
    const outfitId = created.ok ? created.value.outfitId : "";

    // Three tags in three dimensions, so the two exclusions are tested
    // separately and a visible one proves the read still returns anything at
    // all — an assertion of `[]` would pass for a query that is simply broken.
    const visible = await insertTag(userId, "voyage");
    const hiddenTag = await insertTagIn(userId, "Colour", "oxblood");
    const itemsOnly = await insertTagIn(userId, "Category", "coat");
    await db.insert(outfitTags).values([
      { outfitId, tagId: visible },
      { outfitId, tagId: hiddenTag },
      { outfitId, tagId: itemsOnly },
    ]);

    await db
      .update(tagTypes)
      .set({ hidden: true })
      .where(and(eq(tagTypes.userId, userId), eq(tagTypes.name, "Colour")));
    await db
      .update(tagTypes)
      .set({ appliesToOutfits: false })
      .where(and(eq(tagTypes.userId, userId), eq(tagTypes.name, "Category")));

    const read = await getOutfit({ userId, outfitId });
    expect(read.ok && read.value.tags.map((tag) => tag.name)).toEqual([
      "voyage",
    ]);
  });

  it("refuses another user's outfit", async () => {
    const [a, b] = await insertItems(strangerId, 2);
    const created = await createOutfit({ userId: strangerId, itemIds: [a, b] });
    const theirs = created.ok ? created.value.outfitId : "";

    const mine = await createOutfit({
      userId,
      itemIds: await insertItems(userId, 2),
    });
    const deleted = mine.ok ? mine.value.outfitId : "";
    await deleteOutfit({ userId, outfitId: deleted });

    // A stranger's outfit, a never-issued id, a deleted id and a malformed id
    // are one answer, from all three functions — nothing here confirms that
    // an outfit exists.
    for (const outfitId of [theirs, MISSING_UUID, deleted, MALFORMED_ID]) {
      expect(await getOutfit({ userId, outfitId })).toEqual({
        ok: false,
        error: "not_found",
      });
      expect(await renameOutfit({ userId, outfitId, name: "mine now" })).toEqual(
        { ok: false, error: "not_found" },
      );
      expect(await deleteOutfit({ userId, outfitId })).toEqual({
        ok: false,
        error: "not_found",
      });
    }

    // And the stranger's outfit is untouched by the attempts.
    const stillTheirs = await getOutfit({
      userId: strangerId,
      outfitId: theirs,
    });
    expect(stillTheirs.ok && stillTheirs.value.name).toBeNull();
    expect(await membership(theirs)).toHaveLength(2);
  });

  /**
   * Plan 1 Task 17's `deleteAccount` does not exist yet (it is milestone 2),
   * so this is the thing that makes it inherit the right behaviour instead of
   * a cleanup list: every one of the three new tables reaches `users` by a
   * cascading path — `outfits.user_id` directly, `outfit_items` through both
   * its parents, `outfit_tags` through the outfit and through the tag.
   */
  it("deleting the account removes its outfits, memberships and tag rows", async () => {
    const [a, b] = await insertItems(userId, 2);
    const created = await createOutfit({ userId, itemIds: [a, b] });
    const outfitId = created.ok ? created.value.outfitId : "";
    await db
      .insert(outfitTags)
      .values({ outfitId, tagId: await insertTag(userId, "voyage") });

    // The stranger's outfit is the control: a cascade that took too much
    // would take this too.
    const theirs = await createOutfit({
      userId: strangerId,
      itemIds: await insertItems(strangerId, 2),
    });

    await db.delete(users).where(eq(users.id, userId));

    expect(await db.select().from(outfits)).toHaveLength(1);
    expect(await db.select().from(outfitItems)).toHaveLength(2);
    expect(await db.select().from(outfitTags)).toHaveLength(0);
    expect(theirs.ok && (await membership(theirs.value.outfitId))).toHaveLength(
      2,
    );
  });

  /**
   * The seam Task 6 writes against (Review Focus 2): deleting a piece must
   * not leave a dangling membership row, and must not take the outfit with
   * it. The two-piece floor is enforced on creation and on removal, not by a
   * database constraint — a CHECK here would make this intermediate state
   * unwritable and so would make permanent deletion of a piece impossible.
   */
  it("deleting a piece leaves the outfit with its remaining pieces", async () => {
    const [a, b, c] = await insertItems(userId, 3);
    const created = await createOutfit({ userId, itemIds: [a, b, c] });
    const outfitId = created.ok ? created.value.outfitId : "";

    await db.delete(items).where(eq(items.id, b));

    expect(await countOutfits(userId)).toBe(1);
    expect((await membership(outfitId)).map((row) => row.itemId)).toEqual([
      a,
      c,
    ]);
    const read = await getOutfit({ userId, outfitId });
    expect(read.ok && read.value.items.map((item) => item.id)).toEqual([a, c]);
  });

  // FR-8.2 — an archived piece stays attached to its outfits.
  it("keeps an archived piece in its outfit", async () => {
    const [a, b] = await insertItems(userId, 2);
    const created = await createOutfit({ userId, itemIds: [a, b] });
    const outfitId = created.ok ? created.value.outfitId : "";

    await db
      .update(items)
      .set({ archivedAt: new Date() })
      .where(eq(items.id, a));

    const read = await getOutfit({ userId, outfitId });
    expect(read.ok && read.value.items.map((item) => item.id)).toEqual([a, b]);
  });
});
