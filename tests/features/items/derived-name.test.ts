import { and, eq, sql } from "drizzle-orm";
import { beforeEach, describe, expect, it } from "vitest";

import { db } from "../../../src/db";
import {
  itemTags,
  items,
  photos,
  tagTypes,
  tags,
  users,
} from "../../../src/db/schema";
import { derivedName } from "../../../src/features/items/derived-name";
import { listArchived } from "../../../src/features/items/lifecycle";
import { listBands } from "../../../src/features/query/bands";
import { searchItems } from "../../../src/features/query/search";
import { queryItems } from "../../../src/features/query/sql";
import {
  kindDimension,
  kindDimensionId,
  qualifierDimension,
  qualifierDimensionId,
} from "../../../src/features/vocabulary/dimensions";
import { seedVocabulary } from "../../../src/features/vocabulary/seed";
import { listTagTypes } from "../../../src/features/vocabulary/tag-types";
import { recordSql, resetTestDb } from "../../helpers/db";

/**
 * **FR-2.5 — a piece with no name is named by its tags** — and NFR-8.3, the
 * alt text that says the same thing out loud.
 *
 * Plan 1 left both as placeholders: every unnamed piece read "Piece added 3
 * November 2026", because no tag vocabulary existed to derive from. This spec
 * covers the two halves of the completed rule — the string (`derivedName`)
 * and the two columns the string is built from (`derivedNameColumns`, in
 * every statement that draws a tile) — plus the thing that is invisible when
 * it breaks: that naming forty pieces costs no more statements than naming
 * one.
 */

const CREATED = new Date("2026-11-03T09:00:00.000Z");

async function createUser(email: string, seed = true): Promise<string> {
  const [row] = await db
    .insert(users)
    .values({
      email,
      passwordHash: "not-a-real-hash",
      emailVerifiedAt: new Date(),
    })
    .returning({ id: users.id });
  if (seed) {
    await seedVocabulary(row.id);
  }
  return row.id;
}

