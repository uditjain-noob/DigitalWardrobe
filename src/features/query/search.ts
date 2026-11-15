import { sql } from "drizzle-orm";

import { db } from "../../db";
import { itemTags, items, photos, tags } from "../../db/schema";
import { escapeLike } from "../../shared/like";
import { isUuid } from "../../shared/uuid";
import { derivedNameColumns } from "../items/derived-name";
import {
  ISO_CREATED_AT,
  type ItemSummary,
  type ItemSummaryRow,
  MAX_PAGE_SIZE,
  toItemSummary,
} from "../items/list";

/**
 * **FR-7.8's search, and the half that says why a row is here.**
 *
 * `searchCondition` (`./filters.ts`) is the other half: it *narrows* a
 * filtered grid, the bands and the facet counts to the pieces a term reaches.
 * This function answers a different question — "search for `linen`" as a
 * screen of its own — and for that, which of the three sources matched is
 * part of the answer rather than a detail. The UI design says so in one line:
 * *"Search says why each row matched — a description match otherwise looks
 * like a bug."* A piece whose name does not contain the word, and which
 * carries no tag by that name either, is in the result because the user's own
 * description of one of its tags mentions it, and the only way that reads as
 * correct is to say which tag.
 *
 * Two shared pieces of machinery, deliberately not re-spelled here: the
 * `like` escaping (`src/shared/like.ts`) and the summary projection
 * (`toItemSummary`), so a hit draws the same tile as the grid.
 */

/**
 * Why a piece is in a search result (FR-7.8).
 *
 * The tag's name travels with the two tag-sourced cases because the screen
 * needs it to render the reason; a name match has nothing to add, so it
 * carries nothing rather than carrying a `null` the caller must branch on.
 *
 * **The description case carries the sentence as well as the tag's name**,
 * added by plan 2 Task 14 when the screen that draws it was built. The design
 * asks the row to *show the description that matched* — §6: "a description
 * match otherwise looks like a bug" — and the tag's name alone does not do
 * that: the user is looking at a piece whose name, tags and photograph
 * contain nothing of what they typed, and "description of breathable" names
 * where to go rather than answering why. The column is already read by the
 * branch that matched, so this costs one more projected value and no extra
 * statement. It is on this variant only, because it is the only one for which
 * a description is the reason.
 */
export type MatchedOn =
  | { field: "name" }
  | { field: "tag"; tagName: string }
  | { field: "description"; tagName: string; description: string };

/** One row of the search screen: the same tile as the grid, plus the reason. */
export type SearchHit = ItemSummary & { matchedOn: MatchedOn };

/**
 * **The precedence, as numbers Postgres can order by.** Name beats tag beats
 * description *for the same piece*, which is the only case where a precedence
 * exists at all: a piece can match on all three at once, and three rows for
 * one piece is not a search result.
 *
 * It is a priority rather than a `coalesce` over three columns because it
 * also orders the result — all the name matches, then the tag matches, then
 * the description matches — which is what makes the strongest reasons the
 * ones the user sees first on a bounded list.
 */
const PRIORITY = { name: 1, tag: 2, description: 3 } as const;

const MATCHED_ON_BY_PRIORITY: Record<number, MatchedOn["field"]> = {
  [PRIORITY.name]: "name",
  [PRIORITY.tag]: "tag",
  [PRIORITY.description]: "description",
};

/** The page size a search returns when the caller does not say. */
export const DEFAULT_SEARCH_LIMIT = 40;

type SearchRow = {
  id: string;
  name: string | null;
  /** `ISO_CREATED_AT`'s string — a raw `db.execute` never yields a `Date`. */
  created_at: string;
  primary_photo_id: string | null;
  status: ItemSummaryRow["status"];
  category: string | null;
  colour: string | null;
  priority: number;
  tag_name: string | null;
  tag_description: string | null;
};

export type SearchItemsInput = {
  userId: string;
  q: string;
  limit?: number;
};

/**
 * The pieces a term reaches, newest first within each class of match, each
 * one carrying which source matched (FR-7.8).
 *
 * ## Review Focus 5 — `%`, `_` and `\` are characters, not wildcards
 *
 * The user's term is escaped by `escapeLike` and every `like` here declares
 * `escape '\'` explicitly, so a search for `50%` finds the piece called
 * "50% linen" instead of every piece in the wardrobe. Two of the three are
 * worse than they look:
 *
 * - `%` unescaped turns the term into "anything", and the result — a full
 *   wardrobe, in a search screen — looks like a feature rather than a bug;
 * - a **trailing** `\` unescaped consumes the `%` this function appends, so
 *   the pattern matches a literal percent sign instead of a suffix, and a
 *   term that *ends* at the escape character is SQLSTATE 22025 — an error
 *   from a search box, which anyone can type.
 *
 * `lower(…)` on both sides rather than `ilike`: it is the same spelling the
 * rest of the query stack uses (`searchCondition`, `listTags`), and one day
 * it is what an expression index can be built on.
 *
 * ## One statement
 *
 * The three sources are a `union all` with the priority column above, then
 * `distinct on (item_id)` keeps the strongest row per piece, then the summary
 * is joined on. Written as one statement for the same reason `relaxCounts`
 * is: every number and every row then comes from one snapshot, and a search
 * cannot cost more round trips as the vocabulary grows (NFR-2.2). The
 * statement never reads `tag_types` — the *number of dimensions defined* is
 * not in the plan, which is NFR-2.2's actual claim.
 *
 * ## What it is not
 *
 * - **not a no-op on an empty term.** `searchCondition` returns `null` for a
 *   blank search so that clearing the box does not empty the grid; here the
 *   whole result *is* the search, and "everything you own, with a reason each
 *   row matched" is not an answer. Blank means no hits.
 * - **not archived-inclusive.** An archived piece has left the wardrobe
 *   (FR-8.2), including its search results; the archive screen is its own
 *   surface (Task 14).
 * - **not a ranking.** No trigram, no `similarity`, no `tsvector`: a
 *   substring match over one person's thousand pieces is the whole
 *   requirement, and the vocabulary is the user's own words, which stemming
 *   would mangle.
 */
