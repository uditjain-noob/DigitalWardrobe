import type { FilterVocabulary } from "../query/filter-params";

import { listTagTypes } from "./tag-types";
import { listTags } from "./tags";

/**
 * The vocabulary the filter surfaces draw themselves from (FR-7.3, FR-7.4).
 *
 * **Read on the server and handed down as a prop.** The sheet needs names,
 * grouping and the user's own order, and `GET /api/items/facets` answers with
 * `Record<tagId, number>` — counts, no names, no grouping — so the facets
 * payload cannot draw the sheet by itself. The alternative, a
 * `/api/vocabulary` route, is forbidden: `listTagTypes` and `listTags` are
 * the one way the vocabulary is read (CLAUDE.md), and plan 3's autofill
 * builds its bounded slice on the same two. This is not a second way to read
 * it; it is the one projection of those two that a client component may see.
 *
 * Both flags travel with the types, and `indexVocabulary` applies them:
 * `hidden` (FR-5.4) and `appliesToItems` (FR-5.8) are exactly the two
 * `parseFilters` enforces on an id arriving off a URL, so the sheet offers
 * precisely what the server will accept. `listTagTypes` already excludes
 * hidden types; `appliesToItems` it does not filter, which is why the flag is
 * sent rather than assumed.
 *
 * Two statements, both bounded by `MAX_TAG_TYPES_PER_ACCOUNT` and
 * `MAX_TAGS_PER_ACCOUNT` (NFR-7.3), issued together.
 *
 * It lives here rather than in `(app)/wardrobe/page.tsx`, where plan 2 Task
 * 10 first wrote it, because Task 11's category screen needs the same
 * projection: two copies of "what a client component may know about the
 * vocabulary" is how one of them comes to leak a field the other does not.
 */
export async function filterVocabulary(
  userId: string,
): Promise<FilterVocabulary> {
  const [types, tags] = await Promise.all([
    listTagTypes({ userId }),
    listTags({ userId }),
  ]);
  return {
    // Projected down to what the filter surfaces may use rather than passed
    // whole: a client component's props are serialised into the HTML, and
    // `builtin` in particular must not be there for anything to branch on
    // (FR-5.1, NFR-9.3).
    types: types.map((type) => ({
      id: type.id,
      name: type.name,
      hidden: type.hidden,
      appliesToItems: type.appliesToItems,
    })),
    tags: tags.map((tag) => ({
      id: tag.id,
      tagTypeId: tag.tagTypeId,
      name: tag.name,
    })),
  };
}
