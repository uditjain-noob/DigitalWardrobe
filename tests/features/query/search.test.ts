import { eq, sql } from "drizzle-orm";
import { beforeAll, beforeEach, describe, expect, it } from "vitest";

import { db } from "../../../src/db";
import {
  itemTags,
  items,
  photos,
  tagTypes,
  tags,
  users,
} from "../../../src/db/schema";
import { listBands } from "../../../src/features/query/bands";
import { searchItems } from "../../../src/features/query/search";
import { recordSql, resetTestDb } from "../../helpers/db";

/**
 * Task 7 — FR-7.8: "search items by text, matching item names, tag names, and
 * tag descriptions", and say **which** of the three matched (the UI design's
 * "Search says why each row matched", because a description match otherwise
 * reads as a bug).
 *
 * Two things this fixture is built to make falsifiable, both of which a
 * careless implementation passes by luck:
 *
 * - **`matchedOn`'s precedence.** Name beats tag beats description *for the
 *   same piece*, so a piece that matches on exactly one field proves nothing
 *   about the ordering. Three pieces here match on two fields at once:
 *   `linenShirt` (name **and** tag), `airyScarf` (tag **and** description),
 *   and `linenBlendJacket` (two tags, which is the tie *inside* one
 *   priority).
 * - **Review Focus 5 — `%`, `_` and `\` are the user's characters, not
 *   wildcards.** Every one of the three has a *decoy* in the wardrobe that a
 *   wildcard would reach and a literal cannot: "50 shades" for `%`,
 *   "snakeXcase" for `_`, and "50% linen" for `\` (an unescaped trailing
 *   backslash turns the appended `%` into a literal one and matches it). So
 *   each test asserts the match *and* the non-match, which is the only way
 *   round that does not pass against a `like` with no escaping at all.
 */

type PieceSpec = {
  key: string;
  /** Day in 2026-11, so creation order is declaration order. */
  day: number;
  /** Last byte of the uuid, running *backwards* against the day. */
  id: string;
  name: string | null;
  tags?: TagName[];
  archived?: boolean;
};

const TAG_TYPE_OF = {
  linen: "fabric",
  "linen blend": "fabric",
  silk: "fabric",
  breathable: "feel",
  stiff: "feel",
} as const;

type TagName = keyof typeof TAG_TYPE_OF;
type TypeName = (typeof TAG_TYPE_OF)[TagName];

/** Only `breathable` has a description, and it is the one that says "linen". */
const DESCRIPTIONS: Partial<Record<TagName, string>> = {
  breathable: "cool like linen in high summer",
  stiff: "holds a shape",
};

/**
 * Ten pieces in the wardrobe plus one archived. What each contributes:
 *
 * | piece | matches "linen" via |
 * |---|---|
 * | `linenShirt` | its **name** and its `linen` tag — precedence, name wins |
 * | `plainTshirt` | its `linen` tag only |
 * | `cottonKurta` | `breathable`'s **description** only |
 * | `airyScarf` | `linen` tag **and** `breathable`'s description — tag wins |
 * | `linenBlendJacket` | two tags, `linen` and `linen blend` — one hit, and the tie is broken by name |
 * | `halfLinen` ("50% linen") | its name |
 *
 * and the four that must *not* match it: `fiftyPlain` ("50 shades"),
 * `snakeCase` ("snake_case shirt"), `snakeDecoy` ("snakeXcase shirt"),
 * `backslash` ("half\\half").
 */
const PIECES: PieceSpec[] = [
  { key: "linenShirt", day: 1, id: "0b", name: "Linen shirt", tags: ["linen"] },
  { key: "plainTshirt", day: 2, id: "0a", name: "Plain t-shirt", tags: ["linen"] },
  { key: "cottonKurta", day: 3, id: "09", name: "Cotton kurta", tags: ["breathable"] },
  {
    key: "airyScarf",
    day: 4,
    id: "08",
    name: "Airy scarf",
    tags: ["linen", "breathable"],
  },
  {
    key: "linenBlendJacket",
    day: 5,
    id: "07",
    name: "Jacket",
    tags: ["linen blend", "linen"],
  },
  { key: "halfLinen", day: 6, id: "06", name: "50% linen", tags: ["silk"] },
  { key: "fiftyPlain", day: 7, id: "05", name: "50 shades", tags: ["stiff"] },
  { key: "snakeCase", day: 8, id: "04", name: "snake_case shirt" },
  { key: "snakeDecoy", day: 9, id: "03", name: "snakeXcase shirt" },
  { key: "backslash", day: 10, id: "02", name: "half\\half" },
  {
    key: "archivedLinen",
    day: 20,
    id: "1f",
    name: "Linen smock",
    tags: ["linen"],
    archived: true,
  },
];

