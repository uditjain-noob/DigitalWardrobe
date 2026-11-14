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
import type { TagFilter } from "../../../src/features/query/filters";
import {
  facetCounts,
  queryItems,
  relaxCounts,
} from "../../../src/features/query/sql";
import { resetTestDb } from "../../helpers/db";

/**
 * Task 6 — the one place FR-7.4's rule lives: **any of, within a type; all
 * of, across types.**
 *
 * The fixture below is built so that a *wrong* implementation cannot return
 * the right number. That is not a style preference: an any-of/all-of bug on a
 * symmetric wardrobe returns the correct count by accident, and this project
 * has already shipped four assertions that passed by coin toss. So every
 * piece count here was chosen with the wrong answers computed first —
 * written out beside each test — and no two of them collide.
 *
 * Two states the fixture carries on purpose, both named in Task 4's hand-off:
 *
 * - **a one-value type (Category) holding two tags on one piece.** Reachable
 *   today by narrowing a type from several values to one, which Task 2
 *   deliberately allows without culling the pairs that already exist. The
 *   links are written straight to `item_tags` because `addItemTag` refuses
 *   exactly this, which is the point.
 * - **a several-value type (Colour) holding two tags on one piece**, which is
 *   simply normal. Both are the shape that breaks a `join … group by … having
 *   count(*)` filter: the piece is returned twice, or counted twice, or
 *   both.
 */

type PieceSpec = {
  key: string;
  /** Day in 2026-11, so `created_at` order is the declaration order. */
  day: number;
  /**
   * The last byte of the piece's uuid. Chosen to run *backwards* against the
   * day, so id order, creation order and name order are three different
   * orders — a sort missing a key cannot then match by luck.
   */
  id: string;
  name: string | null;
  category?: Array<"shirt" | "tshirt" | "trousers">;
  colour?: Array<"black" | "white">;
  fabric?: Array<"linen" | "silk">;
  season?: Array<"winter">;
  archived?: boolean;
};

/**
 * Fourteen pieces in the wardrobe plus one archived, with the tag counts
 * each test leans on:
 *
 * | | pieces |
 * |---|---|
 * | Category shirt | 3 — blackLinenShirt, whiteSilkShirtWinter, linenShirtTshirt |
 * | Category tshirt | 3 — linenShirtTshirt, whiteLinenTshirtWinter, whiteSilkTshirt |
 * | Category trousers | 5 |
 * | nothing in Category | 4 |
 * | Colour black | 4, white 7, green 0 |
 * | Fabric linen | 6, silk 4 |
 * | Season winter | 5 |
 * | the whole wardrobe | 14 |
 *
 * The archived piece carries shirt, black, linen **and** winter, so a query
 * or a facet count that forgets `archived_at is null` inflates four
 * different numbers at once.
 */
const PIECES: PieceSpec[] = [
  {
    key: "blackLinenShirt",
    day: 1,
    id: "0e",
    name: "Delta",
    category: ["shirt"],
    colour: ["black"],
    fabric: ["linen"],
  },
  {
    key: "whiteSilkShirtWinter",
    day: 2,
    id: "0d",
    name: "alpha",
    category: ["shirt"],
    colour: ["white"],
    fabric: ["silk"],
    season: ["winter"],
  },
  {
    // The inherited state: two tags in the one-value Category type.
    key: "linenShirtTshirt",
    day: 3,
    id: "0c",
    name: "Echo",
    category: ["shirt", "tshirt"],
    fabric: ["linen"],
  },
  {
    // The only piece that is white *and* linen *and* for winter.
    key: "whiteLinenTshirtWinter",
    day: 4,
    id: "0b",
    name: "bravo",
    category: ["tshirt"],
    colour: ["white"],
    fabric: ["linen"],
    season: ["winter"],
  },
  {
    key: "whiteSilkTshirt",
    day: 5,
    id: "0a",
    name: "Foxtrot",
    category: ["tshirt"],
    colour: ["white"],
    fabric: ["silk"],
  },
  {
    key: "blackTrousersWinter",
    day: 6,
    id: "09",
    name: "charlie",
    category: ["trousers"],
    colour: ["black"],
    season: ["winter"],
  },
  {
    // Two tags in the several-value Colour type.
    key: "blackWhiteSilkTrousers",
    day: 7,
    id: "08",
    name: "Golf",
    category: ["trousers"],
    colour: ["black", "white"],
    fabric: ["silk"],
  },
  {
    key: "blackLinenNoCategory",
    day: 8,
    id: "07",
    name: "hotel",
    colour: ["black"],
    fabric: ["linen"],
  },
  {
    // Nothing at all, and no name either.
    key: "bare",
    day: 9,
    id: "06",
    name: null,
  },
  {
    key: "whiteTrousersWinter",
    day: 10,
    id: "05",
    name: "India",
    category: ["trousers"],
    colour: ["white"],
    season: ["winter"],
  },
  {
    key: "whiteSilkNoCategory",
    day: 11,
    id: "04",
    name: "juliett",
    colour: ["white"],
    fabric: ["silk"],
  },
  {
    key: "linenTrousersWinter",
    day: 12,
    id: "03",
    name: "Kilo",
    category: ["trousers"],
    fabric: ["linen"],
    season: ["winter"],
  },
  {
    key: "whiteLinenNoCategory",
    day: 13,
    id: "02",
    name: "lima",
    colour: ["white"],
    fabric: ["linen"],
  },
  {
    key: "trousersOnly",
    day: 14,
    id: "01",
    name: "Mike",
    category: ["trousers"],
  },
  {
    key: "archivedBlackLinenShirtWinter",
    day: 20,
    id: "1f",
    name: "zulu",
    category: ["shirt"],
    colour: ["black"],
    fabric: ["linen"],
    season: ["winter"],
    archived: true,
  },
];

const TYPE_OF_TAG = {
  shirt: "category",
  tshirt: "category",
  trousers: "category",
  black: "colour",
  white: "colour",
  green: "colour",
  linen: "fabric",
  silk: "fabric",
  winter: "season",
  tartan: "hiddenType",
  wedding: "outfitOnly",
} as const;

type TagName = keyof typeof TYPE_OF_TAG;
type TypeName = (typeof TYPE_OF_TAG)[TagName];

