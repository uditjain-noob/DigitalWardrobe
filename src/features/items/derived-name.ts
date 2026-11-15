import { sql, type SQL } from "drizzle-orm";

import { itemTags, items, tags } from "../../db/schema";
import {
  kindDimensionId,
  qualifierDimensionId,
} from "../vocabulary/dimensions";

/**
 * **FR-2.5 — "a name derived from its Category and Colour tags where present
 * (e.g. 'Beige overshirt'), so no item is nameless in a list."**
 *
 * Plan 1 left this as a date: `createItemFromPhoto` writes no name, so almost
 * every piece is unnamed, and until plan 2 there was no vocabulary to derive
 * from. Two halves complete it, and they are in one file because they are one
 * rule:
 *
 * - `derivedName` — the string. Two words, the first capitalised.
 * - `derivedNameColumns` — the two values it is built from, as SQL, for
 *   `ITEM_SUMMARY_COLUMNS` and for the three statements that cannot use the
 *   query builder. **This is the half that must not become a query per
 *   piece**, and it is a correlated subquery in a select list rather than a
 *   second read for exactly that reason.
 *
 * Which dimensions "Category" and "Colour" *are* is a separate question with
 * its own answer: `src/features/vocabulary/dimensions.ts`, which identifies
 * them by what they declare rather than by their shipped names.
 *
 * The derived name is never written to `items.name`. It is a rendering of the
 * piece's current tags, so retagging renames the piece, and a user who types
 * a name takes it back over.
 */

/**
 * `category` and the first `colour` for one piece, as a pair of scalar
 * subqueries correlated on `items.id`.
 *
 * ## One statement, forty pieces
 *
 * Both are in the **select list of the statement that is already reading the
 * page**, so naming forty pieces costs no round trip at all. The alternative
 * shapes were each rejected for a reason worth keeping:
 *
 * - **a read per piece** is the N+1 NFR-2.2 forbids, and it is invisible: it
 *   returns exactly the same names. `tests/features/items/derived-name.test.ts`
 *   counts the statements for one piece and for forty and asserts they are
 *   equal.
 * - **a second read for the whole page** (`where item_id = any($1)`) is one
 *   statement, but it is a second way to read the vocabulary and a second
 *   place "what is this piece called" could be decided from.
 * - **a read per row of the two dimension ids** is the subtler N+1, inside
 *   one statement: it is why `kindDimensionId`/`qualifierDimensionId` are
 *   written against a parameter rather than against `items.user_id` — see
 *   their docblock, and the test that reads `Actual Loops` out of
 *   `EXPLAIN (ANALYZE)`.
 *
 * ## Which tag, when the piece carries several
 *
 * `order by position, lower(name), id limit 1` — the same order
 * `listItemTags` renders a type's tags in, so the name the grid shows is
 * built from the tag the editing screen shows first. Every key earns its
 * place:
 *
 * - **`position`** is the vocabulary's own order, and the only one the user
 *   controls.
 * - **`lower(name)`** decides the ordinary case, because every user-created
 *   tag takes `position` 0 — so a piece tagged "charcoal" and "beige" is a
 *   *"Beige* overshirt", alphabetically, deterministically. It is a total
 *   order rather than a coin toss for a reason the schema guarantees:
 *   `tags` is unique on `(user_id, tag_type_id, lower(name))`, so two tags of
 *   one dimension can never tie here.
 * - **`id`** is therefore unreachable, and is kept only so that this order
 *   stays total if that index ever changes.
 *
 * `item_tags.created_at` — "the colour the user picked first" — reads like
 * the better answer and is not: plan 3's autofill writes a piece's colours in
 * one transaction, where `created_at` is the *transaction* timestamp and
 * identical to the microsecond, so the common case would be decided by the
 * uuid behind it. This project has shipped four tests resolved that way.
 *
 * A one-value dimension holding **two** tags is reachable — Task 2 keeps both
 * pairs when a type is narrowed, rather than deleting a tag the user did not
 * ask to lose — so "the Category" is not unique either, and takes the same
 * pick: the first one the editing screen shows.
 *
 * Scoped on `userId` as well as on the dimension id, per CLAUDE.md's
 * one-boundary rule: `item_tags` can only be written for a tag the account
 * owns, but a projection that reads a name out of the database states whose
 * name it is rather than inheriting it from its callers.
 */
function firstTagName(
  userId: string,
  dimensionId: SQL<string | null>,
): SQL<string | null> {
  return sql<string | null>`(
    select chosen.name
    from ${itemTags} link
    join ${tags} chosen
      on chosen.id = link.tag_id
     and chosen.user_id = ${userId}::uuid
    where link.item_id = ${items.id}
      and chosen.tag_type_id = ${dimensionId}
    order by chosen.position, lower(chosen.name), chosen.id
    limit 1
  )`;
}

export function derivedNameColumns(userId: string): {
  category: SQL<string | null>;
  colour: SQL<string | null>;
} {
  return {
    category: firstTagName(userId, kindDimensionId(userId)),
    colour: firstTagName(userId, qualifierDimensionId(userId)),
  };
}

/**
 * **The strings themselves live in `./name`, and are re-exported here.**
 *
 * `derivedName` and `placeholderName` were defined in this file and in
 * `list.ts` until plan 2 Task 12, which needed them in a *client* component —
 * the editing screen's name field shows the derived name as its placeholder
 * and re-derives it the moment a tag changes. Both of those files import the
 * Drizzle schema, so importing either from a browser bundle would pull `db`,
 * `pg` and every table definition in with it (the same trap
 * `filter-params.ts` documents one level down).
 *
 * So the pure half moved and this half stayed. Nothing else changed: there is
 * still one definition of each, every existing import still resolves, and the
 * two spellings of the kind/qualifier rule are still the pair
 * `tests/features/items/derived-name.test.ts` holds to the same id.
 */
export { derivedName, placeholderName } from "./name";
export type { DerivedNameInput } from "./name";
