import { eq } from "drizzle-orm";
import { beforeEach, describe, expect, it } from "vitest";

import { db } from "../../../src/db";
import { itemTags, items, tagTypes, tags, users } from "../../../src/db/schema";
import { parseFilters } from "../../../src/features/query/parse-filters";
import { queryItems } from "../../../src/features/query/sql";
import { recordSql, resetTestDb } from "../../helpers/db";

/**
 * Task 7 — FR-7.12 ("a filtered view can be reached again by its URL") and
 * **Review Focus 3**: a bookmarked filter URL naming a tag that has since been
 * deleted, hidden, or never belonged to this account.
 *
 * The required behaviour has two halves, and a test for either one alone
 * passes a broken implementation:
 *
 * 1. **the unknown part is dropped and the rest still applies.** Returning
 *    the whole wardrobe is the failure mode — the one wrong answer a user
 *    cannot tell apart from a working filter. So every dropping test here
 *    also runs `queryItems` with what came back and asserts the *remaining*
 *    filter still narrows.
 * 2. **the user is told what was dropped.** A filter that silently
 *    disappears is the same screen as a filter that silently did nothing.
 *
 * This is also the boundary that honours `hidden` and `applies_to_items`.
 * Task 6's engine deliberately does not (a piece carrying a hidden type's tag
 * really does carry it); the URL is where an id is checked against the
 * vocabulary the user can actually see.
 */