type Wardrobe = {
  userId: string;
  strangerId: string;
  freshId: string;
  type: Record<TypeName, string>;
  tag: Record<TagName, string>;
  piece: Record<string, string>;
  strangerPiece: string;
  strangerType: string;
  strangerTag: string;
};

async function createUser(email: string): Promise<string> {
  const [row] = await db
    .insert(users)
    .values({ email, passwordHash: "not-a-real-hash", emailVerifiedAt: new Date() })
    .returning({ id: users.id });
  return row.id;
}

function pieceId(suffix: string): string {
  return `3f1c0000-0000-4000-8000-0000000000${suffix}`;
}

/**
 * Builds the wardrobe described above.
 *
 * No `seedVocabulary`: a bespoke five-type vocabulary keeps `facetCounts`'
 * whole return value assertable, which is what makes "the key is present with
 * a zero" testable at all.
 */
async function buildWardrobe(): Promise<Wardrobe> {
  const userId = await createUser("owner@example.com");
  const strangerId = await createUser("stranger@example.com");
  const freshId = await createUser("fresh@example.com");

  const typeRows = await db
    .insert(tagTypes)
    .values([
      // FR-5.7: Category is one-value. The fixture then breaks that rule on
      // one piece, the way a user reaches it.
      { userId, name: "Category", multiValue: false, position: 1 },
      { userId, name: "Colour", position: 2 },
      { userId, name: "Fabric", position: 3 },
      { userId, name: "Season", position: 4 },
      // FR-5.4 — hidden on read, and its tags can still sit on pieces.
      { userId, name: "Pattern", hidden: true, position: 5 },
      // FR-5.8 — an outfit-only dimension.
      {
        userId,
        name: "Occasion",
        appliesToItems: false,
        appliesToOutfits: true,
        position: 6,
      },
    ])
    .returning({ id: tagTypes.id, name: tagTypes.name });

  const byName = new Map(typeRows.map((row) => [row.name, row.id]));
  const type: Record<TypeName, string> = {
    category: byName.get("Category") ?? "",
    colour: byName.get("Colour") ?? "",
    fabric: byName.get("Fabric") ?? "",
    season: byName.get("Season") ?? "",
    hiddenType: byName.get("Pattern") ?? "",
    outfitOnly: byName.get("Occasion") ?? "",
  };

  const tagRows = await db
    .insert(tags)
    .values(
      (Object.keys(TYPE_OF_TAG) as TagName[]).map((name) => ({
        userId,
        tagTypeId: type[TYPE_OF_TAG[name]],
        name,
        // FR-7.8 reaches tag descriptions, so one tag carries a word that
        // appears nowhere else in the wardrobe.
        description: name === "silk" ? "breathable in summer" : null,
      })),
    )
    .returning({ id: tags.id, name: tags.name });
  const tagByName = new Map(tagRows.map((row) => [row.name, row.id]));
  const tag = Object.fromEntries(
    (Object.keys(TYPE_OF_TAG) as TagName[]).map((name) => [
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
      archivedAt: spec.archived === true ? new Date("2026-11-21T09:00:00Z") : null,
    })),
  );

  // Written straight to the table rather than through `addItemTag`: one
  // piece holds two tags of the one-value Category type, which is precisely
  // what `addItemTag` refuses (`'needs_replace'`). The row is legal, the
  // state is reachable, and the filter has to answer for it.
  const links = PIECES.flatMap((spec) =>
    [
      ...(spec.category ?? []),
      ...(spec.colour ?? []),
      ...(spec.fabric ?? []),
      ...(spec.season ?? []),
    ].map((name) => ({ itemId: pieceId(spec.id), tagId: tag[name as TagName] })),
  );
  await db.insert(itemTags).values(links);

  // One piece gets a photograph, so the summary projection is exercised here
  // as well as in the wardrobe-grid tests.
  const [photo] = await db
    .insert(photos)
    .values({
      userId,
      itemId: pieceId("0e"),
      originalBytes: 2_169_105,
      thumbBytes: 18_432,
      status: "ready",
    })
    .returning({ id: photos.id });
  await db
    .update(items)
    .set({ primaryPhotoId: photo.id })
    .where(eq(items.id, pieceId("0e")));

  // The stranger has their own vocabulary and their own piece. Nothing is
  // shared, which is the only honest way to test scoping: a tag id is always
  // one account's.
  const [strangerType] = await db
    .insert(tagTypes)
    .values({ userId: strangerId, name: "Category" })
    .returning({ id: tagTypes.id });
  const [strangerTag] = await db
    .insert(tags)
    .values({ userId: strangerId, tagTypeId: strangerType.id, name: "unobtanium" })
    .returning({ id: tags.id });
  const [strangerItem] = await db
    .insert(items)
    .values({ userId: strangerId, name: "Not yours" })
    .returning({ id: items.id });
  await db
    .insert(itemTags)
    .values({ itemId: strangerItem.id, tagId: strangerTag.id });

  return {
    userId,
    strangerId,
    freshId,
    type,
    tag,
    piece: Object.fromEntries(PIECES.map((spec) => [spec.key, pieceId(spec.id)])),
    strangerPiece: strangerItem.id,
    strangerType: strangerType.id,
    strangerTag: strangerTag.id,
  };
}

/** Puts a tag of the hidden type onto a piece (FR-5.4's stored rows). */
async function tagHidden(w: Wardrobe, pieceKey: string): Promise<void> {
  await db
    .insert(itemTags)
    .values({ itemId: w.piece[pieceKey], tagId: w.tag.tartan });
}

function anyOf(w: Wardrobe, type: TypeName, ...names: TagName[]): TagFilter {
  return { tagTypeId: w.type[type], tagIds: names.map((name) => w.tag[name]) };
}

function untaggedIn(w: Wardrobe, type: TypeName): TagFilter {
  return { tagTypeId: w.type[type], untagged: true };
}

async function ask(
  w: Wardrobe,
  input: {
    filters?: TagFilter[];
    search?: string;
    includeArchived?: boolean;
    limit?: number;
    sort?: "newest" | "oldest" | "name_asc" | "name_desc";
    cursor?: string;
    userId?: string;
  } = {},
) {
  return queryItems({
    userId: input.userId ?? w.userId,
    filters: input.filters ?? [],
    search: input.search,
    includeArchived: input.includeArchived,
    sort: input.sort ?? "newest",
    limit: input.limit ?? 100,
    cursor: input.cursor,
  });
}