export async function searchItems(
  input: SearchItemsInput,
): Promise<SearchHit[]> {
  const term = input.q.trim();
  if (term === "" || !isUuid(input.userId)) {
    return [];
  }

  const summary = derivedNameColumns(input.userId);
  const pattern = `%${escapeLike(term.toLowerCase())}%`;
  const limit = Math.min(
    Math.max(Math.trunc(input.limit ?? DEFAULT_SEARCH_LIMIT) || 1, 1),
    MAX_PAGE_SIZE,
  );
  const userId = input.userId;

  // Every reference is rendered off the schema (`${items.id}` →
  // `"items"."id"`), so a renamed column cannot leave a stale string behind.
  // No table is aliased: `itemConditions`' subqueries alias their own, and
  // the three branches below each name `items` directly.
  const matches = sql`
    select
      ${items.id} as item_id,
      ${sql.raw(String(PRIORITY.name))} as priority,
      null::text as tag_name,
      null::text as tag_description,
      null::uuid as tag_id
    from ${items}
    where ${items.userId} = ${userId}::uuid
      and ${items.archivedAt} is null
      and lower(${items.name}) like ${pattern} escape '\\'

    union all

    select
      ${itemTags.itemId} as item_id,
      ${sql.raw(String(PRIORITY.tag))} as priority,
      ${tags.name} as tag_name,
      -- Not the description: this row matched on the tag's *name*, and
      -- carrying a description that had nothing to do with it is how a
      -- screen comes to show the wrong reason.
      null::text as tag_description,
      ${tags.id} as tag_id
    from ${itemTags}
    join ${tags}
      on ${tags.id} = ${itemTags.tagId} and ${tags.userId} = ${userId}::uuid
    join ${items}
      on ${items.id} = ${itemTags.itemId}
     and ${items.userId} = ${userId}::uuid
     and ${items.archivedAt} is null
    where lower(${tags.name}) like ${pattern} escape '\\'

    union all

    select
      ${itemTags.itemId} as item_id,
      ${sql.raw(String(PRIORITY.description))} as priority,
      ${tags.name} as tag_name,
      ${tags.description} as tag_description,
      ${tags.id} as tag_id
    from ${itemTags}
    join ${tags}
      on ${tags.id} = ${itemTags.tagId} and ${tags.userId} = ${userId}::uuid
    join ${items}
      on ${items.id} = ${itemTags.itemId}
     and ${items.userId} = ${userId}::uuid
     and ${items.archivedAt} is null
    where lower(${tags.description}) like ${pattern} escape '\\'
  `;

  const result = await db.execute(sql`
    with matched as (${matches}),
    best as (
      -- One row per piece: the strongest reason, and among equally strong
      -- ones the alphabetically first tag. Without that last key a piece
      -- carrying both "linen" and "linen blend" would report whichever tag
      -- the heap happened to offer, which is a test that passes by coin
      -- toss (this project has shipped four of those).
      select distinct on (item_id) item_id, priority, tag_name, tag_description
      from matched
      order by item_id, priority, lower(tag_name), tag_name, tag_id
    )
    select
      ${items.id} as id,
      ${items.name} as name,
      -- Formatted in Postgres, not by the driver: see 'ISO_CREATED_AT'.
      ${ISO_CREATED_AT} as created_at,
      ${items.primaryPhotoId} as primary_photo_id,
      ${photos.status} as status,
      -- FR-2.5's two tags, as the grid's own projection builds them
      -- ('derivedNameColumns'), so a hit draws the tile the grid draws
      -- rather than a second, date-named version of it.
      ${summary.category} as category,
      ${summary.colour} as colour,
      best.priority as priority,
      best.tag_name as tag_name,
      best.tag_description as tag_description
    from best
    join ${items} on ${items.id} = best.item_id
    -- Scoped by owner as well as by id, per CLAUDE.md's one-boundary rule:
    -- 'primary_photo_id' is a plain FK that plan 2 writes from user input.
    left join ${photos}
      on ${photos.id} = ${items.primaryPhotoId}
     and ${photos.userId} = ${userId}::uuid
    order by best.priority, ${items.createdAt} desc, ${items.id} desc
    limit ${limit}
  `);

  return (result.rows as SearchRow[]).map((row) => {
    const field = MATCHED_ON_BY_PRIORITY[row.priority];
    return {
      ...toItemSummary({
        id: row.id,
        name: row.name,
        createdAt: new Date(row.created_at),
        primaryPhotoId: row.primary_photo_id,
        status: row.status,
        category: row.category,
        colour: row.colour,
      }),
      matchedOn:
        field === "name"
          ? { field }
          : field === "tag"
            ? { field, tagName: row.tag_name ?? "" }
            : {
                field,
                tagName: row.tag_name ?? "",
                // Non-null for every row this branch produced — the `like`
                // was on it — so the fallback is a statement that the type
                // is honest rather than a case that happens.
                description: row.tag_description ?? "",
              },
    };
  });
}