type Wardrobe = {
  userId: string;
  strangerId: string;
  fabricType: string;
  colourType: string;
  hiddenType: string;
  outfitOnlyType: string;
  linen: string;
  silk: string;
  black: string;
  tartan: string;
  wedding: string;
  strangerType: string;
  strangerTag: string;
  linenPiece: string;
  silkPiece: string;
  blackLinenPiece: string;
  barePiece: string;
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

/**
 * Four pieces and five dimensions — small, because what is under test is the
 * parsing, and large enough that "the rest of the filter still applies" is a
 * *different* answer from "the whole wardrobe" (2 against 4) and from
 * "nothing" (0).
 */
async function buildWardrobe(): Promise<Wardrobe> {
  const userId = await createUser("owner@example.com");
  const strangerId = await createUser("stranger@example.com");

  const typeRows = await db
    .insert(tagTypes)
    .values([
      { userId, name: "Fabric", position: 0 },
      { userId, name: "Colour", position: 1 },
      // FR-5.4 — hidden from every vocabulary surface, its rows untouched.
      { userId, name: "Pattern", position: 2, hidden: true },
      // FR-5.8 — a dimension that does not apply to pieces at all.
      {
        userId,
        name: "Occasion",
        position: 3,
        appliesToItems: false,
        appliesToOutfits: true,
      },
    ])
    .returning({ id: tagTypes.id, name: tagTypes.name });
  const typeId = new Map(typeRows.map((row) => [row.name, row.id]));

  const tagRows = await db
    .insert(tags)
    .values([
      { userId, tagTypeId: typeId.get("Fabric") ?? "", name: "linen" },
      { userId, tagTypeId: typeId.get("Fabric") ?? "", name: "silk" },
      { userId, tagTypeId: typeId.get("Colour") ?? "", name: "black" },
      { userId, tagTypeId: typeId.get("Pattern") ?? "", name: "tartan" },
      { userId, tagTypeId: typeId.get("Occasion") ?? "", name: "wedding" },
    ])
    .returning({ id: tags.id, name: tags.name });
  const tagId = new Map(tagRows.map((row) => [row.name, row.id]));

  const pieceRows = await db
    .insert(items)
    .values([
      { userId, name: "Linen only" },
      { userId, name: "Silk only" },
      { userId, name: "Black linen" },
      { userId, name: "Bare" },
    ])
    .returning({ id: items.id, name: items.name });
  const pieceId = new Map(pieceRows.map((row) => [row.name, row.id]));

  await db.insert(itemTags).values([
    { itemId: pieceId.get("Linen only") ?? "", tagId: tagId.get("linen") ?? "" },
    { itemId: pieceId.get("Silk only") ?? "", tagId: tagId.get("silk") ?? "" },
    {
      itemId: pieceId.get("Black linen") ?? "",
      tagId: tagId.get("linen") ?? "",
    },
    {
      itemId: pieceId.get("Black linen") ?? "",
      tagId: tagId.get("black") ?? "",
    },
    // A hidden type's tag really does sit on a piece (FR-5.4 hides the
    // dimension, not the data).
    {
      itemId: pieceId.get("Silk only") ?? "",
      tagId: tagId.get("tartan") ?? "",
    },
  ]);

  const [strangerType] = await db
    .insert(tagTypes)
    .values({ userId: strangerId, name: "Fabric" })
    .returning({ id: tagTypes.id });
  const [strangerTag] = await db
    .insert(tags)
    .values({ userId: strangerId, tagTypeId: strangerType.id, name: "linen" })
    .returning({ id: tags.id });

  return {
    userId,
    strangerId,
    fabricType: typeId.get("Fabric") ?? "",
    colourType: typeId.get("Colour") ?? "",
    hiddenType: typeId.get("Pattern") ?? "",
    outfitOnlyType: typeId.get("Occasion") ?? "",
    linen: tagId.get("linen") ?? "",
    silk: tagId.get("silk") ?? "",
    black: tagId.get("black") ?? "",
    tartan: tagId.get("tartan") ?? "",
    wedding: tagId.get("wedding") ?? "",
    strangerType: strangerType.id,
    strangerTag: strangerTag.id,
    linenPiece: pieceId.get("Linen only") ?? "",
    silkPiece: pieceId.get("Silk only") ?? "",
    blackLinenPiece: pieceId.get("Black linen") ?? "",
    barePiece: pieceId.get("Bare") ?? "",
  };
}

const GONE = "9b8e1d4c-0000-4000-8000-00000000dead";

function parse(w: Wardrobe, query: string, userId?: string) {
  return parseFilters({
    userId: userId ?? w.userId,
    params: new URLSearchParams(query),
  });
}

/** What the parsed filters actually return from the wardrobe. */
async function piecesFor(
  w: Wardrobe,
  parsed: Awaited<ReturnType<typeof parseFilters>>,
): Promise<string[]> {
  const page = await queryItems({
    userId: w.userId,
    filters: parsed.filters,
    search: parsed.search,
    sort: parsed.sort,
    limit: 100,
  });
  return page.items.map((item) => item.displayName);
}

describe("parseFilters — a filter set off a URL", () => {
  let w: Wardrobe;

  beforeEach(async () => {
    await resetTestDb();
    w = await buildWardrobe();
  });

  it("parses tag filters grouped by type from the query string", async () => {
    const parsed = await parse(
      w,
      `tag=${w.linen}&tag=${w.silk}&tag=${w.black}`,
    );
    // Grouped by type, which is what makes FR-7.4's rule applicable at all:
    // two Fabrics are any-of, the Colour is all-of against them.
    expect(parsed.filters).toEqual([
      { tagTypeId: w.fabricType, tagIds: [w.linen, w.silk] },
      { tagTypeId: w.colourType, tagIds: [w.black] },
    ]);
    expect(parsed.dropped).toEqual([]);
    expect(await piecesFor(w, parsed)).toEqual(["Black linen"]);
  });

  it("parses untagged filters", async () => {
    const parsed = await parse(w, `untagged=${w.colourType}`);
    expect(parsed.filters).toEqual([
      { tagTypeId: w.colourType, untagged: true },
    ]);
    expect(new Set(await piecesFor(w, parsed))).toEqual(
      new Set(["Linen only", "Silk only", "Bare"]),
    );
  });

  it("combines tag and untagged filters in one URL", async () => {
    const parsed = await parse(
      w,
      `tag=${w.linen}&untagged=${w.colourType}`,
    );
    expect(parsed.filters).toHaveLength(2);
    expect(await piecesFor(w, parsed)).toEqual(["Linen only"]);
  });

  it("drops an unknown tag id and names what it dropped", async () => {
    const parsed = await parse(w, `tag=${GONE}&tag=${w.linen}`);

    // Half one: the rest of the filter still applies. Two pieces, not the
    // wardrobe's four and not zero.
    expect(parsed.filters).toEqual([
      { tagTypeId: w.fabricType, tagIds: [w.linen] },
    ]);
    expect(new Set(await piecesFor(w, parsed))).toEqual(
      new Set(["Linen only", "Black linen"]),
    );
    // Half two: the screen can say what it could not apply.
    expect(parsed.dropped).toEqual([GONE]);
  });

  it("drops a tag whose type was deleted under it", async () => {
    // The reachable version of the case above: the user bookmarks
    // Fabric=linen and then deletes the whole Fabric dimension.
    const bookmark = `tag=${w.linen}&tag=${w.black}`;
    // `tags.tag_type_id` cascades, so `linen` and `silk` go with it — the id
    // in the bookmark now names nothing.
    await db.delete(tagTypes).where(eq(tagTypes.id, w.fabricType));

    const parsed = await parse(w, bookmark);
    expect(parsed.filters).toEqual([
      { tagTypeId: w.colourType, tagIds: [w.black] },
    ]);
    expect(parsed.dropped).toEqual([w.linen]);
    expect(await piecesFor(w, parsed)).toEqual(["Black linen"]);
  });

  it("drops a tag in a hidden type", async () => {
    const parsed = await parse(w, `tag=${w.tartan}&tag=${w.linen}`);
    expect(parsed.dropped).toEqual([w.tartan]);
    expect(parsed.filters).toHaveLength(1);
    // And the hidden tag's piece is *not* excluded by some leftover
    // condition: what is left is exactly the linen filter.
    expect(new Set(await piecesFor(w, parsed))).toEqual(
      new Set(["Linen only", "Black linen"]),
    );
  });

  it("drops a tag of a type that does not apply to pieces", async () => {
    // Task 6's engine does not consult `applies_to_items` — Task 4 enforces
    // it on the write — so this boundary is the only thing standing between
    // an outfit dimension's id in a URL and a wardrobe filter nobody can
    // explain.
    const parsed = await parse(w, `tag=${w.wedding}`);
    expect(parsed.dropped).toEqual([w.wedding]);
    expect(parsed.filters).toEqual([]);
  });

  it("drops another user's tag id", async () => {
    const parsed = await parse(w, `tag=${w.strangerTag}`);
    expect(parsed.filters).toEqual([]);
    expect(parsed.dropped).toEqual([w.strangerTag]);
    // Dropped, not applied — and an *unfiltered* wardrobe is what comes
    // back, which is why the caller has to render `dropped`.
    expect(await piecesFor(w, parsed)).toHaveLength(4);
  });

  it("drops an unknown, hidden, outfit-only or foreign untagged type", async () => {
    for (const typeId of [
      GONE,
      w.hiddenType,
      w.outfitOnlyType,
      w.strangerType,
    ]) {
      const parsed = await parse(w, `untagged=${typeId}&tag=${w.linen}`);
      expect(parsed.dropped, typeId).toEqual([typeId]);
      expect(parsed.filters, typeId).toEqual([
        { tagTypeId: w.fabricType, tagIds: [w.linen] },
      ]);
    }
  });

  it("drops a malformed id without letting it reach Postgres", async () => {
    // A non-uuid in a `uuid` comparison is SQLSTATE 22P02 — a 500 from a
    // query string anyone can type.
    const parsed = await parse(
      w,
      `tag=banana&tag=${w.linen}&untagged=not-an-id`,
    );
    expect(parsed.dropped).toEqual(["banana", "not-an-id"]);
    expect(parsed.filters).toEqual([
      { tagTypeId: w.fabricType, tagIds: [w.linen] },
    ]);
    for (const statement of (
      await recordSql(() => parse(w, "tag=banana&untagged=not-an-id"))
    ).statements) {
      expect(statement.values).not.toContain("banana");
      expect(statement.values).not.toContain("not-an-id");
    }
  });

  it("names a repeated unknown id once", async () => {
    const parsed = await parse(w, `tag=${GONE}&tag=${GONE}&tag=banana`);
    expect(parsed.dropped).toEqual([GONE, "banana"]);
  });

  it("de-duplicates a repeated known id", async () => {
    const parsed = await parse(w, `tag=${w.linen}&tag=${w.linen}`);
    expect(parsed.filters).toEqual([
      { tagTypeId: w.fabricType, tagIds: [w.linen] },
    ]);
  });

  it("keeps every sort it is given and falls back to newest otherwise", async () => {
    for (const sort of ["newest", "oldest", "name_asc", "name_desc"]) {
      expect((await parse(w, `sort=${sort}`)).sort).toBe(sort);
    }
    for (const sort of ["", "banana", "NEWEST", "name", "newest "]) {
      // A sort is not a filter: nothing is missing from the answer, so it
      // falls back silently rather than reporting itself as dropped.
      const parsed = await parse(w, `sort=${encodeURIComponent(sort)}`);
      expect(parsed.sort, sort).toBe("newest");
      expect(parsed.dropped, sort).toEqual([]);
    }
    expect((await parse(w, "")).sort).toBe("newest");
  });

  it("reads the search from q, and leaves it unset when it is blank", async () => {
    expect((await parse(w, "q=linen")).search).toBe("linen");
    // The user's text is passed through unaltered — CLAUDE.md forbids
    // sanitising it, and `searchItems` is where `%`, `_` and `\` become
    // literals.
    expect((await parse(w, `q=${encodeURIComponent("50% _ \\")}`)).search).toBe(
      "50% _ \\",
    );
    for (const q of ["", "%20", "+", "%09"]) {
      expect((await parse(w, `q=${q}`)).search, q).toBeUndefined();
    }
    expect((await parse(w, "")).search).toBeUndefined();
  });

  it("returns an empty filter set for a URL with no filters in it", async () => {
    const parsed = await parse(w, "limit=40&cursor=abc");
    expect(parsed).toEqual({
      filters: [],
      sort: "newest",
      search: undefined,
      dropped: [],
    });
    expect(await piecesFor(w, parsed)).toHaveLength(4);
  });

  it("validates the whole URL in at most two statements", async () => {
    // NFR-2.2: the cost cannot be per id. Twenty ids, two statements — one
    // for the tags, one for the untagged types.
    const many = Array.from({ length: 10 }, () => `tag=${w.linen}`)
      .concat(Array.from({ length: 10 }, () => `untagged=${w.colourType}`))
      .join("&");
    const { statements } = await recordSql(() => parse(w, many));
    expect(statements).toHaveLength(2);
    // And a URL with nothing to validate asks the database nothing at all.
    expect((await recordSql(() => parse(w, "sort=oldest"))).statements).toEqual(
      [],
    );
  });

  it("drops everything for a malformed user id, and asks Postgres nothing", async () => {
    const { result, statements } = await recordSql(() =>
      parse(w, `tag=${w.linen}&untagged=${w.colourType}`, "not-a-uuid"),
    );
    expect(result.filters).toEqual([]);
    expect(result.dropped).toEqual([w.linen, w.colourType]);
    expect(statements).toEqual([]);
  });
});
