/**
 * **What a piece is called, as pure functions** (FR-2.5).
 *
 * The derivation and nothing else: no database, no schema, no Drizzle. That
 * is the whole reason this module exists, and it is the same split
 * `filter-params.ts` makes one level down — plan 2 Task 12's editing screen
 * is a client component whose name field shows the derived name as its
 * placeholder and has to re-derive it the moment a tag changes, and importing
 * it from `derived-name.ts` or `list.ts` would put `db`, `pg` and the whole
 * Drizzle schema into the browser bundle.
 *
 * So the two halves sit either side of this line:
 *
 * | | |
 * |---|---|
 * | here | `derivedName` and `placeholderName` — the strings, from values already in hand |
 * | `derived-name.ts` | `derivedNameColumns`, the same rule as SQL for the statements that draw a tile |
 *
 * Both of those files re-export what used to live in them, so every existing
 * import still resolves and there is still exactly one definition of each.
 */

import { longDateUtc } from "../../shared/date";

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

/**
 * The placeholder name an unnamed item is shown under (FR-2.5).
 *
 * The common case, not the edge case: `createItemFromPhoto` writes no name,
 * so every item is unnamed until the user types one. FR-2.5's real derivation
 * is "Beige overshirt" — Colour plus Category — and neither tag existed until
 * plan 2 Task 5, which added `derivedName` in front of this and kept this
 * shape as its **last resort, for a piece carrying no tags at all**. The
 * prefix is therefore load-bearing across plans: plan 2's own later tasks
 * assert `/^Piece added/`.
 *
 * Formatted in UTC so the string is the same wherever it is rendered, and
 * so a test can assert it. The cost is that an upload just after midnight in
 * a positive offset reads as the previous day; plan 2's derivation is what
 * removes that, and it is not worth a timezone preference on the account to
 * fix a placeholder.
 */
/**
 * The date itself is `longDateUtc` (`src/shared/date.ts`) since plan 4 Task
 * 1, which needed the same long date for an unnamed *outfit* (FR-9.4). The
 * formatter was private to this file and is now shared rather than spelled
 * twice: the two placeholders are read on the same screens, and two
 * `Intl.DateTimeFormat`s with the same four options is how one of them
 * eventually gets a fifth. The string this returns is byte-identical to
 * before.
 */
export function placeholderName(createdAt: Date): string {
  return `Piece added ${longDateUtc(createdAt)}`;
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
