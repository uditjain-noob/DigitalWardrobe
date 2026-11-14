import { describe, expect, it } from "vitest";

import { altTextFor } from "../../src/lib/alt-text";

describe("altTextFor", () => {
  // NFR-8.3: "the item's name if set, otherwise its derived name, followed
  // by its Category and Colour tags — 'Linen shirt, a beige shirt'".
  it("uses the name when set", () => {
    expect(altTextFor({ displayName: "Linen shirt" })).toBe("Linen shirt");
  });

  it("falls back to the derived name", () => {
    // The first two steps of NFR-8.3's order are already decided before this
    // function sees the item: `listItems` puts the user's name in
    // `displayName` when there is one and the derived name when there is
    // not. This asserts the derived name is carried through unaltered —
    // neither prefixed nor re-derived here, which would be the second
    // implementation of a rule that already has one.
    expect(altTextFor({ displayName: "Piece added 3 November 2026" })).toBe(
      "Piece added 3 November 2026",
    );
    expect(
      altTextFor({ displayName: "Beige overshirt" }, { category: "Shirt" }),
    ).toBe("Beige overshirt, a shirt");
  });

  it("appends category and colour when present", () => {
    // Plan 2 supplies the tags; the shape is fixed now so that plan adds
    // data rather than changing a signature.
    expect(
      altTextFor(
        { displayName: "Linen shirt" },
        { category: "Shirt", colour: "beige" },
      ),
    ).toBe("Linen shirt, a beige shirt");
  });

  it("says only what it has", () => {
    const item = { displayName: "Linen shirt" };
    expect(altTextFor(item, {})).toBe("Linen shirt");
    expect(altTextFor(item, { colour: "beige" })).toBe("Linen shirt, in beige");
    expect(altTextFor(item, { category: "Shirt" })).toBe(
      "Linen shirt, a shirt",
    );
    // A tag the user cleared is not a tag.
    expect(altTextFor(item, { category: null, colour: "  " })).toBe(
      "Linen shirt",
    );
  });

  it("does not read a derived name out twice", () => {
    // Plan 2 Task 5 made the common case the derived one: a piece with no
    // name of its own is *called* "Beige overshirt", built from the very
    // tags this function appends. Appending them anyway is "Beige overshirt,
    // a beige overshirt" — which is what a screen reader would say for most
    // of the wardrobe, and which says nothing the first two words did not.
    //
    // Suppressed only on an exact match of the whole phrase, so the two
    // cases above — where the tail adds a word the name does not have — are
    // untouched.
    expect(
      altTextFor(
        { displayName: "Beige overshirt" },
        { category: "overshirt", colour: "beige" },
      ),
    ).toBe("Beige overshirt");
    expect(
      altTextFor({ displayName: "Overshirt" }, { category: "overshirt" }),
    ).toBe("Overshirt");
    // The colour-only derivation, which takes the other branch.
    expect(altTextFor({ displayName: "Beige" }, { colour: "beige" })).toBe(
      "Beige",
    );
    // A user-set name that happens to read like the tags is the same case:
    // there is nothing to add either way.
    expect(
      altTextFor(
        { displayName: "  Beige Overshirt " },
        { category: "Overshirt", colour: "Beige" },
      ),
    ).toBe("Beige Overshirt");
  });

  it("agrees the article with the word that follows it", () => {
    // Alt text is read aloud; "a olive overshirt" is what makes synthetic
    // speech sound like a machine reading a database.
    expect(
      altTextFor(
        { displayName: "Field jacket" },
        { category: "Overshirt", colour: "olive" },
      ),
    ).toBe("Field jacket, an olive overshirt");
    expect(
      altTextFor({ displayName: "Field jacket" }, { category: "Overshirt" }),
    ).toBe("Field jacket, an overshirt");
  });
});
