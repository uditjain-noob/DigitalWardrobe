import { and, sql } from "drizzle-orm";

import { db } from "../../db";
import { itemTags, items, photos, tags } from "../../db/schema";
import { isUuid } from "../../shared/uuid";
import { derivedNameColumns } from "../items/derived-name";
import {
  ISO_CREATED_AT,
  type ItemSummary,
  type ItemSummaryRow,
  toItemSummary,
} from "../items/list";
import { kindDimension } from "../vocabulary/dimensions";
import { listTagTypes } from "../vocabulary/tag-types";
import type { TagType } from "../vocabulary/types";
import { type FacetQuery, itemConditions } from "./filters";

/**
 * **The wardrobe's landing state: pieces grouped into bands** (FR-7.1,
 * FR-7.2) — the UI design's Swatch Deck "Categories" screen, where each band
 * carries a name, the count of pieces in it *under the active filters*, and a
 * few pieces to draw.
 *
 * Three decisions carry the weight here.
 *
 * ## A band count is not a facet count
 *
 * `facetCounts` deliberately **excludes a tag's own type's filter** from its
 * count, because a filter sheet whose only non-zero row is the one already
 * ticked offers no way to change your mind. A band deck is the opposite
 * question: it *partitions the current result*. With "Category = trousers"
 * active, the sheet must still show how many shirts there are, and the deck
 * must show one band. So bands apply every filter, including their own
 * dimension's — and the test that pins it compares the two side by side,
 * because this is the kind of difference that gets "simplified" into a bug.
 *
 * ## The dropped bands are named
 *
 * "Filters applied — bands re-count, empty categories drop", with the
 * design's own note beside it: *"A dropped category is named — with filters
 * on, a vanished band reads as a bug."* So a band that matches nothing is not
 * in `bands`, and its name is in `droppedNames`. (That is a different thing
 * from `parseFilters`' `dropped`, which is the ids in a *URL* that could not
 * be applied at all. Both exist for the same reason: a screen that quietly
 * shows less than the user asked for is indistinguishable from a broken
 * filter.)
 *
 * ## It does not fetch the wardrobe to draw six pieces
 *
 * One statement produces the names, the counts and the previews together,
 * with `row_number()` picking each band's newest few inside Postgres. The
 * obvious alternative — one `queryItems` per band with `limit: 6` — is an
 * N+1 whose cost grows with the number of tags defined, which is exactly what
 * NFR-2.2 forbids ("the cost is in the number of matching items, not the
 * number of tag types defined"). A test asserts the statement count is the
 * same with 4 bands and with 34.
 */

/** How many pieces a band shows before "See all *n*". */
export const PREVIEW_SIZE = 6;

export type Band = {
  tagId: string;
  name: string;
  count: number;
  preview: ItemSummary[];
};

export type Bands = {
  bands: Band[];
  /**
   * The names of this dimension's values that match nothing under the active
   * filters — bands the screen drops, and must say it dropped.
   */
  droppedNames: string[];
};

const EMPTY: Bands = { bands: [], droppedNames: [] };

type BandRow = {
  tag_id: string;
  tag_name: string;
  band_count: string | null;
  item_id: string | null;
  item_name: string | null;
  /** `ISO_CREATED_AT`'s string — a raw `db.execute` never yields a `Date`. */
  created_at: string | null;
  primary_photo_id: string | null;
  status: ItemSummaryRow["status"];
  category: string | null;
  colour: string | null;
};

/**
 * **Which dimension the deck bands by, and why it is not looked up by name.**
 *
 * The first visible, items-applicable, **one-value** dimension in the user's
 * own display order. In the shipped vocabulary that is Category, at position
 * 0 (FR-5.2) — the deck the design chose, and it was chosen over banding by
 * colour deliberately: "a colour you own two of [gets] a whole band".
 *
 * `multiValue === false` is the part doing the work. A band deck is a
 * *partition* of the wardrobe, and only a dimension that holds at most one
 * value per piece partitions it; banding by Colour would put a black-and-
 * white garment in two bands and make the band counts sum to more than the
 * wardrobe. (A piece that already carries two values of a one-value type —
 * the state Task 2 allows when a type is narrowed — does appear in both
 * bands, counted once in each. That is a pre-existing row the deck reports
 * honestly, not a shape it invites.)
 *
 * **Not `name === "Category"`**, because the seed is data and not schema:
 * "nothing in the app may branch on a built-in's name" (NFR-9.3), and the
 * user may rename, hide or re-rule any of it. A renamed Category still bands;
 * a hidden one hands the deck to the next one-value dimension; an account
 * with none gets no bands at all, which is the flat "Everything" grid the
 * design already has a screen for.
 *
 * The user-settable band order the design anticipates ("eight bands in a
 * fixed order is a layout call the user is better placed to make") belongs to
 * the Sorting screen; until then the order is the vocabulary's own.
 *
 * **The rule itself moved to `src/features/vocabulary/dimensions.ts` at plan
 * 2 Task 5**, which needed the same answer for FR-2.5's derived name: a piece
 * in the "shirt" band is called "… shirt", and two spellings of "which
 * dimension says what kind of thing this is" is how those two come to
 * disagree. This wrapper is kept for the name, which is what the rest of this
 * file talks about.
 */
function bandDimension(
  types: Array<TagType & { tagCount: number }>,
): TagType | undefined {
  return kindDimension(types);
}