/** The keys of the pieces a query returned, in the order it returned them. */
function named(w: Wardrobe, ids: string[]): string[] {
  const keys = new Map(Object.entries(w.piece).map(([key, id]) => [id, key]));
  return ids.map((id) => keys.get(id) ?? id);
}

async function keysOf(
  w: Wardrobe,
  input: Parameters<typeof ask>[1] = {},
): Promise<string[]> {
  const page = await ask(w, input);
  return named(
    w,
    page.items.map((item) => item.id),
  );
}

/** Walks every page of a query, returning the piece keys in order. */
async function drain(
  w: Wardrobe,
  input: Parameters<typeof ask>[1],
  limit: number,
): Promise<{ keys: string[]; pages: number }> {
  const keys: string[] = [];
  let cursor: string | undefined;
  let pages = 0;
  for (; pages < 40; pages++) {
    const page = await ask(w, { ...input, limit, cursor });
    keys.push(
      ...named(
        w,
        page.items.map((item) => item.id),
      ),
    );
    if (page.nextCursor === null) {
      pages++;
      break;
    }
    cursor = page.nextCursor;
  }
  return { keys, pages };
}

/**
 * Records the SQL of every non-transactional statement `run` issues — the
 * device Tasks 2 to 4 used to count statements, reused here to *read* them.
 * Statements inside a `db.transaction` do not pass through `db.$client.query`
 * and so are invisible to it; nothing in this file runs in one.
 */
async function recordSql<T>(
  run: () => Promise<T>,
): Promise<{ result: T; statements: { text: string; values: unknown[] }[] }> {
  const client = db.$client as unknown as {
    query: (...args: never[]) => unknown;
  };
  const owned = Object.prototype.hasOwnProperty.call(client, "query");
  const original = client.query;
  const statements: { text: string; values: unknown[] }[] = [];
  client.query = function recorded(this: unknown, ...args: never[]) {
    const first = args[0] as unknown;
    if (typeof first === "string") {
      statements.push({ text: first, values: (args[1] as unknown[]) ?? [] });
    } else if (
      typeof first === "object" &&
      first !== null &&
      "text" in first &&
      typeof (first as { text: unknown }).text === "string"
    ) {
      const config = first as { text: string; values?: unknown[] };
      statements.push({ text: config.text, values: config.values ?? [] });
    }
    return original.apply(this, args);
  };
  try {
    return { result: await run(), statements };
  } finally {
    if (owned) {
      client.query = original;
    } else {
      delete (client as Partial<typeof client>).query;
    }
  }
}

