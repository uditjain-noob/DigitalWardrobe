import { eq } from "drizzle-orm";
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
import { listBands, PREVIEW_SIZE } from "../../../src/features/query/bands";
import type { TagFilter } from "../../../src/features/query/filters";
import { recordSql, resetTestDb } from "../../helpers/db";

/**
 * Task 7 — FR-7.1/FR-7.2's landing state: the wardrobe grouped into bands,
 * each with the count of pieces it holds **under the active filters** and a
 * few pieces to draw. The UI design calls this the Swatch Deck's Categories
 * screen, and its two awkward requirements are both here:
 *
 * - **"Filters applied — bands re-count, empty categories drop"**, which is
 *   why a band's count is not a facet count: with a Category filter on, the
 *   facet counts deliberately exclude that type's own filter so the sheet
 *   stays usable, and bands must do the opposite — they *partition the
 *   result*.
 * - **"A dropped category is named"**, because with filters on, a band that
 *   silently vanishes reads as a bug. Hence `droppedNames`.
 *
 * The fixture is sized so a wrong implementation gives a *different* answer:
 * shirts 7 (so the six-piece preview cap is visible), trousers 3, jackets 2,
 * shoes 0, and one piece carrying two Category tags at once — the state Task
 * 2 allows when a type is narrowed from several values to one, which is what
 * breaks any count built on a join.
 */