/**
 * One band per value of that dimension, with its count and its newest few
 * pieces (FR-7.1, FR-7.2).
 *
 * Takes the same `FacetQuery` the two aggregates take, so the deck, the sheet
 * and the grid behind them can never be counting different things.
 *
 * **Two statements, whatever the vocabulary's size**: `listTagTypes` to find
 * the dimension — the one vocabulary read path (CLAUDE.md), which is also
 * what applies `hidden` — and then one statement for the names, the counts
 * and the previews. The tags themselves are read *inside* that statement, for
 * the same reason `facetCounts` reads them inside its own: a name and the
 * count beside it must come from one snapshot, and a second round trip per
 * band is the N+1 NFR-2.2 forbids.
 */
export async function listBands(query: FacetQuery): Promise<Bands> {
  if (!isUuid(query.userId)) {
    return EMPTY;
  }

  const dimension = bandDimension(await listTagTypes({ userId: query.userId }));
  if (dimension === undefined) {
    return EMPTY;
  }

  const userId = query.userId;
  const typeId = dimension.id;
  const summary = derivedNameColumns(userId);

  // Every column reference is rendered off the schema, so a renamed column
  // cannot leave a stale string behind. `tags` appears twice and is therefore
  // **aliased inside the CTE** (`band_tag`): the outer query's `tags` is the
  // full list of this dimension's values — including the ones nothing matches,
  // which is where `droppedNames` comes from — and a reader checking whether
  // the counts are right should not have to work out which scope wins.
  const matched = sql`
    select
      ${itemTags.tagId} as tag_id,
      ${items.id} as item_id,
      ${items.name} as item_name,
      -- Formatted in Postgres, not by the driver: see 'ISO_CREATED_AT'.
      ${ISO_CREATED_AT} as created_at,
      ${items.primaryPhotoId} as primary_photo_id,
      -- FR-2.5's two tags, as the grid's own projection builds them
      -- ('derivedNameColumns'), so a band's preview draws the tile the grid
      -- draws. Inside the CTE because that is where 'items' is in scope.
      ${summary.category} as category,
      ${summary.colour} as colour,
      -- Two window specifications, and they are not interchangeable: a
      -- window carrying an 'order by' has a default frame of "everything up
      -- to this row", so reusing one spec for both would make 'band_count' a
      -- *running* count — 1, 2, 3 … — which reads as a plausible number and
      -- is wrong on every row but the last.
      row_number() over (
        partition by ${itemTags.tagId}
        order by ${items.createdAt} desc, ${items.id} desc
      ) as preview_rank,
      count(*) over (partition by ${itemTags.tagId}) as band_count
    from ${itemTags}
    join ${items} on ${items.id} = ${itemTags.itemId}
    join ${tags} band_tag
      on band_tag.id = ${itemTags.tagId}
     and band_tag.user_id = ${userId}::uuid
     and band_tag.tag_type_id = ${typeId}::uuid
    where ${and(...itemConditions(query))}
  `;

  const result = await db.execute(sql`
    with matched as (${matched})
    select
      ${tags.id} as tag_id,
      ${tags.name} as tag_name,
      matched.band_count as band_count,
      matched.item_id as item_id,
      matched.item_name as item_name,
      matched.created_at as created_at,
      matched.primary_photo_id as primary_photo_id,
      matched.category as category,
      matched.colour as colour,
      ${photos.status} as status
    from ${tags}
    -- The preview cap is a **join** condition, not a 'where': in a 'where' it
    -- would discard the null-extended row of a band that matches nothing, and
    -- with it the only evidence that the band was dropped.
    left join matched
      on matched.tag_id = ${tags.id} and matched.preview_rank <= ${PREVIEW_SIZE}
    -- Scoped by owner as well as by id, per CLAUDE.md's one-boundary rule.
    left join ${photos}
      on ${photos.id} = matched.primary_photo_id
     and ${photos.userId} = ${userId}::uuid
    where ${tags.userId} = ${userId}::uuid
      and ${tags.tagTypeId} = ${typeId}::uuid
    -- The vocabulary's own order, then the preview order inside each band.
    -- 'position' carries the shipped order of a built-in's values and every
    -- user-created tag takes the same default, so 'lower(name)' and 'id'
    -- behind it are what make the order total rather than the heap's.
    order by ${tags.position}, lower(${tags.name}), ${tags.id}, matched.preview_rank
  `);

  const bands: Band[] = [];
  const droppedNames: string[] = [];
  for (const row of result.rows as BandRow[]) {
    if (row.item_id === null || row.created_at === null) {
      // A band with no matching piece at all: one null-extended row.
      droppedNames.push(row.tag_name);
      continue;
    }
    const summary = toItemSummary({
      id: row.item_id,
      name: row.item_name,
      createdAt: new Date(row.created_at),
      primaryPhotoId: row.primary_photo_id,
      status: row.status,
      category: row.category,
      colour: row.colour,
    });
    const open = bands.at(-1);
    if (open !== undefined && open.tagId === row.tag_id) {
      open.preview.push(summary);
    } else {
      bands.push({
        tagId: row.tag_id,
        name: row.tag_name,
        count: Number(row.band_count ?? 0),
        preview: [summary],
      });
    }
  }

  return { bands, droppedNames };
}