type Wardrobe = {
  userId: string;
  strangerId: string;
  /** The stranger's own piece, which matches "linen" as much as the owner's do. */
  strangerPiece: string;
  type: Record<TypeName, string>;
  tag: Record<TagName, string>;
  piece: Record<string, string>;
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
  return row.id;
}

function pieceId(suffix: string): string {
  return `5a2d0000-0000-4000-8000-0000000000${suffix}`;
}

async function buildWardrobe(): Promise<Wardrobe> {
  const userId = await createUser("searcher@example.com");
  const strangerId = await createUser("stranger@example.com");

  const typeRows = await db
    .insert(tagTypes)
    .values([
      { userId, name: "Fabric", position: 0, multiValue: true },
      { userId, name: "Feel", position: 1, multiValue: true },
    ])
    .returning({ id: tagTypes.id, name: tagTypes.name });
  const typeByName = new Map(typeRows.map((row) => [row.name, row.id]));
  const type: Record<TypeName, string> = {
    fabric: typeByName.get("Fabric") ?? "",
    feel: typeByName.get("Feel") ?? "",
  };

  const tagRows = await db
    .insert(tags)
    .values(
      (Object.keys(TAG_TYPE_OF) as TagName[]).map((name) => ({
        userId,
        tagTypeId: type[TAG_TYPE_OF[name]],
        name,
        description: DESCRIPTIONS[name] ?? null,
      })),
    )
    .returning({ id: tags.id, name: tags.name });
  const tagByName = new Map(tagRows.map((row) => [row.name, row.id]));
  const tag = Object.fromEntries(
    (Object.keys(TAG_TYPE_OF) as TagName[]).map((name) => [
      name,
      tagByName.get(name) ?? "",
    ]),
  ) as Record<TagName, string>;

  await db.insert(items).values(
    PIECES.map((spec) => ({
      id: pieceId(spec.id),
      userId,
      name: spec.name,
      createdAt: new Date(
        `2026-11-${String(spec.day).padStart(2, "0")}T09:00:00Z`,
      ),
      archivedAt:
        spec.archived === true ? new Date("2026-11-25T09:00:00Z") : null,
    })),
  );

  const links = PIECES.flatMap((spec) =>
    (spec.tags ?? []).map((name) => ({
      itemId: pieceId(spec.id),
      tagId: tag[name],
    })),
  );
  await db.insert(itemTags).values(links);

  // One ready photograph, so the hit carries the same summary the grid draws.
  const [photo] = await db
    .insert(photos)
    .values({
      userId,
      itemId: pieceId("0b"),
      originalBytes: 2_169_105,
      thumbBytes: 18_432,
      status: "ready",
    })
    .returning({ id: photos.id });
  await db
    .update(items)
    .set({ primaryPhotoId: photo.id })
    .where(eq(items.id, pieceId("0b")));

  // The stranger's own vocabulary and piece: a tag id is always one
  // account's, so nothing is shared.
  const [strangerType] = await db
    .insert(tagTypes)
    .values({ userId: strangerId, name: "Fabric" })
    .returning({ id: tagTypes.id });
  const [strangerTag] = await db
    .insert(tags)
    .values({
      userId: strangerId,
      tagTypeId: strangerType.id,
      name: "linen",
      description: "theirs, not yours",
    })
    .returning({ id: tags.id });
  const [strangerItem] = await db
    .insert(items)
    .values({ userId: strangerId, name: "Linen smock" })
    .returning({ id: items.id });
  await db
    .insert(itemTags)
    .values({ itemId: strangerItem.id, tagId: strangerTag.id });

  return {
    userId,
    strangerId,
    strangerPiece: strangerItem.id,
    type,
    tag,
    piece: Object.fromEntries(
      PIECES.map((spec) => [spec.key, pieceId(spec.id)]),
    ),
  };
}

function keysFor(w: Wardrobe, ids: string[]): string[] {
  const byId = new Map(Object.entries(w.piece).map(([key, id]) => [id, key]));
  return ids.map((id) => byId.get(id) ?? id);
}