describe("the rule: any of within a type, all of across types", () => {
  let w: Wardrobe;

  beforeEach(async () => {
    await resetTestDb();
    w = await buildWardrobe();
  });

  // FR-7.4
  it("one tag returns pieces carrying it", async () => {
    const page = await ask(w, { filters: [anyOf(w, "category", "shirt")] });

    // Newest first, and `total` is the number of *matching* pieces.
    expect(named(w, page.items.map((item) => item.id))).toEqual([
      "linenShirtTshirt",
      "whiteSilkShirtWinter",
      "blackLinenShirt",
    ]);
    expect(page.total).toBe(3);
  });

  it("two tags in one type are any-of", async () => {
    const keys = await keysOf(w, {
      filters: [anyOf(w, "category", "shirt", "tshirt")],
    });

    // shirt = 3, tshirt = 3, and one piece carries both — so the union is 5.
    // An all-of reading of the same filter returns that one piece (1), and
    // an ignored filter returns the whole wardrobe (14). Three distinct
    // numbers.
    expect(keys).toHaveLength(5);
    expect(keys).toEqual([
      "whiteSilkTshirt",
      "whiteLinenTshirtWinter",
      "linenShirtTshirt",
      "whiteSilkShirtWinter",
      "blackLinenShirt",
    ]);
  });

  it("returns a piece once when it carries two tags the same filter matches", async () => {
    // FR-5.7's inherited state and the ordinary several-value case, in one
    // assertion each. A `join … group by` filter returns these pieces twice.
    const category = await keysOf(w, {
      filters: [anyOf(w, "category", "shirt", "tshirt")],
    });
    expect(category.filter((key) => key === "linenShirtTshirt")).toHaveLength(1);

    const colour = await ask(w, {
      filters: [anyOf(w, "colour", "black", "white")],
    });
    const keys = named(w, colour.items.map((item) => item.id));
    expect(keys.filter((key) => key === "blackWhiteSilkTrousers")).toHaveLength(1);
    // black = 4, white = 7, overlapping on one piece: 10, not 11.
    expect(keys).toHaveLength(10);
    expect(colour.total).toBe(10);
  });

  it("two types are all-of", async () => {
    const keys = await keysOf(w, {
      filters: [anyOf(w, "category", "shirt"), anyOf(w, "colour", "black")],
    });

    // shirt = 3, black = 4, the union 6, and only one piece is both.
    expect(keys).toEqual(["blackLinenShirt"]);
  });

  it("three types narrow further", async () => {
    const all = [
      anyOf(w, "colour", "white"),
      anyOf(w, "fabric", "linen"),
      anyOf(w, "season", "winter"),
    ];

    expect(await keysOf(w, { filters: all })).toEqual([
      "whiteLinenTshirtWinter",
    ]);

    // Each pair is a strictly larger, *different* set, so dropping any one
    // of the three filters is visible — including the two pairs that happen
    // to have the same size.
    expect(await keysOf(w, { filters: [all[1], all[2]] })).toEqual([
      "linenTrousersWinter",
      "whiteLinenTshirtWinter",
    ]);
    expect(await keysOf(w, { filters: [all[0], all[2]] })).toEqual([
      "whiteTrousersWinter",
      "whiteLinenTshirtWinter",
      "whiteSilkShirtWinter",
    ]);
    expect(await keysOf(w, { filters: [all[0], all[1]] })).toEqual([
      "whiteLinenNoCategory",
      "whiteLinenTshirtWinter",
    ]);
  });

  // FR-7.5
  it("untagged finds pieces with nothing in that type", async () => {
    const page = await ask(w, { filters: [untaggedIn(w, "category")] });

    // Four pieces have no Category. Only *one* of them has no tags at all,
    // so "nothing in this type" cannot be satisfied by "nothing anywhere".
    expect(named(w, page.items.map((item) => item.id))).toEqual([
      "whiteLinenNoCategory",
      "whiteSilkNoCategory",
      "bare",
      "blackLinenNoCategory",
    ]);
    expect(page.total).toBe(4);

    // And a different type gives a different four, so it is reading the type
    // it was given.
    expect(await keysOf(w, { filters: [untaggedIn(w, "fabric")] })).toEqual([
      "trousersOnly",
      "whiteTrousersWinter",
      "bare",
      "blackTrousersWinter",
    ]);
  });

  it("untagged combines with other filters as all-of", async () => {
    expect(
      await keysOf(w, {
        filters: [untaggedIn(w, "category"), anyOf(w, "colour", "white")],
      }),
    ).toEqual(["whiteLinenNoCategory", "whiteSilkNoCategory"]);

    // untagged alone is 4, white alone is 7, the union 9 — none of them 2.
    expect(
      await keysOf(w, {
        filters: [untaggedIn(w, "colour"), anyOf(w, "category", "trousers")],
      }),
    ).toEqual(["trousersOnly", "linenTrousersWinter"]);
  });

  it("a tag of a hidden type still filters, because the piece really carries it", async () => {
    // FR-5.4 hides a type from the vocabulary surfaces (`listItemTags`,
    // `facetCounts`), not from the rows. This engine filters rows; Task 7's
    // `parseFilters` is the boundary that refuses a hidden type's id coming
    // in off a URL.
    await tagHidden(w, "bare");

    expect(
      await keysOf(w, {
        filters: [{ tagTypeId: w.type.hiddenType, tagIds: [w.tag.tartan] }],
      }),
    ).toEqual(["bare"]);
    // And the piece is no longer untagged in that type.
    expect(
      await keysOf(w, { filters: [untaggedIn(w, "hiddenType")] }),
    ).not.toContain("bare");
  });

  it("no filters returns everything", async () => {
    const page = await ask(w);

    expect(page.items).toHaveLength(14);
    expect(page.total).toBe(14);
  });

  // FR-8.2
  it("excludes archived pieces unless asked", async () => {
    const archived = "archivedBlackLinenShirtWinter";

    expect(await keysOf(w)).not.toContain(archived);
    // The archived piece matches this filter, which is the only version of
    // this test that discriminates.
    expect(
      await keysOf(w, {
        filters: [anyOf(w, "category", "shirt"), anyOf(w, "colour", "black")],
      }),
    ).toEqual(["blackLinenShirt"]);

    const withArchived = await ask(w, { includeArchived: true });
    expect(withArchived.total).toBe(15);
    // Newest of all, so it leads the page rather than being appended.
    expect(named(w, withArchived.items.map((item) => item.id))[0]).toBe(archived);

    const bothFilters = await ask(w, {
      includeArchived: true,
      filters: [anyOf(w, "category", "shirt"), anyOf(w, "colour", "black")],
    });
    expect(named(w, bothFilters.items.map((item) => item.id))).toEqual([
      archived,
      "blackLinenShirt",
    ]);
  });

  it("reports a total independent of the page size", async () => {
    const small = await ask(w, { limit: 5 });
    expect(small.items).toHaveLength(5);
    expect(small.total).toBe(14);

    const later = await ask(w, { limit: 5, cursor: small.nextCursor ?? undefined });
    expect(later.total).toBe(14);

    // Under filters the total is the number of *matching* pieces — FR-7.7's
    // "how many items match the current filters" — not the wardrobe's size.
    const filtered = await ask(w, {
      limit: 2,
      filters: [anyOf(w, "category", "shirt", "tshirt")],
    });
    expect(filtered.items).toHaveLength(2);
    expect(filtered.total).toBe(5);
  });

  it("paginates under filters without repeating or skipping", async () => {
    const filters = [anyOf(w, "category", "shirt", "tshirt", "trousers")];
    const whole = await keysOf(w, { filters });
    expect(whole).toHaveLength(10);

    const walked = await drain(w, { filters }, 2);
    expect(walked.keys).toEqual(whole);
    expect(new Set(walked.keys).size).toBe(10);
    expect(walked.pages).toBe(5);

    // The hazard a cursor exists for: a *matching* piece inserted mid-walk.
    // Under `offset` the window would shift and one piece would never be
    // returned.
    const first = await ask(w, { filters, limit: 4 });
    const [intruder] = await db
      .insert(items)
      .values({
        userId: w.userId,
        name: "Intruder",
        createdAt: new Date("2026-11-19T09:00:00Z"),
      })
      .returning({ id: items.id });
    await db
      .insert(itemTags)
      .values({ itemId: intruder.id, tagId: w.tag.shirt });

    const second = await ask(w, {
      filters,
      limit: 4,
      cursor: first.nextCursor ?? undefined,
    });
    const seen = [...first.items, ...second.items].map((item) => item.id);
    expect(new Set(seen).size).toBe(seen.length);
    expect(seen).not.toContain(intruder.id);
    expect(named(w, seen)).toEqual(whole.slice(0, 8));
  });

  // NFR-4.3
  it("returns only the requesting user's pieces", async () => {
    const theirs = await queryItems({
      userId: w.strangerId,
      // The owner's own tag ids: a stranger holding them must get nothing,
      // and in particular must not get *everything* because the filter
      // silently matched nothing.
      filters: [anyOf(w, "category", "shirt")],
      sort: "newest",
      limit: 100,
    });
    expect(theirs.items).toHaveLength(0);
    expect(theirs.total).toBe(0);

    const unfiltered = await ask(w, { userId: w.strangerId });
    expect(unfiltered.items.map((item) => item.id)).toEqual([w.strangerPiece]);

    // A brand-new account and an account full of someone else's pieces are
    // the same answer, so an empty wardrobe never confirms another exists.
    expect(
      await queryItems({
        userId: w.freshId,
        filters: [anyOf(w, "category", "shirt")],
        sort: "newest",
        limit: 100,
      }),
    ).toEqual(theirs);
  });

  it("a tag id paired with the wrong type matches nothing", async () => {
    // The filter says "any Category in [black]", which nothing can satisfy.
    // Expressed as a filter rather than reasoned about, because
    // `parseFilters` groups by the tag's own type and so can never send it.
    expect(
      await keysOf(w, {
        filters: [{ tagTypeId: w.type.category, tagIds: [w.tag.black] }],
      }),
    ).toEqual([]);
  });
});

