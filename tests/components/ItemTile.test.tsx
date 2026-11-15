// @vitest-environment jsdom
import { cleanup, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";

import { ItemTile } from "../../src/components/ItemTile";
import type { ItemSummary } from "../../src/features/items/list";

/**
 * **A tile opens its piece** (FR-7.10).
 *
 * This file exists because for sixteen tasks it did not: the tile drew a
 * photograph and a name and carried no link, no href and no click handler, so
 * the detail screen built in plan 2 Task 12 would have been a screen with no
 * way in. That is the third time this project has shipped a capability
 * nothing could reach — `/add` was reachable only from the empty wardrobe,
 * and FR-5.3's reorder had a route and no caller — and the user found the
 * first of those by using the app rather than by reading the code.
 *
 * So the link is pinned here rather than left to the grid's own tests: the
 * assertion that fails when somebody simplifies the anchor away.
 */

const ITEM = "eeeeeeee-0000-4000-8000-000000000001";

function summary(overrides: Partial<ItemSummary> = {}): ItemSummary {
  return {
    id: ITEM,
    displayName: "Beige shirt",
    thumbnailUrl: `/api/photos/photo-1/thumb`,
    createdAt: new Date(Date.UTC(2026, 10, 3, 9, 30)).toISOString(),
    processing: false,
    category: "shirt",
    colour: "beige",
    ...overrides,
  };
}

afterEach(cleanup);

describe("ItemTile", () => {
  it("is a link to the piece", () => {
    render(<ItemTile item={summary()} />);
    // Named by the piece, not by the word "open": a grid of forty tiles reads
    // as forty identical links otherwise (NFR-8.3's reasoning).
    const link = screen.getByRole("link", { name: /beige shirt/i });
    expect(link.getAttribute("href")).toBe(`/items/${ITEM}`);
  });

  it("wraps the photograph as well as the name", () => {
    render(<ItemTile item={summary()} />);
    const link = screen.getByRole("link", { name: /beige shirt/i });
    // The thumbnail is the thing the thumb lands on, so a link around the
    // caption alone would be a 300x400 target reduced to one line of text.
    const photo = screen.getByAltText(/beige shirt/i);
    expect(link.contains(photo)).toBe(true);
    // Both halves, because either one alone is satisfied by a link around the
    // other: the caption is also where a reader's eye and a keyboard's focus
    // ring land, so it is inside the same anchor rather than beside it.
    expect(link.contains(screen.getByText("Beige shirt"))).toBe(true);
  });

  it("still opens a piece whose photograph has not been rendered yet", () => {
    // FR-4.8. A pending piece has no thumbnail, and it is exactly the piece
    // the user most wants to open — to see whether it arrived.
    render(<ItemTile item={summary({ processing: true, thumbnailUrl: null })} />);
    const link = screen.getByRole("link", { name: /beige shirt/i });
    expect(link.getAttribute("href")).toBe(`/items/${ITEM}`);
  });
});