async function search(
  w: Wardrobe,
  q: string,
  options: { userId?: string; limit?: number } = {},
) {
  return searchItems({ userId: options.userId ?? w.userId, q, limit: options.limit });
}

async function keysOf(
  w: Wardrobe,
  q: string,
  options: { userId?: string; limit?: number } = {},
): Promise<string[]> {
  const hits = await search(w, q, options);
  return keysFor(
    w,
    hits.map((hit) => hit.id),
  );
}

async function hitFor(w: Wardrobe, q: string, key: string) {
  const hits = await search(w, q);
  const hit = hits.find((candidate) => candidate.id === w.piece[key]);
  expect(hit, `${q} should match ${key}`).toBeDefined();
  return hit!;
}

describe("searchItems — FR-7.8's three sources, and which one matched", () => {
  let w: Wardrobe;

  beforeEach(async () => {
    await resetTestDb();
    w = await buildWardrobe();
  });

  it("matches an item name", async () => {
    const hits = await search(w, "kurta");
    expect(keysFor(w, hits.map((hit) => hit.id))).toEqual(["cottonKurta"]);
    expect(hits[0].matchedOn).toEqual({ field: "name" });
  });

  it("matches a tag name and says which tag", async () => {
    const hit = await hitFor(w, "linen", "plainTshirt");
    expect(hit.matchedOn).toEqual({ field: "tag", tagName: "linen" });
  });

  it("matches a tag description and says which tag", async () => {
    // `cottonKurta` carries no linen tag at all; `breathable`'s own
    // description is the only place the word appears for it.
    //
    // The sentence travels with the answer as well as the tag's name, added
    // by Task 14 for the screen that draws it: this row's piece contains
    // nothing of the term, so naming the tag says where to look rather than
    // why it is here (`MatchedOn`).
    const hit = await hitFor(w, "linen", "cottonKurta");
    expect(hit.matchedOn).toEqual({
      field: "description",
      tagName: "breathable",
      description: DESCRIPTIONS.breathable,
    });
  });

  it("prefers a name match over a tag match for the same piece", async () => {
    // `linenShirt` matches on both. Name wins, and the tag name is absent
    // from the answer rather than carried alongside it.
    const hit = await hitFor(w, "linen", "linenShirt");
    expect(hit.matchedOn).toEqual({ field: "name" });
  });

  it("prefers a tag match over a description match for the same piece", async () => {
    // `airyScarf` carries `linen` (a name match on the tag) and
    // `breathable` (whose description says "linen"). The tag is the stronger
    // reason and the one worth drawing.
    const hit = await hitFor(w, "linen", "airyScarf");
    expect(hit.matchedOn).toEqual({ field: "tag", tagName: "linen" });
  });

  it("returns one hit per piece however many tags match", async () => {
    // `linenBlendJacket` carries two tags that both match by name. One hit,
    // and the tie is broken by name so it is not a coin toss between them.
    const hits = await search(w, "linen");
    const forJacket = hits.filter(
      (hit) => hit.id === w.piece.linenBlendJacket,
    );
    expect(forJacket).toHaveLength(1);
    expect(forJacket[0].matchedOn).toEqual({ field: "tag", tagName: "linen" });
    expect(new Set(hits.map((hit) => hit.id)).size).toBe(hits.length);
  });

  it("finds every piece reachable by any of the three sources", async () => {
    // Six, and the four decoys are not among them: a wrong set here is a
    // different set, not a different size.
    expect(new Set(await keysOf(w, "linen"))).toEqual(
      new Set([
        "linenShirt",
        "plainTshirt",
        "cottonKurta",
        "airyScarf",
        "linenBlendJacket",
        "halfLinen",
      ]),
    );
  });

  it("is case-insensitive in all three sources", async () => {
    expect(await keysOf(w, "KURTA")).toEqual(["cottonKurta"]);
    expect(new Set(await keysOf(w, "LiNeN"))).toEqual(
      new Set(await keysOf(w, "linen")),
    );
    expect(await keysOf(w, "HIGH SUMMER")).toEqual(
      // `breathable`'s description, on both pieces carrying it.
      expect.arrayContaining(["cottonKurta", "airyScarf"]),
    );
  });

  it("orders name matches first, then tags, then descriptions", async () => {
    // Within a priority, newest first — the same default the grid uses. The
    // fixture's ids run backwards against `created_at`, so an order that
    // forgot the date key could not match this by luck.
    expect(await keysOf(w, "linen")).toEqual([
      "halfLinen",
      "linenShirt",
      "linenBlendJacket",
      "airyScarf",
      "plainTshirt",
      "cottonKurta",
    ]);
  });

  it("honours a limit, keeping the best matches", async () => {
    expect(await keysOf(w, "linen", { limit: 2 })).toEqual([
      "halfLinen",
      "linenShirt",
    ]);
    expect(await search(w, "linen", { limit: 1 })).toHaveLength(1);
  });

  it("carries the same summary the grid draws", async () => {
    const hit = await hitFor(w, "Linen shirt", "linenShirt");
    expect(hit.displayName).toBe("Linen shirt");
    expect(hit.thumbnailUrl).toMatch(/^\/api\/photos\/[0-9a-f-]+\/thumb$/);
    expect(hit.processing).toBe(false);
    // NFR-3.6: never a signed storage URL in a payload.
    expect(JSON.stringify(hit)).not.toContain("X-Amz");
  });

  it("names an unnamed piece by its tags, and by its date only without them", async () => {
    // FR-2.5, completed at plan 2 Task 5: a hit is drawn as the same tile as
    // the grid, which means the same derived name. `Fabric` is this
    // fixture's leading several-value dimension, so it is the qualifier the
    // derivation reads (`src/features/vocabulary/dimensions.ts`) — there is
    // no one-value dimension here at all, so there is no kind to go with it.
    await db
      .update(items)
      .set({ name: null })
      .where(eq(items.id, w.piece.plainTshirt));
    const tagged = await hitFor(w, "linen", "plainTshirt");
    expect(tagged.displayName).toBe("Linen");

    // The date is the last resort, and still reachable: `cottonKurta`
    // carries one `Feel` tag and nothing in either naming dimension.
    await db
      .update(items)
      .set({ name: null })
      .where(eq(items.id, w.piece.cottonKurta));
    const bare = await hitFor(w, "linen", "cottonKurta");
    expect(bare.displayName).toMatch(/^Piece added /);
  });

  // Review Focus 5 — each case asserts the literal match *and* the decoy a
  // wildcard would have swept in.
  it("treats % as a literal character, not a wildcard", async () => {
    expect(await keysOf(w, "50%")).toEqual(["halfLinen"]);
    expect(await keysOf(w, "50")).toEqual(
      // Both, which is what proves the line above is the escaping and not
      // an accident of the fixture.
      ["fiftyPlain", "halfLinen"],
    );
    // A bare `%` finds the one piece whose name contains one — not the
    // whole wardrobe, which is what an unescaped pattern returns.
    expect(await keysOf(w, "%")).toEqual(["halfLinen"]);
  });

  it("treats _ as a literal character, not a wildcard", async () => {
    expect(await keysOf(w, "snake_case")).toEqual(["snakeCase"]);
    expect(await keysOf(w, "_")).toEqual(["snakeCase"]);
  });

  it("treats a backslash as a literal character, and does not error", async () => {
    expect(await keysOf(w, "\\")).toEqual(["backslash"]);
    expect(await keysOf(w, "half\\half")).toEqual(["backslash"]);
    // An unescaped trailing backslash makes the appended `%` literal, so
    // this is the search that would otherwise return "50% linen"; and a
    // pattern *ending* in the escape character is SQLSTATE 22025, a 500 on
    // a search box.
    for (const q of ["\\%", "\\_", "50%\\", "%\\_", "\\\\"]) {
      await expect(search(w, q), q).resolves.toEqual([]);
    }
  });

  it("returns nothing for an empty or whitespace query", async () => {
    // Deliberately *not* `searchCondition`'s behaviour, which treats an empty
    // search as a no-op so that clearing the box does not empty the grid.
    // Here the whole result *is* the search, and "everything you own, with a
    // reason each row matched" is not an answer.
    for (const q of ["", " ", "\t\n  "]) {
      expect(await search(w, q), JSON.stringify(q)).toEqual([]);
    }
  });

  it("searches only the requesting user's wardrobe", async () => {
    // The stranger owns a piece that matches "linen" too, by name *and* by
    // their own `linen` tag. Asserting they get *nothing* would be the weak
    // version of this test — it would also pass for an account with no
    // matching piece, which proves nothing about scoping. They get exactly
    // theirs, and none of the owner's six.
    const theirs = await search(w, "linen", { userId: w.strangerId });
    expect(theirs.map((hit) => hit.id)).toEqual([w.strangerPiece]);
    expect(theirs[0].matchedOn).toEqual({ field: "name" });
    // And neither the stranger's tag nor its description can reach the
    // owner's pieces: a tag id belongs to one account.
    expect(await keysOf(w, "theirs, not yours")).toEqual([]);
    expect(await keysOf(w, "smock")).toEqual([]);
  });

  it("leaves archived pieces out", async () => {
    expect(await keysOf(w, "smock")).toEqual([]);
    expect(await keysOf(w, "linen")).not.toContain("archivedLinen");
  });

  it("answers a malformed user id with nothing, not an error", async () => {
    await expect(
      searchItems({ userId: "not-a-uuid", q: "linen" }),
    ).resolves.toEqual([]);
  });
});

