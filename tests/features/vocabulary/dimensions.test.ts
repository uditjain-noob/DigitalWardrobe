import { describe, expect, it } from "vitest";

import { landingDimension } from "../../../src/features/vocabulary/dimensions";
import type { TagType } from "../../../src/features/vocabulary/types";

/**
 * **Where a tag invented mid-tagging lands** (FR-5.10, plan 2 Task 12).
 *
 * `kindDimension` and `qualifierDimension` are tested next door, in
 * `tests/features/items/derived-name.test.ts`, against a real vocabulary that
 * has been hidden, re-ruled and reordered — because those two have a *second*
 * spelling as SQL that has to agree. This one has no SQL half, and the thing
 * worth pinning is different: it is the one dimension pick that **cannot** be
 * made from the declarations, and so is matched by name.
 *
 * Why it cannot: in the shipped vocabulary Style and General carry
 * byte-identical rules — several values, items and outfits, autofill may
 * suggest but not invent — so no predicate over `TagTypeRules` separates
 * them. Position cannot either: a dimension the user creates later takes a
 * higher `position` than General and would silently steal the landing place,
 * which is exactly the failure the fallback below is bounded to avoid.
 */

const USER = "99999999-9999-4999-8999-999999999999";

function type(name: string, overrides: Partial<TagType> = {}): TagType {
  return {
    id: `id-${name.toLowerCase()}`,
    userId: USER,
    name,
    description: null,
    builtin: true,
    hidden: false,
    position: 0,
    multiValue: true,
    appliesToItems: true,
    appliesToOutfits: false,
    autofillSuggest: true,
    autofillInvent: false,
    ...overrides,
  };
}

/** The shipped five, in `listTagTypes`' order. */
const SHIPPED: TagType[] = [
  type("Category", { multiValue: false }),
  type("Colour"),
  type("Pattern", { multiValue: false }),
  type("Style", { appliesToOutfits: true }),
  type("General", { appliesToOutfits: true }),
];

describe("landingDimension", () => {
  it("is General in the shipped vocabulary", () => {
    expect(landingDimension(SHIPPED)?.name).toBe("General");
  });

  it("is still General when the user has added dimensions after it", () => {
    /*
     * The case that rules out "the last one in display order" as the whole
     * rule. A dimension somebody invents lands at the end, and an inline tag
     * silently landing in their new Fabric dimension is a default that moved
     * without anybody asking.
     */
    const withFabric = [...SHIPPED, type("Fabric", { position: 9 })];
    expect(landingDimension(withFabric)?.name).toBe("General");
  });

  it("ignores a General that cannot hold a piece's tags", () => {
    // Hidden (FR-5.4) and outfit-only (FR-5.8) are both dimensions no tag on
    // a piece may live in, so neither can be the landing place — a tag
    // created there would be refused by `addItemTag` on the write, or
    // disappear from the screen that created it.
    const hidden = SHIPPED.map((candidate) =>
      candidate.name === "General" ? { ...candidate, hidden: true } : candidate,
    );
    // Named rather than merely "not General", so a function that gave up and
    // returned nothing would not pass for the right reason.
    expect(landingDimension(hidden)?.name).toBe("Style");

    const outfitsOnly = SHIPPED.map((candidate) =>
      candidate.name === "General"
        ? { ...candidate, appliesToItems: false }
        : candidate,
    );
    expect(landingDimension(outfitsOnly)?.name).toBe("Style");
  });

  it("falls back to the last usable dimension when General has been renamed", () => {
    // The user has every right to rename it (NFR-9.3), and the create row
    // names whatever this returns before it is used — so the fallback is a
    // visible default rather than a silent one.
    const renamed = SHIPPED.map((candidate) =>
      candidate.name === "General"
        ? { ...candidate, name: "Notes" }
        : candidate,
    );
    expect(landingDimension(renamed)?.name).toBe("Notes");
  });

  it("is undefined for an account with no dimension a piece can use", () => {
    const none = SHIPPED.map((candidate) => ({
      ...candidate,
      appliesToItems: false,
    }));
    expect(landingDimension(none)).toBeUndefined();
  });

  it("matches the name however it is cased", () => {
    const lower = SHIPPED.map((candidate) =>
      candidate.name === "General"
        ? { ...candidate, name: "general" }
        : candidate,
    );
    expect(landingDimension(lower)?.name).toBe("general");
  });
});
