import { sql, type SQL } from "drizzle-orm";

import { itemTags, items, tags } from "../../db/schema";
import {
  kindDimensionId,
  qualifierDimensionId,
} from "../vocabulary/dimensions";
import { placeholderName } from "./list";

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
 * The first character in upper case, and **nothing else touched** — "Beige
 * overshirt", not "Beige Overshirt".
 *
 * `Array.from` rather than `phrase[0]`, because indexing a string addresses a
 * UTF-16 code unit rather than a character: for anything outside the BMP that
 * upper-cases a lone surrogate, which is a no-op, and the capital silently
 * does not happen. (It does not corrupt the string — `slice(0, 1)` and
 * `slice(1)` rejoin — which is why the test for it uses a Deseret letter,
 * something with an upper case, rather than an emoji.)
 */
function capitaliseFirst(phrase: string): string {
  const [first, ...rest] = Array.from(phrase);
  return first === undefined ? phrase : first.toUpperCase() + rest.join("");
}

/** A blank tag is not a tag — see `altTextFor`, which says the same. */
function present(value: string | null | undefined): string | null {
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : null;
}

export type DerivedNameInput = {
  /** The kind dimension's value — Category in the shipped vocabulary. */
  category?: string | null;
  /**
   * The qualifier dimension's values — Colour. An array because a
   * several-value dimension is one, and because plan 3's review screen holds
   * the whole list; the projection supplies the one the SQL above chose.
   */
  colours?: readonly (string | null)[] | null;
  /** The last resort, for a piece carrying neither. */
  createdAt: Date;
};

/**
 * What a piece with no name of its own is called (FR-2.5).
 *
 * "Beige overshirt"; "Overshirt" with no colour; "Beige" with no category,
 * because a colour is still something the user owns and a date is not; and
 * `placeholderName`'s date for a piece carrying neither — plan 1's string,
 * unchanged, because plan 2's later tasks assert its prefix and a piece with
 * no tags has nothing else to be called.
 *
 * The words are **lowercased before the first is capitalised**, so a
 * vocabulary typed as "Beige"/"Overshirt" reads the same as one typed in
 * lower case. That is the rule `altTextFor` already applies to the same two
 * tags, and the two have to agree: they are read one after the other, as a
 * tile's label and its photograph's alternative text.
 */
export function derivedName(input: DerivedNameInput): string {
  const category = present(input.category);
  // The first *present* colour, so a blank value cannot shadow a real one.
  const colour =
    (input.colours ?? []).map(present).find((value) => value !== null) ?? null;

  const words = [colour, category]
    .filter((word): word is string => word !== null)
    .map((word) => word.toLowerCase());

  return words.length === 0
    ? placeholderName(input.createdAt)
    : capitaliseFirst(words.join(" "));
}
