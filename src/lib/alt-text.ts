/**
 * NFR-8.3's alt-text formula, in one place.
 *
 * "The item's name if set, otherwise its derived name, followed by its
 * Category and Colour tags" — *"Linen shirt, a beige shirt"*.
 *
 * The first two steps of that order are already settled before this function
 * is called: `toItemSummary` puts the user's name into `displayName` when
 * there is one and `derivedName`'s when there is not, so there is one place
 * that decides what a piece is called and this is not a second one
 * (CLAUDE.md). What is left is the tail — and plan 2 Task 5 supplied the
 * tags without changing the signature, which is what plan 1 built it
 * optional for.
 *
 * Task 5 added one rule to the formula: **the tail is dropped when it would
 * only repeat the name**. With FR-2.5 live, most of the wardrobe is *called*
 * "Beige overshirt", built from these very two tags, and appending them
 * produces "Beige overshirt, a beige overshirt" — which is what a screen
 * reader would say for nearly every piece, and which adds nothing to the
 * first two words. It is suppressed only on an exact match of the whole
 * phrase, so a tail that carries a word the name does not keeps its place.
 */

import type { ItemSummary } from "../features/items/list";

/** The two tag types NFR-8.3 names. Both arrive in plan 2. */
export type AltTextTags = {
  category?: string | null;
  colour?: string | null;
};

/** A blank tag is not a tag: an empty value says nothing worth reading out. */
function present(value: string | null | undefined): string | null {
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : null;
}

/**
 * Alt text is read aloud, and "a olive overshirt" is what makes synthetic
 * speech sound like a machine reading a database.
 *
 * Spelling, not phonetics: this says "an hour" wrong and "a unicorn" wrong.
 * A pronunciation dictionary for a two-word phrase built out of the user's
 * own vocabulary would be a lot of machinery to get a handful of garment
 * names right, and getting it wrong in either direction costs the same.
 */
function article(word: string): string {
  return /^[aeiou]/i.test(word) ? "an" : "a";
}

/**
 * The alternative text for an item's photograph.
 *
 * `tags` is optional and every field within it is optional, because plan 1
 * has no tag vocabulary at all: an untagged wardrobe still gets the piece's
 * name, which is the part that carries the most meaning.
 */
export function altTextFor(
  item: Pick<ItemSummary, "displayName">,
  tags?: AltTextTags,
): string {
  const name = item.displayName.trim();
  const category = present(tags?.category)?.toLowerCase() ?? null;
  const colour = present(tags?.colour)?.toLowerCase() ?? null;

  // NFR-8.3's order puts the name first, so a tail identical to it is read
  // twice and says nothing the second time. Compared case-insensitively
  // against the whole phrase: `category` and `colour` are already lowercased
  // and trimmed, and `name` is trimmed.
  const repeatsTheName = (described: string): boolean =>
    described === name.toLowerCase();

  if (category !== null) {
    const described = colour === null ? category : `${colour} ${category}`;
    return repeatsTheName(described)
      ? name
      : `${name}, ${article(described)} ${described}`;
  }
  if (colour !== null) {
    // No category to attach it to, so the colour is stated rather than
    // used as an adjective: "Linen shirt, a beige" is not a sentence.
    return repeatsTheName(colour) ? name : `${name}, in ${colour}`;
  }
  return name;
}