describe("sorting and its cursors", () => {
  let w: Wardrobe;

  /**
   * Name order, creation order and id order are three different orders in
   * this fixture, and the names mix cases on purpose: without `lower()`,
   * Postgres puts every capitalised name before every lowercase one, which
   * is a completely different list.
   */
  const BY_NAME = [
    "bare", // no name at all
    "whiteSilkShirtWinter", // alpha
    "whiteLinenTshirtWinter", // bravo
    "blackTrousersWinter", // charlie
    "blackLinenShirt", // Delta
    "linenShirtTshirt", // Echo
    "whiteSilkTshirt", // Foxtrot
    "blackWhiteSilkTrousers", // Golf
    "blackLinenNoCategory", // hotel
    "whiteTrousersWinter", // India
    "whiteSilkNoCategory", // juliett
    "linenTrousersWinter", // Kilo
    "whiteLinenNoCategory", // lima
    "trousersOnly", // Mike
  ];
  const BY_DAY = PIECES.filter((spec) => spec.archived !== true).map(
    (spec) => spec.key,
  );

  beforeEach(async () => {
    await resetTestDb();
    w = await buildWardrobe();
  });

  it("sorts by name ascending and descending", async () => {
    expect(await keysOf(w, { sort: "name_asc" })).toEqual(BY_NAME);
    expect(await keysOf(w, { sort: "name_desc" })).toEqual([...BY_NAME].reverse());
  });

  it("sorts by date added, newest and oldest first", async () => {
    expect(await keysOf(w, { sort: "oldest" })).toEqual(BY_DAY);
    expect(await keysOf(w, { sort: "newest" })).toEqual([...BY_DAY].reverse());
  });

  it("pages every sort without repeating or skipping a piece", async () => {
    for (const sort of ["newest", "oldest", "name_asc", "name_desc"] as const) {
      const whole = await keysOf(w, { sort });
      const walked = await drain(w, { sort }, 3);
      expect(walked.keys, sort).toEqual(whole);
      expect(new Set(walked.keys).size, sort).toBe(14);
      expect(walked.pages, sort).toBe(5);
    }
  });

  /**
   * Three pieces whose names differ **only by case**, inserted in the
   * reverse of their id order, all on one day.
   *
   * Every part of that is load-bearing, and it is the shape this project has
   * been bitten by four times — an assertion that holds by luck:
   *
   * - under this database's collation (`en_US.utf8`, measured) `'vest' <
   *   'Vest' < 'VEST'`, while `lower(…)` makes all three **equal** — so the
   *   id tiebreak decides, and with the ids running the other way the two
   *   orders cannot coincide;
   * - the three tie on `created_at` as well, which is what a bulk insert
   *   really does (`now()` is the transaction timestamp);
   * - inserting them in reverse id order means the heap order disagrees with
   *   the id order, so an `order by` missing its id tiebreak truncates the
   *   walk instead of happening to agree with it.
   */
  const TIED = [
    "VEST",
    "VEsT",
    "VesT",
    "VeSt",
    "VEst",
    "vesT",
    "veSt",
    "vEst",
    "Vest",
    "vest",
  ];
  const TIED_IDS = ["e1", "e2", "e3", "e4", "e5", "e6", "e7", "e8", "e9", "ea"];

  /**
   * Ten pieces whose ids ascend in the order declared above, inserted in the
   * reverse of it. Ten rather than three: a walk one page at a time survives
   * a missing `order by` tiebreak only if every page happens to emit the
   * smallest remaining id first, which three rows can do by luck and ten
   * cannot.
   */
  async function addTied(): Promise<void> {
    for (let index = TIED.length - 1; index >= 0; index--) {
      await db.insert(items).values({
        id: pieceId(TIED_IDS[index]),
        userId: w.userId,
        name: TIED[index],
        createdAt: new Date("2026-11-15T09:00:00Z"),
      });
      w.piece[TIED[index]] = pieceId(TIED_IDS[index]);
    }
  }

  it("breaks a tie on the id, in the order and in the cursor", async () => {
    await addTied();

    // `lower()` makes all ten names one key, so the id decides — the order
    // they are declared in. Without it the collation decides, and this
    // database's collation (`en_US.utf8`, measured: 'vest' < 'Vest' <
    // 'VEST') gives a different order entirely.
    expect(await keysOf(w, { sort: "name_asc" })).toEqual([...BY_NAME, ...TIED]);
    expect(await keysOf(w, { sort: "name_desc" })).toEqual([
      ...[...TIED].reverse(),
      ...[...BY_NAME].reverse(),
    ]);

    for (const sort of ["name_asc", "name_desc", "newest", "oldest"] as const) {
      // Both plan shapes, because the `order by`'s own tiebreak is only
      // observable in one of them. `items (user_id, created_at, id) where
      // archived_at is null` hands the date sorts their id order for free,
      // so with it the `order by`'s `id` cannot be seen to matter;
      // `includeArchived` is outside that partial index, the planner sorts,
      // and the tie order is then whatever the sort emits. Measured: the
      // second walk fails with the tiebreak removed, the first does not.
      for (const includeArchived of [false, true]) {
        const label = `${sort} includeArchived=${String(includeArchived)}`;
        const expected = includeArchived ? 25 : 24;
        const whole = await keysOf(w, { sort, includeArchived });
        // One piece per page, so every page's cursor lands inside the tied
        // block: a cursor without the id in it repeats that block forever,
        // and an `order by` without it drops the rest of the walk.
        const walked = await drain(w, { sort, includeArchived }, 1);
        expect(walked.keys, label).toEqual(whole);
        expect(walked.keys, label).toHaveLength(expected);
        expect(new Set(walked.keys).size, label).toBe(expected);
      }
    }
  });

  it("restarts rather than misreading a cursor taken under another sort", async () => {
    const newest = await ask(w, { sort: "newest", limit: 3 });
    expect(newest.nextCursor).not.toBeNull();

    // The cursor's key is a timestamp; read as a name key it would compare
    // as text and silently truncate the list. A cursor is only valid for the
    // sort it was issued under, so this one is treated as no cursor at all.
    const page = await ask(w, {
      sort: "name_asc",
      limit: 3,
      cursor: newest.nextCursor ?? undefined,
    });
    expect(named(w, page.items.map((item) => item.id))).toEqual(
      BY_NAME.slice(0, 3),
    );
  });

  it("keeps a filter applied across every page of a sort", async () => {
    const filters = [anyOf(w, "colour", "white")];
    const whole = await keysOf(w, { filters, sort: "name_asc" });
    expect(whole).toHaveLength(7);
    const walked = await drain(w, { filters, sort: "name_asc" }, 2);
    expect(walked.keys).toEqual(whole);
  });
});