/**
 * NFR-2.2, the launch gate, for the two reads Task 7 adds: "filtering returns
 * within 300 ms and does not degrade as the user's vocabulary grows — the
 * cost is in the number of matching items, not the number of tag types
 * defined."
 *
 * Search is the query most exposed to it, because it reads tag names **and**
 * tag descriptions, so at NFR-6.1's ceiling (1,000 pieces, 1,000 tags, 50
 * types) every one of those 1,000 descriptions is a candidate.
 *
 * The structural half of this moved on at plan 2 Task 5: FR-2.5's derived
 * name put two bounded `tag_types` lookups in the tile projection, so
 * "never names `tag_types`" became "names it exactly twice, and evaluates
 * each once per statement".
 *
 * `listBands` shares this fixture rather than building a second 1,000-piece
 * wardrobe of its own: both are reads over the same tables, and the fixture
 * costs ~10 s to build.
 *
 * The wall-clock half is a smoke test against a local Postgres. The half that
 * cannot flake is the structural one: each statement mentions `tag_types`
 * exactly twice — FR-2.5's two naming-dimension lookups, each evaluated once
 * per statement — so the number of *types* defined is not in either plan,
 * and `listBands` issues the same two statements whatever the vocabulary's
 * size.
 */
describe("NFR-2.2 — search and bands at NFR-6.1's ceiling", () => {
  const PIECE_COUNT = 1_000;
  const TAG_COUNT = 1_000;
  const USED_TYPES = 10;
  const UNUSED_TYPES = 40;

  let userId: string;
  let typeIds: string[];

  /** The median of five runs, so one hiccup cannot fail the gate. */
  async function medianMs(run: () => Promise<unknown>): Promise<number> {
    const samples: number[] = [];
    for (let index = 0; index < 5; index++) {
      const started = performance.now();
      await run();
      samples.push(performance.now() - started);
    }
    return samples.sort((a, b) => a - b)[2];
  }

  beforeAll(async () => {
    await resetTestDb();
    userId = await createUser("gate@example.com");

    typeIds = (
      await db
        .insert(tagTypes)
        .values(
          Array.from({ length: USED_TYPES }, (_, index) => ({
            userId,
            name: `Type ${index}`,
            position: index,
            // The first type is the one `listBands` bands by: the first
            // visible, items-applicable, one-value dimension in display
            // order.
            multiValue: index !== 0,
          })),
        )
        .returning({ id: tagTypes.id })
    ).map((row) => row.id);

    const tagIds = (
      await db
        .insert(tags)
        .values(
          Array.from({ length: TAG_COUNT }, (_, index) => ({
            userId,
            tagTypeId: typeIds[index % USED_TYPES],
            name: `tag ${index}`,
            // Every tag carries a description, because FR-7.8 searches them
            // and a null column is not a scan.
            description: `a ${index} sort of thing, soft and woven`,
          })),
        )
        .returning({ id: tags.id })
    ).map((row) => row.id);

    const itemIds = (
      await db
        .insert(items)
        .values(
          Array.from({ length: PIECE_COUNT }, (_, index) => ({
            userId,
            name: `Piece ${String(index).padStart(4, "0")}`,
          })),
        )
        .returning({ id: items.id })
    ).map((row) => row.id);

    const links = itemIds.flatMap((itemId, item) =>
      Array.from({ length: USED_TYPES }, (_, type) => ({
        itemId,
        tagId: tagIds[((item * 7 + type * 101) % 100) * USED_TYPES + type],
      })),
    );
    for (let offset = 0; offset < links.length; offset += 2_000) {
      await db.insert(itemTags).values(links.slice(offset, offset + 2_000));
    }
    await db.execute(sql`analyze items, item_tags, tags, tag_types`);
  }, 180_000);

  it(
    "searches 1,000 pieces with 1,000 described tags in under 300ms",
    async () => {
      // The gate is only a gate if the wardrobe behind it is the size it
      // claims: a timing test against an empty database passes every time.
      const [counted] = await db
        .select({
          pieces: sql<string>`(select count(*) from items)`,
          tagCount: sql<string>`(select count(*) from tags)`,
          described: sql<string>`(select count(*) from tags where description is not null)`,
          linkCount: sql<string>`(select count(*) from item_tags)`,
        })
        .from(users);
      expect(Number(counted.pieces)).toBe(PIECE_COUNT);
      expect(Number(counted.tagCount)).toBe(TAG_COUNT);
      expect(Number(counted.described)).toBe(TAG_COUNT);
      expect(Number(counted.linkCount)).toBe(PIECE_COUNT * USED_TYPES);

      // Three shapes: a name match, a tag-name match, and the expensive one
      // — a word that only appears in descriptions, so every description
      // has to be read.
      const byName = await medianMs(() =>
        searchItems({ userId, q: "Piece 04" }),
      );
      const byTag = await medianMs(() => searchItems({ userId, q: "tag 1" }));
      const byDescription = await medianMs(() =>
        searchItems({ userId, q: "soft and woven" }),
      );
      const bands = await medianMs(() => listBands({ userId, filters: [] }));

      expect(byName).toBeLessThan(300);
      expect(byTag).toBeLessThan(300);
      expect(byDescription).toBeLessThan(300);
      expect(bands).toBeLessThan(300);
    },
    180_000,
  );

  it(
    "reads the vocabulary a bounded number of times, so its size is not in the plan",
    async () => {
      const before = await medianMs(() =>
        searchItems({ userId, q: "soft and woven" }),
      );
      const bandsBefore = await medianMs(() =>
        listBands({ userId, filters: [] }),
      );

      await db.insert(tagTypes).values(
        Array.from({ length: UNUSED_TYPES }, (_, index) => ({
          userId,
          name: `Unused ${index}`,
          position: USED_TYPES + index,
        })),
      );
      await db.execute(sql`analyze tag_types`);

      const after = await medianMs(() =>
        searchItems({ userId, q: "soft and woven" }),
      );
      const bandsAfter = await medianMs(() =>
        listBands({ userId, filters: [] }),
      );
      expect(after).toBeLessThan(300);
      expect(bandsAfter).toBeLessThan(300);
      // Loose on purpose: medians of five runs on a laptop move by a few
      // milliseconds, and a tight ratio here is the coin toss this project
      // keeps paying for. Its job is to catch an order-of-magnitude change.
      expect(after).toBeLessThan(before * 4 + 25);
      expect(bandsAfter).toBeLessThan(bandsBefore * 4 + 25);

      // The assertions that cannot flake. `searchItems` is one statement
      // whatever the vocabulary holds; `listBands` is two — one to find the
      // dimension (`listTagTypes`) and one for the counts and previews
      // together.
      const searched = await recordSql(() =>
        searchItems({ userId, q: "soft and woven" }),
      );
      expect(searched.statements).toHaveLength(1);

      const banded = await recordSql(() => listBands({ userId, filters: [] }));
      expect(banded.statements).toHaveLength(2);

      // `tag_types` is named in each of them exactly twice, and only there:
      // FR-2.5's two naming-dimension lookups, added to the tile projection
      // at plan 2 Task 5. Each is uncorrelated, so Postgres evaluates it
      // once per statement rather than once per hit —
      // `tests/features/items/derived-name.test.ts` pins that from
      // `EXPLAIN (ANALYZE)`'s loop counts, which is the assertion this one
      // used to stand in for. A third mention would mean the vocabulary had
      // got into the matching itself.
      for (const statement of [searched.statements[0], banded.statements[1]]) {
        expect(statement.text.match(/tag_types/g) ?? []).toHaveLength(2);
      }
    },
    180_000,
  );
});