type Wardrobe = {
  userId: string;
  strangerId: string;
  categoryType: string;
  colourType: string;
  tag: Record<string, string>;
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

type PieceSpec = {
  key: string;
  day: number;
  /** Last byte of the uuid, running backwards against the day. */
  id: string;
  category?: string[];
  colour?: string[];
  archived?: boolean;
};

/**
 * Thirteen pieces. Bands: shirt 7, trousers 3, jacket 2 (one of which is
 * also a shirt), shoes 0. Two pieces are in no Category at all, and one
 * archived shirt is outside the wardrobe entirely — so a forgotten
 * `archived_at is null` shows up as shirts 8.
 */
const PIECES: PieceSpec[] = [
  { key: "shirt1", day: 1, id: "1d", category: ["shirt"], colour: ["black"] },
  { key: "shirt2", day: 2, id: "1c", category: ["shirt"], colour: ["white"] },
  { key: "shirt3", day: 3, id: "1b", category: ["shirt"], colour: ["black"] },
  { key: "shirt4", day: 4, id: "1a", category: ["shirt"] },
  { key: "shirt5", day: 5, id: "19", category: ["shirt"], colour: ["white"] },
  { key: "shirt6", day: 6, id: "18", category: ["shirt"] },
  // The one-value type holding two tags: this piece is in the shirt band
  // *and* the jacket band, counted once in each.
  {
    key: "shirtJacket",
    day: 7,
    id: "17",
    category: ["shirt", "jacket"],
    colour: ["black"],
  },
  { key: "jacket1", day: 8, id: "16", category: ["jacket"], colour: ["white"] },
  { key: "trousers1", day: 9, id: "15", category: ["trousers"], colour: ["black"] },
  { key: "trousers2", day: 10, id: "14", category: ["trousers"] },
  { key: "trousers3", day: 11, id: "13", category: ["trousers"], colour: ["white"] },
  { key: "uncategorised1", day: 12, id: "12", colour: ["black"] },
  { key: "uncategorised2", day: 13, id: "11" },
  {
    key: "archivedShirt",
    day: 20,
    id: "2f",
    category: ["shirt"],
    colour: ["black"],
    archived: true,
  },
];

function pieceId(suffix: string): string {
  return `7c4e0000-0000-4000-8000-0000000000${suffix}`;
}

/** The Category tags, in the order they are shipped in (`position`). */
const CATEGORY_TAGS = ["shirt", "trousers", "jacket", "shoes"];
const COLOUR_TAGS = ["black", "white"];

async function buildWardrobe(): Promise<Wardrobe> {
  const userId = await createUser("bands@example.com");
  const strangerId = await createUser("stranger@example.com");

  const typeRows = await db
    .insert(tagTypes)
    .values([
      // Position 0, one-value, applies to items: the dimension that
      // partitions a wardrobe, and the one `listBands` bands by.
      { userId, name: "Category", position: 0, multiValue: false },
      { userId, name: "Colour", position: 1, multiValue: true },
    ])
    .returning({ id: tagTypes.id, name: tagTypes.name });
  const typeId = new Map(typeRows.map((row) => [row.name, row.id]));
  const categoryType = typeId.get("Category") ?? "";
  const colourType = typeId.get("Colour") ?? "";

  const tagRows = await db
    .insert(tags)
    .values([
      ...CATEGORY_TAGS.map((name, index) => ({
        userId,
        tagTypeId: categoryType,
        name,
        position: index,
      })),
      ...COLOUR_TAGS.map((name, index) => ({
        userId,
        tagTypeId: colourType,
        name,
        position: index,
      })),
    ])
    .returning({ id: tags.id, name: tags.name });
  const tag = Object.fromEntries(tagRows.map((row) => [row.name, row.id]));

  await db.insert(items).values(
    PIECES.map((spec) => ({
      id: pieceId(spec.id),
      userId,
      name: spec.key,
      createdAt: new Date(
        `2026-11-${String(spec.day).padStart(2, "0")}T09:00:00Z`,
      ),
      archivedAt:
        spec.archived === true ? new Date("2026-11-25T09:00:00Z") : null,
    })),
  );

  await db.insert(itemTags).values(
    PIECES.flatMap((spec) =>
      [...(spec.category ?? []), ...(spec.colour ?? [])].map((name) => ({
        itemId: pieceId(spec.id),
        tagId: tag[name],
      })),
    ),
  );

  // One piece has a photograph, so a preview carries a real thumbnail route.
  const [photo] = await db
    .insert(photos)
    .values({
      userId,
      itemId: pieceId("1d"),
      originalBytes: 2_169_105,
      thumbBytes: 18_432,
      status: "ready",
    })
    .returning({ id: photos.id });
  await db
    .update(items)
    .set({ primaryPhotoId: photo.id })
    .where(eq(items.id, pieceId("1d")));

  return {
    userId,
    strangerId,
    categoryType,
    colourType,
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

function anyOf(tagTypeId: string, tagIds: string[]): TagFilter {
  return { tagTypeId, tagIds };
}

async function bandsOf(
  w: Wardrobe,
  input: {
    filters?: TagFilter[];
    search?: string;
    includeArchived?: boolean;
    userId?: string;
  } = {},
) {
  return listBands({
    userId: input.userId ?? w.userId,
    filters: input.filters ?? [],
    search: input.search,
    includeArchived: input.includeArchived,
  });
}

function counts(
  result: Awaited<ReturnType<typeof listBands>>,
): Record<string, number> {
  return Object.fromEntries(result.bands.map((band) => [band.name, band.count]));
}

describe("listBands — the wardrobe grouped by its first partitioning dimension", () => {
  let w: Wardrobe;

  beforeEach(async () => {
    await resetTestDb();
    w = await buildWardrobe();
  });

  it("returns one band per Category tag with its matching count", async () => {
    const result = await bandsOf(w);
    expect(counts(result)).toEqual({ shirt: 7, trousers: 3, jacket: 2 });
    expect(result.bands.map((band) => band.tagId)).toEqual([
      w.tag.shirt,
      w.tag.trousers,
      w.tag.jacket,
    ]);
  });

  it("counts a piece carrying two Category tags once in each band", async () => {
    // `shirtJacket` is in both. A join-based count would double it inside
    // one band; dropping it would make shirts 6 and jackets 1.
    const result = await bandsOf(w);
    expect(counts(result).shirt).toBe(7);
    expect(counts(result).jacket).toBe(2);
    const jacket = result.bands.find((band) => band.name === "jacket");
    expect(keysFor(w, jacket?.preview.map((item) => item.id) ?? [])).toEqual([
      "jacket1",
      "shirtJacket",
    ]);
  });

  it("counts under the active filters, not totals", async () => {
    // Colour=black: shirts 3 (1, 3, shirtJacket), trousers 1, jackets 1.
    // Unfiltered they are 7/3/2, so no number here is right by accident.
    const result = await bandsOf(w, {
      filters: [anyOf(w.colourType, [w.tag.black])],
    });
    expect(counts(result)).toEqual({ shirt: 3, trousers: 1, jacket: 1 });
  });

  it("counts under its own dimension's filter too, unlike a facet count", async () => {
    // This is the difference from `facetCounts`, which excludes a tag's own
    // type's filter so the sheet stays usable. A band deck partitions the
    // *result*, so with Category=trousers active the only band left is
    // trousers.
    const result = await bandsOf(w, {
      filters: [anyOf(w.categoryType, [w.tag.trousers])],
    });
    expect(counts(result)).toEqual({ trousers: 3 });
    expect(result.droppedNames).toEqual(["shirt", "jacket", "shoes"]);
  });

  it("drops bands with no matches and names them", async () => {
    // Unfiltered, `shoes` is the only empty band.
    expect((await bandsOf(w)).droppedNames).toEqual(["shoes"]);

    // Colour=white: shirts 2, trousers 1, jackets 1 — nothing drops but
    // shoes. Then a filter that leaves one band standing.
    const narrow = await bandsOf(w, {
      filters: [anyOf(w.colourType, [w.tag.white])],
      search: "trousers3",
    });
    expect(counts(narrow)).toEqual({ trousers: 1 });
    expect(narrow.droppedNames).toEqual(["shirt", "jacket", "shoes"]);
  });

  it("names every band when nothing matches at all", async () => {
    const result = await bandsOf(w, { search: "no such piece" });
    expect(result.bands).toEqual([]);
    expect(result.droppedNames).toEqual([
      "shirt",
      "trousers",
      "jacket",
      "shoes",
    ]);
  });

  it("returns at most six preview pieces per band, newest first", async () => {
    const result = await bandsOf(w);
    const shirts = result.bands.find((band) => band.name === "shirt");
    expect(PREVIEW_SIZE).toBe(6);
    expect(shirts?.preview).toHaveLength(PREVIEW_SIZE);
    // Seven shirts, six drawn: the newest six, and the count still says 7.
    expect(keysFor(w, shirts?.preview.map((item) => item.id) ?? [])).toEqual([
      "shirtJacket",
      "shirt6",
      "shirt5",
      "shirt4",
      "shirt3",
      "shirt2",
    ]);
    expect(shirts?.count).toBe(7);
  });

  it("gives each preview piece the same summary the grid draws", async () => {
    const result = await bandsOf(w);
    const trousers = result.bands.find((band) => band.name === "trousers");
    expect(trousers?.preview.map((item) => item.displayName)).toEqual([
      "trousers3",
      "trousers2",
      "trousers1",
    ]);

    const shirts = result.bands.find((band) => band.name === "shirt");
    const withPhoto = (await bandsOf(w, { search: "shirt1" })).bands[0]
      .preview[0];
    expect(withPhoto.thumbnailUrl).toMatch(
      /^\/api\/photos\/[0-9a-f-]+\/thumb$/,
    );
    expect(withPhoto.processing).toBe(false);
    // Every other piece has no photograph at all, which is a `null` rather
    // than a URL that would 404.
    expect(shirts?.preview.some((item) => item.thumbnailUrl === null)).toBe(
      true,
    );
    expect(JSON.stringify(result)).not.toContain("X-Amz");
  });

  it("leaves archived pieces out unless asked", async () => {
    expect(counts(await bandsOf(w)).shirt).toBe(7);
    const withArchived = await bandsOf(w, { includeArchived: true });
    expect(counts(withArchived).shirt).toBe(8);
    expect(
      keysFor(
        w,
        withArchived.bands[0].preview.map((item) => item.id),
      ),
    ).toContain("archivedShirt");
  });

  it("narrows by the search as well as the filters", async () => {
    const result = await bandsOf(w, { search: "shirt1" });
    expect(counts(result)).toEqual({ shirt: 1 });
  });

  it("returns nothing for another account, and nothing for a malformed id", async () => {
    // The stranger has no vocabulary of their own, so they have no bands —
    // and in particular they do not get the owner's.
    expect(await bandsOf(w, { userId: w.strangerId })).toEqual({
      bands: [],
      droppedNames: [],
    });
    await expect(
      listBands({ userId: "not-a-uuid", filters: [] }),
    ).resolves.toEqual({ bands: [], droppedNames: [] });
  });

  it("has no band to draw when no visible dimension partitions the wardrobe", async () => {
    // Category hidden (FR-5.4) leaves Colour, which is several-value: a
    // piece could be in two bands at once, so it is not a partition and
    // bands fall back to nothing. The screen's answer is the flat
    // Everything grid.
    await db
      .update(tagTypes)
      .set({ hidden: true })
      .where(eq(tagTypes.id, w.categoryType));
    expect(await bandsOf(w)).toEqual({ bands: [], droppedNames: [] });
  });

  it("bands by the next partitioning dimension when the first is hidden", async () => {
    // Not a name lookup: "nothing in the app may branch on a built-in's
    // name" (NFR-9.3). A renamed Category still bands, and a second
    // one-value dimension takes over if it is hidden.
    await db
      .update(tagTypes)
      .set({ name: "Kind" })
      .where(eq(tagTypes.id, w.categoryType));
    expect(counts(await bandsOf(w)).shirt).toBe(7);

    await db
      .update(tagTypes)
      .set({ multiValue: false, position: 2 })
      .where(eq(tagTypes.id, w.colourType));
    await db
      .update(tagTypes)
      .set({ hidden: true })
      .where(eq(tagTypes.id, w.categoryType));
    // black: shirt1, shirt3, shirtJacket, trousers1, uncategorised1 — the
    // archived black shirt is still outside the wardrobe.
    expect(counts(await bandsOf(w))).toEqual({ black: 5, white: 4 });
  });

  it("costs two statements whatever the vocabulary holds", async () => {
    // NFR-2.2 again: one `queryItems` per band would be an N+1 whose cost
    // grows with the number of tags defined, which is exactly what the
    // requirement forbids.
    const twoBands = await recordSql(() => bandsOf(w));
    expect(twoBands.statements).toHaveLength(2);

    await db.insert(tags).values(
      Array.from({ length: 30 }, (_, index) => ({
        userId: w.userId,
        tagTypeId: w.categoryType,
        name: `category ${index}`,
        position: 10 + index,
      })),
    );
    const manyBands = await recordSql(() => bandsOf(w));
    expect(manyBands.statements).toHaveLength(2);
    expect(manyBands.result.droppedNames).toHaveLength(31);
  });
});