describe("facetCounts", () => {
  let w: Wardrobe;

  beforeEach(async () => {
    await resetTestDb();
    w = await buildWardrobe();
  });

  async function facets(
    input: { filters?: TagFilter[]; search?: string; includeArchived?: boolean } = {},
  ): Promise<Record<string, number>> {
    const counts = await facetCounts({
      userId: w.userId,
      filters: input.filters ?? [],
      search: input.search,
      includeArchived: input.includeArchived,
    });
    // Re-keyed by tag name, so an assertion reads as the filter sheet does.
    const names = new Map(Object.entries(w.tag).map(([name, id]) => [id, name]));
    return Object.fromEntries(
      Object.entries(counts).map(([id, count]) => [names.get(id) ?? id, count]),
    );
  }

  it("counts every visible tag, including the ones nothing carries", async () => {
    // A tag missing from the record and a tag with a zero are different
    // things to a filter sheet: one is a row it cannot draw, the other is a
    // row it draws greyed out. `green` is on no piece at all.
    expect(await facets()).toEqual({
      shirt: 3,
      tshirt: 3,
      trousers: 5,
      black: 4,
      white: 7,
      green: 0,
      linen: 6,
      silk: 4,
      winter: 5,
    });
  });

  it("omits tags of a hidden type and of a type that does not apply to items", async () => {
    // FR-5.4 and FR-5.8. The counts above already assert the absence; this
    // one proves the rows exist and are deliberately not counted.
    await tagHidden(w, "bare");
    const counts = await facets();
    expect(counts.tartan).toBeUndefined();
    expect(counts.wedding).toBeUndefined();
    expect(Object.keys(counts)).toHaveLength(9);
  });

  // FR-8.2
  it("leaves archived pieces out of every count", async () => {
    // The archived piece carries shirt, black, linen and winter, so a
    // missing `archived_at is null` shows up as 4/5/7/6 instead of 3/4/6/5.
    const counts = await facets();
    expect(counts.shirt).toBe(3);
    expect(counts.black).toBe(4);
    expect(counts.linen).toBe(6);
    expect(counts.winter).toBe(5);
  });

  it("counts each tag under the other active filters", async () => {
    // Fabric = linen is 6 pieces; two of them are black and two are white.
    const counts = await facets({ filters: [anyOf(w, "fabric", "linen")] });
    expect(counts.black).toBe(2);
    expect(counts.white).toBe(2);
    expect(counts.shirt).toBe(2);
    expect(counts.tshirt).toBe(2);
    expect(counts.trousers).toBe(1);
    expect(counts.winter).toBe(2);
    expect(counts.green).toBe(0);
  });

  it("counts a tag in the active type against the other types only", async () => {
    // The subtle one. With Category = shirt selected, Category's own counts
    // must ignore that selection — otherwise every other Category reads 0
    // and the sheet offers no way to change your mind.
    const counts = await facets({ filters: [anyOf(w, "category", "shirt")] });
    expect(counts.tshirt).toBe(3);
    expect(counts.trousers).toBe(5);
    // While the other types *are* narrowed to the three shirts.
    expect(counts.black).toBe(1);
    expect(counts.white).toBe(1);
    expect(counts.linen).toBe(2);
    expect(counts.silk).toBe(1);
    expect(counts.winter).toBe(1);
  });

  it("exempts the active type whether its filter is any-of or untagged", async () => {
    const counts = await facets({ filters: [untaggedIn(w, "colour")] });
    // Colour's own counts are the unfiltered ones: a sheet showing every
    // colour at 0 while "No colour" is ticked is the same dead end.
    expect(counts.black).toBe(4);
    expect(counts.white).toBe(7);
    // The four pieces with no Colour: Echo and Kilo are linen, Golf is not
    // among them, and `bare` and Mike have no Fabric.
    expect(counts.linen).toBe(2);
    expect(counts.silk).toBe(0);
    expect(counts.trousers).toBe(2);
  });

  it("counts a piece once when one filter matches two of its tags", async () => {
    // Colour any-of black, white matches 10 pieces, one of which carries
    // both — a join-based count gives trousers 4 instead of 3.
    const counts = await facets({ filters: [anyOf(w, "colour", "black", "white")] });
    expect(counts.trousers).toBe(3);
    expect(counts.shirt).toBe(2);
    expect(counts.tshirt).toBe(2);
  });

  it("narrows under a search as well as under filters", async () => {
    // "breathable" is only in silk's description (FR-7.8), so the counts
    // become the silk pieces' counts.
    const counts = await facets({ search: "breathable" });
    expect(counts.white).toBe(4);
    expect(counts.black).toBe(1);
    expect(counts.shirt).toBe(1);
    expect(counts.linen).toBe(0);
  });

  it("is empty for an account with no vocabulary", async () => {
    expect(
      await facetCounts({ userId: w.freshId, filters: [] }),
    ).toEqual({});
  });

  it("counts only the requesting user's pieces", async () => {
    const counts = await facetCounts({
      userId: w.strangerId,
      filters: [],
    });
    // The stranger's own one tag, on their own one piece. None of the
    // owner's tags appear at all.
    expect(counts[w.strangerTag]).toBe(1);
    expect(counts[w.tag.shirt]).toBeUndefined();
    expect(Object.keys(counts)).toHaveLength(1);
  });
});

