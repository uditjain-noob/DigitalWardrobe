// @vitest-environment jsdom
import { cleanup, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { WardrobeScreen } from "../../src/app/(app)/wardrobe/screen";
import type { FilterVocabulary } from "../../src/features/query/filter-params";
import { resetRouter } from "../helpers/next-navigation";

vi.mock("next/navigation", () => import("../helpers/next-navigation"));

/**
 * **Can you get to it by tapping?**
 *
 * The bottom tabs are Wardrobe, Add and You (UI design §2.4), and none of
 * Search, Sorting or the Archive is one of them. This project has already
 * shipped two capabilities nothing linked to — `/add`, reachable only from the
 * *empty* wardrobe, which the user found by using the app, and FR-5.3's
 * reorder, which had a route and no caller — so each of the three screens this
 * task adds gets an assertion that something on the wardrobe leads to it.
 *
 * A screen with no way in is not built.
 */

const CATEGORY = "11111111-1111-4111-8111-111111111111";

function vocabulary(): FilterVocabulary {
  return {
    types: [
      { id: CATEGORY, name: "Category", hidden: false, appliesToItems: true },
    ],
    tags: [{ id: "aaaaaaaa-0000-4000-8000-000000000001", tagTypeId: CATEGORY, name: "shirt" }],
  };
}

beforeEach(() => {
  resetRouter();
  // The deck and the counts both fetch on mount; neither is what this file is
  // about, so both are answered emptily.
  vi.stubGlobal(
    "fetch",
    vi.fn(
      async () =>
        new Response(
          JSON.stringify({
            items: [],
            bands: [],
            droppedNames: [],
            dropped: [],
            nextCursor: null,
            total: 0,
            facets: {},
            relax: [],
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        ),
    ),
  );
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

function linkTo(href: string): HTMLAnchorElement | null {
  return document.querySelector<HTMLAnchorElement>(`a[href='${href}']`);
}

describe("getting to this task's screens by tapping", () => {
  it("the wardrobe bar reaches search", () => {
    render(<WardrobeScreen vocabulary={vocabulary()} />);
    const link = linkTo("/search");
    expect(link).not.toBeNull();
    // Named, not an unlabelled glyph: NFR-8.4 wants every control labelled
    // for a screen reader.
    expect(screen.getByRole("link", { name: /search/i })).not.toBeNull();
  });

  it("the wardrobe bar reaches sorting", () => {
    render(<WardrobeScreen vocabulary={vocabulary()} />);
    // The sheet itself is `SortSheet`'s own test; what is asserted here is
    // that the wardrobe mounts the control at all.
    expect(screen.getByRole("button", { name: /^sort/i })).not.toBeNull();
  });

  it("the wardrobe reaches the archive", () => {
    render(<WardrobeScreen vocabulary={vocabulary()} />);
    expect(linkTo("/archived")).not.toBeNull();
    expect(screen.getByRole("link", { name: /archived/i })).not.toBeNull();
  });

  it("still carries the filter button every wardrobe state has", () => {
    // §2.4, and a guard on this task's own change: the three controls were
    // added *into* that bar, so the one that was already there has to
    // survive it.
    render(<WardrobeScreen vocabulary={vocabulary()} />);
    expect(screen.getByRole("button", { name: /^filter/i })).not.toBeNull();
    expect(
      screen.getByRole("group", { name: /how to show your wardrobe/i }),
    ).not.toBeNull();
  });
});