async function createItem(
  userId: string,
  options: { name?: string | null; createdAt?: string } = {},
): Promise<string> {
  const [row] = await db
    .insert(items)
    .values({
      userId,
      name: options.name ?? null,
      ...(options.createdAt === undefined
        ? {}
        : { createdAt: sql`${options.createdAt}::timestamptz` }),
    })
    .returning({ id: items.id });
  await db.insert(photos).values({
    userId,
    itemId: row.id,
    originalBytes: 2_169_105,
    thumbBytes: 18_432,
    status: "ready",
  });
  const [photo] = await db
    .select({ id: photos.id })
    .from(photos)
    .where(eq(photos.itemId, row.id));
  await db
    .update(items)
    .set({ primaryPhotoId: photo.id })
    .where(eq(items.id, row.id));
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

/**
 * `id` is given explicitly wherever a test turns on an ordering tiebreak.
 * Behind `position` and `lower(name)` there is only a random uuid, so an
 * assertion left to one passes on a coin toss — this project has shipped
 * four of those. A pinned id that sorts *against* the expected answer makes
 * the test fail three times out of three when the name key is removed.
 */
async function createTag(
  userId: string,
  tagTypeId: string,
  name: string,
  position = 0,
  id?: string,
): Promise<string> {
  const [row] = await db
    .insert(tags)
    .values({ userId, tagTypeId, name, position, ...(id === undefined ? {} : { id }) })
    .returning({ id: tags.id });
  return row.id;
}

/** A uuid that sorts by its last byte, for the tiebreak tests. */
function tagId(suffix: string): string {
  return `7a600000-0000-4000-8000-0000000000${suffix}`;
}

/** Writes the pair directly, so a test can build states the app refuses. */
async function link(itemId: string, tagId: string): Promise<void> {
  await db.insert(itemTags).values({ itemId, tagId });
}

/**
 * Puts a named tag of a named dimension on a piece, at a given position —
 * reusing the shipped value when the vocabulary already has one, since
 * "shirt" and "trousers" are seeded into Category (FR-5.2) and `tags` is
 * unique on `(user_id, tag_type_id, lower(name))`.
 */
async function tagWith(
  userId: string,
  itemId: string,
  typeName: string,
  tagName: string,
  position = 0,
  id?: string,
): Promise<string> {
  const typeId = await typeIdByName(userId, typeName);
  const [existing] = await db
    .select({ id: tags.id })
    .from(tags)
    .where(
      and(
        eq(tags.userId, userId),
        eq(tags.tagTypeId, typeId),
        eq(tags.name, tagName),
      ),
    );
  const chosen =
    existing === undefined
      ? await createTag(userId, typeId, tagName, position, id)
      : existing.id;
  if (existing !== undefined) {
    await db.update(tags).set({ position }).where(eq(tags.id, chosen));
  }
  await link(itemId, chosen);
  return chosen;
}

async function gridNames(userId: string): Promise<Map<string, string>> {
  const page = await queryItems({ userId, filters: [], sort: "newest", limit: 40 });
  return new Map(page.items.map((item) => [item.id, item.displayName]));
}

describe("derivedName — FR-2.5's rule, as a string", () => {
  it("builds a name from colour and category", () => {
    expect(
      derivedName({
        category: "overshirt",
        colours: ["beige"],
        createdAt: CREATED,
      }),
    ).toBe("Beige overshirt");
  });

  it("uses category alone when there is no colour", () => {
    expect(derivedName({ category: "overshirt", createdAt: CREATED })).toBe(
      "Overshirt",
    );
    expect(
      derivedName({ category: "overshirt", colours: [], createdAt: CREATED }),
    ).toBe("Overshirt");
  });

  it("uses the first colour when there are several", () => {
    expect(
      derivedName({
        category: "overshirt",
        colours: ["beige", "charcoal"],
        createdAt: CREATED,
      }),
    ).toBe("Beige overshirt");
  });

  it("names a piece by its colour when that is all it has", () => {
    // Not in the plan's list, and the alternative is worse: a date tells the
    // user nothing about the garment, and "Beige" is something they own.
    expect(derivedName({ colours: ["beige"], createdAt: CREATED })).toBe(
      "Beige",
    );
  });

  it("falls back to a date-based name with neither", () => {
    expect(derivedName({ createdAt: CREATED })).toMatch(/^Piece added/);
    // The exact string plan 1 shipped: `placeholderName`, unchanged. Plan 2's
    // later tasks assert this prefix, so it is load-bearing.
    expect(derivedName({ createdAt: CREATED })).toBe(
      "Piece added 3 November 2026",
    );
  });

  it("capitalises the first word only", () => {
    expect(
      derivedName({
        category: "t-shirt",
        colours: ["off white"],
        createdAt: CREATED,
      }),
    ).toBe("Off white t-shirt");
    // The user's own tags may be capitalised; the derived name is a sentence
    // fragment, not a title, and the same lowercasing `altTextFor` already
    // does keeps the two readings of one piece identical.
    expect(
      derivedName({
        category: "Overshirt",
        colours: ["Beige"],
        createdAt: CREATED,
      }),
    ).toBe("Beige overshirt");
  });

  it("ignores a blank tag rather than naming a piece after a space", () => {
    expect(
      derivedName({
        category: "  ",
        colours: ["   ", "beige"],
        createdAt: CREATED,
      }),
    ).toBe("Beige");
    expect(
      derivedName({ category: "", colours: [null], createdAt: CREATED }),
    ).toMatch(/^Piece added/);
  });

  it("capitalises a character that JavaScript stores as two", () => {
    // `phrase.slice(0, 1).toUpperCase() + phrase.slice(1)` addresses a
    // UTF-16 code unit, so for any character outside the BMP it upper-cases
    // a lone surrogate — which is a no-op — and hands back the string it was
    // given. (It does not *corrupt* it: the two halves are rejoined. The
    // defect is the silently missing capital.) Deseret has a case mapping
    // and lives at U+10428, so it is the cheapest thing that tells the two
    // implementations apart; an emoji would not, having no upper case.
    expect(
      derivedName({ category: "\u{10428}eseret jacket", createdAt: CREATED }),
    ).toBe("\u{10400}eseret jacket");
  });
});

describe("the two spellings of the naming dimensions agree", () => {
  beforeEach(async () => {
    await resetTestDb();
  });

  /** The ids Postgres picks, which is what the projection actually uses. */
  async function dimensionIdsInSql(
    userId: string,
  ): Promise<{ kind: string | null; qualifier: string | null }> {
    const [row] = await db
      .select({
        kind: kindDimensionId(userId),
        qualifier: qualifierDimensionId(userId),
      })
      .from(users)
      .where(eq(users.id, userId));
    return row;
  }

  it("picks the same kind and qualifier as the TypeScript rule", async () => {
    const userId = await createUser("agree@example.com");
    const types = await listTagTypes({ userId });

    const inSql = await dimensionIdsInSql(userId);
    expect(inSql.kind).toBe(kindDimension(types)?.id);
    expect(inSql.qualifier).toBe(qualifierDimension(types)?.id);
    // And for the shipped vocabulary those are the two FR-2.5 names.
    expect(inSql.kind).toBe(await typeIdByName(userId, "Category"));
    expect(inSql.qualifier).toBe(await typeIdByName(userId, "Colour"));
  });

  it("still agrees once the vocabulary is hidden, re-ruled and reordered", async () => {
    const userId = await createUser("agree-moved@example.com");
    // Category hidden, Colour made one-value, Pattern moved to the front:
    // every clause of the rule now changes the answer.
    await db
      .update(tagTypes)
      .set({ hidden: true })
      .where(
        and(
          eq(tagTypes.userId, userId),
          eq(tagTypes.id, await typeIdByName(userId, "Category")),
        ),
      );
    await db
      .update(tagTypes)
      .set({ position: -1 })
      .where(eq(tagTypes.id, await typeIdByName(userId, "Pattern")));
    await db
      .update(tagTypes)
      .set({ appliesToItems: false })
      .where(eq(tagTypes.id, await typeIdByName(userId, "Style")));

    const types = await listTagTypes({ userId });
    const inSql = await dimensionIdsInSql(userId);
    expect(inSql.kind).toBe(kindDimension(types)?.id);
    expect(inSql.qualifier).toBe(qualifierDimension(types)?.id);
    // Pattern is now the leading one-value dimension, and General the
    // leading several-value one that still applies to items.
    expect(inSql.kind).toBe(await typeIdByName(userId, "Pattern"));
    expect(inSql.qualifier).toBe(await typeIdByName(userId, "Colour"));
  });

  it("agrees that an account with no usable dimension has none", async () => {
    const userId = await createUser("agree-none@example.com", false);
    const types = await listTagTypes({ userId });
    const inSql = await dimensionIdsInSql(userId);
    expect(kindDimension(types)).toBeUndefined();
    expect(qualifierDimension(types)).toBeUndefined();
    expect(inSql.kind).toBeNull();
    expect(inSql.qualifier).toBeNull();
  });
});

describe("the projection — FR-2.5 everywhere a piece is listed", () => {
  beforeEach(async () => {
    await resetTestDb();
  });

  it("names an unnamed piece from its Category and Colour tags", async () => {
    const userId = await createUser("grid@example.com");
    const itemId = await createItem(userId);
    await tagWith(userId, itemId, "Category", "overshirt");
    await tagWith(userId, itemId, "Colour", "beige");

    expect((await gridNames(userId)).get(itemId)).toBe("Beige overshirt");
  });

  it("leaves a name the user set alone", async () => {
    const userId = await createUser("named@example.com");
    const itemId = await createItem(userId, { name: "Goa shirt" });
    await tagWith(userId, itemId, "Category", "overshirt");
    await tagWith(userId, itemId, "Colour", "beige");

    expect((await gridNames(userId)).get(itemId)).toBe("Goa shirt");
  });

  it("keeps the date placeholder for a piece with no tags at all", async () => {
    const userId = await createUser("untagged@example.com");
    const itemId = await createItem(userId, {
      createdAt: "2026-11-03 09:00:00+00",
    });

    expect((await gridNames(userId)).get(itemId)).toBe(
      "Piece added 3 November 2026",
    );
  });

  it("uses the first Colour when a piece has several", async () => {
    const userId = await createUser("colours@example.com");
    const itemId = await createItem(userId);
    await tagWith(userId, itemId, "Category", "overshirt");
    // Written out of order, so the answer cannot come from the heap.
    await tagWith(userId, itemId, "Colour", "charcoal", 1);
    await tagWith(userId, itemId, "Colour", "beige", 0);

    expect((await gridNames(userId)).get(itemId)).toBe("Beige overshirt");
  });

  it("breaks a tie on position by name, not by uuid", async () => {
    const userId = await createUser("tied@example.com");
    const itemId = await createItem(userId);
    await tagWith(userId, itemId, "Category", "overshirt");
    // Every user-created tag takes `position` 0, so a tie here is the
    // ordinary case rather than an edge. The ids are pinned *against* the
    // expected answer — "charcoal" sorts first by uuid — so dropping
    // `lower(name)` from the order fails this three times out of three
    // instead of one in two.
    await tagWith(userId, itemId, "Colour", "charcoal", 0, tagId("01"));
    await tagWith(userId, itemId, "Colour", "beige", 0, tagId("02"));

    expect((await gridNames(userId)).get(itemId)).toBe("Beige overshirt");
  });

  it("picks one Category when a one-value type holds two", async () => {
    // Task 2 keeps both pairs when a type is narrowed to one value, so this
    // state is reachable and "the Category" is not unique. The pick is the
    // one the editing screen shows first (`listItemTags`' order), so the
    // name agrees with the screen.
    const userId = await createUser("two-categories@example.com");
    const itemId = await createItem(userId);
    await tagWith(userId, itemId, "Colour", "beige");
    await tagWith(userId, itemId, "Category", "trousers", 1);
    await tagWith(userId, itemId, "Category", "overshirt", 0);
    expect((await gridNames(userId)).get(itemId)).toBe("Beige overshirt");

    // And tied on position, which is what two tags the *user* added look
    // like. Ids pinned against the answer again: "overshirt" sorts first by
    // uuid, "anorak" first by name.
    const tied = await createUser("two-tied@example.com");
    const tiedItem = await createItem(tied);
    await tagWith(tied, tiedItem, "Colour", "beige");
    await tagWith(tied, tiedItem, "Category", "overshirt", 0, tagId("03"));
    await tagWith(tied, tiedItem, "Category", "anorak", 0, tagId("04"));
    expect((await gridNames(tied)).get(tiedItem)).toBe("Beige anorak");
  });

  it("ignores a hidden dimension", async () => {
    // FR-5.4: hiding is a display choice. A name derived from a dimension
    // the user has taken off every screen cannot be traced back to anything
    // they can see, so the derivation honours the same declaration
    // `listItemTags` does.
    const userId = await createUser("hidden@example.com");
    const itemId = await createItem(userId);
    await tagWith(userId, itemId, "Category", "overshirt");
    await tagWith(userId, itemId, "Colour", "beige");
    await db
      .update(tagTypes)
      .set({ hidden: true })
      .where(eq(tagTypes.id, await typeIdByName(userId, "Category")));

    // Colour is still visible, so the piece is still not nameless.
    expect((await gridNames(userId)).get(itemId)).toBe("Beige");
  });

  it("ignores a dimension that no longer applies to items", async () => {
    const userId = await createUser("outfits-only@example.com");
    const itemId = await createItem(userId);
    await tagWith(userId, itemId, "Category", "overshirt");
    await tagWith(userId, itemId, "Colour", "beige");
    await db
      .update(tagTypes)
      .set({ appliesToItems: false })
      .where(eq(tagTypes.id, await typeIdByName(userId, "Colour")));

    expect((await gridNames(userId)).get(itemId)).toBe("Overshirt");
  });

  it("reads the naming dimensions from this account's vocabulary only", async () => {
    const mine = await createUser("mine@example.com");
    const theirs = await createUser("theirs@example.com");
    const itemId = await createItem(mine);
    await tagWith(mine, itemId, "Category", "overshirt");

    // Their Category sits *before* mine in display order, so an unscoped
    // dimension lookup would resolve to theirs — and the link below would
    // then name my piece after their tag. This is what pins
    // `dimension.user_id`; `chosen.tag_type_id = <that dimension>` is what
    // keeps a stranger's tag out of the probe once it is right.
    const theirKind = await typeIdByName(theirs, "Category");
    await db
      .update(tagTypes)
      .set({ position: -5 })
      .where(eq(tagTypes.id, theirKind));
    const theirTag = await createTag(theirs, theirKind, "aubergine");
    // Written directly, which is the only way to reach it: every writer of
    // `item_tags` checks both sides.
    await link(itemId, theirTag);

    expect((await gridNames(mine)).get(itemId)).toBe("Overshirt");
  });

  it("ignores a tag row that does not belong to the account it sits under", async () => {
    // A tag whose `user_id` is a stranger's while its `tag_type_id` is mine.
    // Nothing in the app writes it — `createTag` sets both from one
    // argument — and no foreign key forbids it, which is exactly why the
    // projection scopes the tag as well as its dimension (CLAUDE.md's
    // one-boundary rule). Without `chosen.user_id` this names my piece
    // "Aubergine overshirt".
    const mine = await createUser("row-scope@example.com");
    const theirs = await createUser("row-scope-stranger@example.com");
    const itemId = await createItem(mine);
    await tagWith(mine, itemId, "Category", "overshirt");

    const [smuggled] = await db
      .insert(tags)
      .values({
        userId: theirs,
        tagTypeId: await typeIdByName(mine, "Colour"),
        name: "aubergine",
      })
      .returning({ id: tags.id });
    await link(itemId, smuggled.id);

    expect((await gridNames(mine)).get(itemId)).toBe("Overshirt");
  });

  it("says the same name on every surface that lists a piece", async () => {
    const userId = await createUser("surfaces@example.com");
    const itemId = await createItem(userId);
    await tagWith(userId, itemId, "Category", "overshirt");
    await tagWith(userId, itemId, "Colour", "beige");

    const hits = await searchItems({ userId, q: "overshirt" });
    expect(hits.map((hit) => hit.displayName)).toEqual(["Beige overshirt"]);

    const bands = await listBands({ userId, filters: [] });
    expect(
      bands.bands.flatMap((band) =>
        band.preview.map((item) => item.displayName),
      ),
    ).toEqual(["Beige overshirt"]);

    await db
      .update(items)
      .set({ archivedAt: new Date() })
      .where(eq(items.id, itemId));
    const archived = await listArchived({ userId });
    expect(archived.map((item) => item.displayName)).toEqual([
      "Beige overshirt",
    ]);
  });

  it("carries the two tags the alt text needs (NFR-8.3)", async () => {
    const userId = await createUser("alt@example.com");
    const itemId = await createItem(userId, { name: "Goa shirt" });
    await tagWith(userId, itemId, "Category", "shirt");
    await tagWith(userId, itemId, "Colour", "beige");

    const page = await queryItems({
      userId,
      filters: [],
      sort: "newest",
      limit: 40,
    });
    expect(page.items[0]).toMatchObject({
      id: itemId,
      displayName: "Goa shirt",
      category: "shirt",
      colour: "beige",
    });
  });
});

describe("naming a page costs no statement per piece", () => {
  beforeEach(async () => {
    await resetTestDb();
  });

  /**
   * One piece, forty pieces, and forty tag types, each with their tags —
   * enough that a per-row dimension lookup shows up in the plan and a
   * per-piece round trip shows up in the count.
   */
  async function wardrobe(
    userId: string,
    pieces: number,
  ): Promise<void> {
    const categoryId = await typeIdByName(userId, "Category");
    const colourId = await typeIdByName(userId, "Colour");
    // Forty more dimensions, so a lookup whose cost tracks the vocabulary
    // rather than the page is visible in `EXPLAIN`.
    await db.insert(tagTypes).values(
      Array.from({ length: 40 }, (_, index) => ({
        userId,
        name: `Unused ${index}`,
        position: 10 + index,
      })),
    );
    const categoryTag = await createTag(userId, categoryId, "overshirt");
    const colourTag = await createTag(userId, colourId, "beige");
    for (let index = 0; index < pieces; index++) {
      const itemId = await createItem(userId);
      await link(itemId, categoryTag);
      await link(itemId, colourTag);
    }
    await db.execute(sql`analyze items, item_tags, tags, tag_types`);
  }

  it("issues the same statements for forty pieces as for one", async () => {
    const one = await createUser("one@example.com");
    await wardrobe(one, 1);
    const forty = await createUser("forty@example.com");
    await wardrobe(forty, 40);

    const query = { filters: [], sort: "newest" as const, limit: 40 };
    const single = await recordSql(() => queryItems({ userId: one, ...query }));
    const page = await recordSql(() => queryItems({ userId: forty, ...query }));

    // The whole point: an N+1 here returns *identical names*, so only the
    // statement count catches it.
    expect(single.result.items).toHaveLength(1);
    expect(page.result.items).toHaveLength(40);
    for (const item of page.result.items) {
      expect(item.displayName).toBe("Beige overshirt");
    }
    expect(page.statements).toHaveLength(single.statements.length);
    expect(page.statements).toHaveLength(2);

    // And the same for the three other surfaces that draw a tile.
    const searched = await recordSql(() =>
      searchItems({ userId: forty, q: "overshirt" }),
    );
    expect(searched.result).toHaveLength(40);
    expect(searched.statements).toHaveLength(1);

    const banded = await recordSql(() =>
      listBands({ userId: forty, filters: [] }),
    );
    expect(banded.result.bands[0].preview[0].displayName).toBe(
      "Beige overshirt",
    );
    expect(banded.statements).toHaveLength(2);

    const archived = await recordSql(() => listArchived({ userId: forty }));
    expect(archived.result).toEqual([]);
    expect(archived.statements).toHaveLength(1);
  });

  it("looks the naming dimensions up once per statement, not once per piece", async () => {
    const userId = await createUser("plan@example.com");
    await wardrobe(userId, 40);

    const { statements } = await recordSql(() =>
      queryItems({ userId, filters: [], sort: "newest", limit: 40 }),
    );
    const [page] = statements;
    // FR-2.5's two dimension lookups are the only reason this statement
    // names a type at all.
    expect(page.text.match(/tag_types/g) ?? []).toHaveLength(2);

    // The assertion that makes a per-row lookup fail: both lookups are
    // uncorrelated, so Postgres runs each **once** for the whole statement
    // (`InitPlan`). Scoping them on `items.user_id` instead of the query's
    // own user id would correlate them, and these would read `loops=40`.
    const nodes = await planNodes(page.text, page.values);
    const vocabularyScans = nodes.filter(
      (node) => node["Relation Name"] === "tag_types",
    );
    expect(vocabularyScans).toHaveLength(2);
    for (const scan of vocabularyScans) {
      expect(scan["Actual Loops"]).toBe(1);
    }
  });
});

type PlanNode = Record<string, unknown> & {
  "Relation Name"?: string;
  "Actual Loops"?: number;
  Plans?: PlanNode[];
};

/**
 * Every node of the plan Postgres actually ran for a recorded statement.
 *
 * `db.$client.query` rather than `db.execute`, because the statement comes
 * back from `recordSql` with its parameters beside it and has to be sent the
 * same way it was sent the first time — `sql.raw` of a text containing `$1`
 * fails with "there is no parameter $1".
 */
async function planNodes(
  text: string,
  values: unknown[],
): Promise<PlanNode[]> {
  const explained = await db.$client.query({
    text: `explain (analyze, format json) ${text}`,
    values,
  });
  const [{ Plan: root }] = (
    explained.rows as Array<{ "QUERY PLAN": Array<{ Plan: PlanNode }> }>
  )[0]["QUERY PLAN"];
  const flattened: PlanNode[] = [];
  const pending: PlanNode[] = [root];
  while (pending.length > 0) {
    const node = pending.pop() as PlanNode;
    flattened.push(node);
    for (const child of node.Plans ?? []) {
      pending.push(child);
    }
  }
  return flattened;
}