describe("relaxCounts", () => {
  let w: Wardrobe;

  beforeEach(async () => {
    await resetTestDb();
    w = await buildWardrobe();
  });

  it("reports what dropping each filter would give", async () => {
    const white = anyOf(w, "colour", "white");
    const linen = anyOf(w, "fabric", "linen");
    const winter = anyOf(w, "season", "winter");

    // The three filters together match exactly one piece. Dropping one at a
    // time: linen ∧ winter = 2, white ∧ winter = 3, white ∧ linen = 2.
    // Wrong implementations give [14,14,14] (dropping everything),
    // [1,1,1] (dropping nothing), [2,2,2] (always dropping the first) or
    // [7,6,5] (keeping only the dropped one) — none of them this.
    expect(
      await relaxCounts({
        userId: w.userId,
        filters: [white, linen, winter],
      }),
    ).toEqual([
      { dropped: white, count: 2 },
      { dropped: linen, count: 3 },
      { dropped: winter, count: 2 },
    ]);
  });

  it("prices dropping an untagged filter too", async () => {
    const untagged = untaggedIn(w, "category");
    const white = anyOf(w, "colour", "white");

    expect(
      await relaxCounts({ userId: w.userId, filters: [untagged, white] }),
    ).toEqual([
      { dropped: untagged, count: 7 },
      { dropped: white, count: 4 },
    ]);
  });

  it("prices the only filter at the whole wardrobe, archived excluded", async () => {
    const shirt = anyOf(w, "category", "shirt");
    expect(await relaxCounts({ userId: w.userId, filters: [shirt] })).toEqual([
      { dropped: shirt, count: 14 },
    ]);
  });

  it("has nothing to say when no filter is applied", async () => {
    expect(await relaxCounts({ userId: w.userId, filters: [] })).toEqual([]);
  });

  it("keeps the search applied while relaxing a filter", async () => {
    // Dropping a *filter* must not drop the search: the nothing-matches
    // screen prices one way out at a time.
    const linen = anyOf(w, "fabric", "linen");
    const [relaxed] = await relaxCounts({
      userId: w.userId,
      filters: [linen],
      search: "breathable",
    });
    expect(relaxed.count).toBe(4);
  });

  it("counts only the requesting user's pieces", async () => {
    expect(
      await relaxCounts({
        userId: w.strangerId,
        filters: [anyOf(w, "category", "shirt")],
      }),
    ).toEqual([{ dropped: anyOf(w, "category", "shirt"), count: 1 }]);
  });
});

describe("search, as a narrowing of the same query", () => {
  let w: Wardrobe;

  beforeEach(async () => {
    await resetTestDb();
    w = await buildWardrobe();
  });

  // FR-7.8
  it("matches an item name, a tag name and a tag description", async () => {
    expect(await keysOf(w, { search: "delta" })).toEqual(["blackLinenShirt"]);
    expect(await keysOf(w, { search: "linen" })).toHaveLength(6);
    expect(await keysOf(w, { search: "breathable" })).toHaveLength(4);
  });

  it("combines with filters as all-of", async () => {
    expect(
      await keysOf(w, {
        search: "linen",
        filters: [anyOf(w, "category", "shirt")],
      }),
    ).toEqual(["linenShirtTshirt", "blackLinenShirt"]);
  });

  it("reports a total and pages over the narrowed set", async () => {
    const page = await ask(w, { search: "linen", limit: 2 });
    expect(page.total).toBe(6);
    const walked = await drain(w, { search: "linen" }, 2);
    expect(walked.keys).toHaveLength(6);
    expect(new Set(walked.keys).size).toBe(6);
  });

  // Review Focus 5
  it("treats %, _ and a backslash as literal characters", async () => {
    for (const q of ["%", "_", "\\", "%linen%", "lin_n"]) {
      expect(await keysOf(w, { search: q }), q).toEqual([]);
    }
    // And a literal match on those characters does work, so the escaping is
    // not simply refusing them.
    await db
      .update(items)
      .set({ name: "50% cotton" })
      .where(eq(items.id, w.piece.bare));
    expect(await keysOf(w, { search: "50%" })).toEqual(["bare"]);
  });

  it("ignores an empty or whitespace-only search", async () => {
    // The grid must not empty itself when the user clears the search box.
    expect(await keysOf(w, { search: "" })).toHaveLength(14);
    expect(await keysOf(w, { search: "   " })).toHaveLength(14);
  });

  it("never matches another account's tags", async () => {
    expect(await keysOf(w, { search: "unobtanium" })).toEqual([]);
  });

  it("leaves archived pieces out", async () => {
    expect(await keysOf(w, { search: "zulu" })).toEqual([]);
    const page = await ask(w, { search: "zulu", includeArchived: true });
    expect(page.items).toHaveLength(1);
  });
});

describe("input the engine cannot make sense of", () => {
  let w: Wardrobe;

  beforeEach(async () => {
    await resetTestDb();
    w = await buildWardrobe();
  });

  /**
   * One rule, stated as six cases: **a filter the engine cannot make sense
   * of matches nothing, never everything.** The alternative — a `not exists`
   * over a type that does not exist, which is true for every piece — turns a
   * bookmarked URL with a deleted id into "here is your whole wardrobe,
   * filtered", which is the one answer the user cannot tell apart from a
   * working filter.
   */
  it("matches nothing rather than everything, and never throws", async () => {
    const cases: Array<[string, TagFilter]> = [
      ["a malformed tag id", { tagTypeId: w.type.category, tagIds: ["nope"] }],
      ["no tag ids at all", { tagTypeId: w.type.category, tagIds: [] }],
      ["a malformed type id", { tagTypeId: "nope", tagIds: [w.tag.shirt] }],
      ["a malformed type id, untagged", { tagTypeId: "nope", untagged: true }],
      [
        "another account's type id, untagged",
        { tagTypeId: w.strangerType, untagged: true },
      ],
      [
        "a type id that exists nowhere, untagged",
        { tagTypeId: "3f1c0000-0000-4000-8000-00000000ffff", untagged: true },
      ],
    ];

    for (const [why, filter] of cases) {
      const page = await ask(w, { filters: [filter] });
      expect(page.items, why).toHaveLength(0);
      expect(page.total, why).toBe(0);
    }
  });

  it("answers an unusable userId with an empty wardrobe", async () => {
    const page = await ask(w, { userId: "not-a-uuid" });
    expect(page).toEqual({ items: [], nextCursor: null, total: 0 });
    expect(await facetCounts({ userId: "not-a-uuid", filters: [] })).toEqual({});
    expect(
      await relaxCounts({
        userId: "not-a-uuid",
        filters: [anyOf(w, "category", "shirt")],
      }),
    ).toEqual([{ dropped: anyOf(w, "category", "shirt"), count: 0 }]);
  });

  it("starts from the beginning when handed a cursor it did not issue", async () => {
    const malformed = [
      "banana",
      "",
      "!!!",
      "eyJhIjoxfQ",
      ...["newest|not-a-uuid|x", "newest|", "|", "sideways|x|y"].map((raw) =>
        Buffer.from(raw, "utf8").toString("base64url"),
      ),
      Buffer.from(
        `newest|${pieceId("0e")}|not-a-timestamp`,
        "utf8",
      ).toString("base64url"),
    ];
    for (const cursor of malformed) {
      const page = await ask(w, { limit: 1, cursor });
      expect(named(w, page.items.map((item) => item.id)), cursor).toEqual([
        "trousersOnly",
      ]);
      expect(page.total, cursor).toBe(14);
    }
  });
});

