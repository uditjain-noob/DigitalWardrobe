// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { ItemGrid } from "../../src/components/ItemGrid";
import wardrobe from "../../src/components/wardrobe.module.css";
import type { ItemSummary } from "../../src/features/items/list";
import { PALETTE_NAMES, THEMES } from "../../src/styles/themes";
import { installStylesheets, rgb } from "../helpers/styles";

type ItemsPage = {
  items: ItemSummary[];
  nextCursor: string | null;
  total: number;
};

let requested: string[] = [];
let uninstallStyles: (() => void) | null = null;

/**
 * Queues the responses `/api/items` will give, in order. An `Error` in the
 * queue is a fetch that rejects — a dropped connection, which is the failure
 * NFR-5.8's screen is written for.
 */
function serve(...responses: (ItemsPage | Error)[]): void {
  const queue = [...responses];
  vi.stubGlobal(
    "fetch",
    vi.fn(async (input: unknown) => {
      requested.push(String(input));
      const next = queue.shift();
      if (next === undefined) throw new Error("unexpected extra fetch");
      if (next instanceof Error) throw next;
      return new Response(JSON.stringify(next), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    }),
  );
}

function someItems(count: number, from = 0): ItemSummary[] {
  return Array.from({ length: count }, (_, index) => ({
    id: `item-${from + index}`,
    displayName: `Piece ${from + index}`,
    thumbnailUrl: `/api/photos/photo-${from + index}/thumb`,
    createdAt: new Date(Date.UTC(2026, 10, 3, 12, 0, index)).toISOString(),
    processing: false,
    category: null,
    colour: null,
  }));
}

function page(
  items: ItemSummary[],
  total = items.length,
  nextCursor: string | null = null,
): ItemsPage {
  return { items, nextCursor, total };
}

/** Really visible, not merely present — the stylesheets are in the document. */
function visible(element: HTMLElement): boolean {
  for (
    let node: HTMLElement | null = element;
    node !== null;
    node = node.parentElement
  ) {
    if (node.hidden) return false;
    const style = getComputedStyle(node);
    if (style.display === "none" || style.visibility === "hidden") return false;
  }
  return true;
}

function plateOf(tile: HTMLElement): HTMLElement {
  const plate = tile.querySelector<HTMLElement>("[data-plate]");
  if (!plate) throw new Error("no plate inside the tile");
  return plate;
}

beforeEach(() => {
  requested = [];
  // The real stylesheets, so geometry and colour are read from the cascade.
  uninstallStyles = installStylesheets([
    { path: "src/styles/tokens.css" },
    { path: "src/components/wardrobe.module.css", classNames: wardrobe },
  ]);
  document.documentElement.dataset.theme = "tissue";
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  uninstallStyles?.();
  uninstallStyles = null;
  delete document.documentElement.dataset.theme;
});

describe("ItemGrid", () => {
  it("renders a tile per item", async () => {
    serve(page(someItems(3)));
    render(<ItemGrid />);
    expect(await screen.findAllByRole("img")).toHaveLength(3);
  });

  it("gives each photograph the alt text NFR-8.3 specifies", async () => {
    // The formula itself is `altTextFor`'s spec; what is asserted here is
    // that the tile *supplies the tags*, which is the half plan 1 could not
    // wire up and which no assertion on the pure function can catch.
    const items = someItems(2);
    items[0] = { ...items[0], category: "shirt", colour: "beige" };
    // The ordinary case since FR-2.5: the piece is called by its tags, so
    // the tail would only repeat the name and is dropped.
    items[1] = {
      ...items[1],
      displayName: "Beige overshirt",
      category: "overshirt",
      colour: "beige",
    };
    serve(page(items));
    render(<ItemGrid />);

    const photographs = await screen.findAllByRole("img");
    expect(photographs[0].getAttribute("alt")).toBe("Piece 0, a beige shirt");
    expect(photographs[1].getAttribute("alt")).toBe("Beige overshirt");
  });

  it("shows the item count", async () => {
    // FR-7.7. The wardrobe's size, not the page's — 14 pieces behind a page
    // of three.
    serve(page(someItems(3), 14, "cursor-1"));
    render(<ItemGrid />);
    const count = await screen.findByText(/14 pieces/i);
    expect(visible(count)).toBe(true);
  });

  it("shows a processing indicator on a pending item", async () => {
    // FR-4.8. A pending photo has no thumbnail yet — the worker has not
    // written one — so the tile has to say so rather than show a hole.
    const items = someItems(2);
    items[1] = { ...items[1], processing: true, thumbnailUrl: null };
    serve(page(items));
    render(<ItemGrid />);
    const pending = await screen.findByLabelText(/still processing/i);
    expect(visible(pending)).toBe(true);
    expect(screen.queryAllByLabelText(/still processing/i)).toHaveLength(1);
  });

  it("loads the next page when loadMore is called", async () => {
    serve(
      page(someItems(2), 3, "cursor-1"),
      page(someItems(1, 2), 3, null),
    );
    render(<ItemGrid />);

    // The affordance is counted, per the design system's counted actions.
    const more = await screen.findByRole("button", { name: /show 1 more/i });
    fireEvent.click(more);

    expect(await screen.findByText("Piece 2")).toBeTruthy();
    expect(await screen.findAllByRole("img")).toHaveLength(3);
    // The second request continues from the first page's cursor rather than
    // restarting the list.
    expect(requested).toHaveLength(2);
    expect(requested[0]).not.toContain("cursor=");
    expect(requested[1]).toContain("cursor=cursor-1");
    // Nothing left to ask for, so nothing offers to.
    expect(screen.queryByRole("button", { name: /show \d+ more/i })).toBeNull();
  });

  it("renders tiles at a fixed 3:4 ratio so lazy images reserve space", async () => {
    // NFR-2.6. The ratio is on the plate, which is the box the image fills:
    // that is what holds the row's height open before a lazy image arrives,
    // and the caption below it is extra.
    serve(page(someItems(3)));
    render(<ItemGrid />);
    const tiles = await screen.findAllByTestId("tile");
    expect(tiles).toHaveLength(3);
    for (const tile of tiles) {
      expect(getComputedStyle(plateOf(tile)).aspectRatio).toBe("3 / 4");
    }
  });

  // Plan 1 shows opaque photos, so this ground is invisible today. It is
  // asserted now so plan 3 can drop transparent cutouts onto it without
  // touching the grid (FR-4.1 as amended).
  it("gives every tile plate the theme's cutout ground", async () => {
    serve(page(someItems(2)));
    render(<ItemGrid />);
    const tiles = await screen.findAllByTestId("tile");

    // Asserted across all four palettes, which is what separates "reads the
    // theme token" from "happens to be the same grey as Tissue's".
    for (const palette of PALETTE_NAMES) {
      document.documentElement.dataset.theme = palette;
      for (const tile of tiles) {
        expect(getComputedStyle(plateOf(tile)).backgroundColor).toBe(
          rgb(THEMES[palette].cut),
        );
      }
    }
  });

  // the empty state is an instruction, not a blank — UI design doc, Accounts group
  it("empty wardrobe invites the first photo and says tagging can wait", async () => {
    serve(page([], 0));
    render(<ItemGrid />);
    expect(visible(await screen.findByText(/nothing in here yet/i))).toBe(true);
    expect(visible(await screen.findByText(/tag it later, or never/i))).toBe(
      true,
    );
    expect(
      visible(await screen.findByRole("link", { name: /take a photograph/i })),
    ).toBe(true);
    // No count line: there is nothing to count, and "0 pieces" is not an
    // invitation.
    expect(screen.queryByText(/\bpieces\b/i)).toBeNull();
  });

  it("shows a plain-language message and a retry on fetch failure", async () => {
    // NFR-5.8: what failed, and what the user can do. No raw error, no
    // apology.
    serve(new TypeError("Failed to fetch"), page(someItems(2), 2));
    render(<ItemGrid />);

    const message = await screen.findByText(/could not reach your wardrobe/i);
    expect(visible(message)).toBe(true);
    expect(message.textContent).not.toMatch(/failed to fetch/i);

    const retry = await screen.findByRole("button", { name: /try again/i });
    expect(visible(retry)).toBe(true);

    // And it really retries.
    fireEvent.click(retry);
    expect(await screen.findAllByRole("img")).toHaveLength(2);
    expect(screen.queryByText(/could not reach your wardrobe/i)).toBeNull();
    expect(requested).toHaveLength(2);
  });
});