/**
 * NFR-2.2, the launch gate: "filtering returns within 300 ms and does not
 * degrade as the user's vocabulary grows — the cost is in the number of
 * matching items, not the number of tag types defined."
 *
 * At NFR-6.1's ceiling: 1,000 pieces, 1,000 tags, 50 types. The wall-clock
 * half of this is a smoke test against a local Postgres and is re-measured
 * on the real deployment at Task 14 Step 5. The half that cannot flake is
 * the second one: the statement for a tag filter never reads `tag_types` at
 * all, so the number of types defined is not in the plan.
 */
describe("NFR-2.2 — the launch gate, at NFR-6.1's ceiling", () => {
  const PIECE_COUNT = 1_000;
  const TAG_COUNT = 1_000;
  const USED_TYPES = 10;
  const UNUSED_TYPES = 40;

  let userId: string;
  let typeIds: string[];
  let tagIds: string[];

  /** The median of five runs, so one hiccup cannot fail the gate. */
  async function medianMs(run: () => Promise<unknown>): Promise<number> {
    const samples: number[] = [];
    for (let i = 0; i < 5; i++) {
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
          })),
        )
        .returning({ id: tagTypes.id })
    ).map((row) => row.id);

    tagIds = (
      await db
        .insert(tags)
        .values(
          Array.from({ length: TAG_COUNT }, (_, index) => ({
            userId,
            tagTypeId: typeIds[index % USED_TYPES],
            name: `tag ${index}`,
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

    // One tag from each of the ten types on every piece, so a filter on two
    // types matches a tenth of the wardrobe and the vocabulary is fully
    // exercised rather than sitting unused.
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
  }, 120_000);

  it(
    "filters a 1,000-piece wardrobe with 50 types and 1,000 tags in under 300ms",
    async () => {
      const filters: TagFilter[] = [
        { tagTypeId: typeIds[0], tagIds: [tagIds[0], tagIds[10], tagIds[20]] },
        { tagTypeId: typeIds[1], tagIds: [tagIds[1], tagIds[11]] },
      ];
      // The gate is only a gate if the wardrobe behind it is the size it
      // claims. Asserted from the tables, because a timing test against an
      // empty database passes every time.
      const [counted] = await db
        .select({
          pieces: sql<string>`(select count(*) from items)`,
          tagCount: sql<string>`(select count(*) from tags)`,
          typeCount: sql<string>`(select count(*) from tag_types)`,
          linkCount: sql<string>`(select count(*) from item_tags)`,
        })
        .from(users);
      expect(Number(counted.pieces)).toBe(PIECE_COUNT);
      expect(Number(counted.tagCount)).toBe(TAG_COUNT);
      expect(Number(counted.typeCount)).toBe(USED_TYPES);
      expect(Number(counted.linkCount)).toBe(PIECE_COUNT * USED_TYPES);

      const page = await queryItems({ userId, filters, sort: "newest", limit: 40 });
      expect(page.total).toBe(10);

      const filtering = await medianMs(() =>
        queryItems({ userId, filters, sort: "newest", limit: 40 }),
      );
      const facets = await medianMs(() => facetCounts({ userId, filters }));
      const relax = await medianMs(() => relaxCounts({ userId, filters }));

      expect(filtering).toBeLessThan(300);
      expect(facets).toBeLessThan(300);
      expect(relax).toBeLessThan(300);
    },
    120_000,
  );

  it(
    "adding 40 unused tag types does not slow the same query",
    async () => {
      const filters: TagFilter[] = [
        { tagTypeId: typeIds[0], tagIds: [tagIds[0], tagIds[10], tagIds[20]] },
        { tagTypeId: typeIds[1], tagIds: [tagIds[1], tagIds[11]] },
      ];
      const before = await medianMs(() =>
        queryItems({ userId, filters, sort: "newest", limit: 40 }),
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
        queryItems({ userId, filters, sort: "newest", limit: 40 }),
      );
      expect(after).toBeLessThan(300);
      // A loose bound on purpose: medians of five runs on a laptop move by
      // a few milliseconds, and a tight ratio here would be the coin toss
      // this project keeps paying for. Its job is to catch an
      // order-of-magnitude change — a query that did something per tag type
      // would be five times slower with five times the types — while the
      // assertion below is the one that actually holds NFR-2.2.
      expect(after).toBeLessThan(before * 4 + 25);

      // The assertion that cannot flake, and the one NFR-2.2 is actually
      // about: the vocabulary's *size* is not in this query plan, because
      // the statement does not mention `tag_types` at all. A wall-clock
      // comparison on a laptop would be a coin toss at these magnitudes.
      const { statements } = await recordSql(() =>
        queryItems({ userId, filters, sort: "newest", limit: 40 }),
      );
      expect(statements).toHaveLength(2);
      for (const statement of statements) {
        expect(statement.text).not.toContain("tag_types");
      }
    },
    120_000,
  );
});
