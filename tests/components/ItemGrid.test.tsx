// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { ItemGrid } from "../../src/components/ItemGrid";
import wardrobe from "../../src/components/wardrobe.module.css";
import type { ItemSummary } from "../../src/features/items/list";
import type { FilterVocabulary } from "../../src/features/query/filter-params";
import { PALETTE_NAMES, THEMES } from "../../src/styles/themes";
import { resetRouter, setSearch } from "../helpers/next-navigation";
import { installStylesheets, rgb } from "../helpers/styles";

/**
 * The grid reads the filter set off the URL since plan 2 Task 10 — a sheet
 * that writes filters into the URL and a grid that ignores it is a tap that
 * changes nothing on screen.
 */
vi.mock("next/navigation", () => import("../helpers/next-navigation"));

const LINEN = "bbbbbbbb-0000-4000-8000-000000000001";
const FABRIC = "33333333-3333-4333-8333-333333333333";
const STYLE = "44444444-4444-4444-8444-444444444444";

/**
 * The grid takes the vocabulary since plan 2 Task 11, for the one state that
 * has to name a filter: nothing-matches prices dropping each one. No test in
 * this file reaches that state — every filtered fixture here matches
 * something — so this is the prop's real shape and nothing more.
 */
const vocabulary: FilterVocabulary = {
  types: [
    { id: FABRIC, name: "Fabric", hidden: false, appliesToItems: true },
    { id: STYLE, name: "Style", hidden: false, appliesToItems: true },
  ],
  tags: [{ id: LINEN, tagTypeId: FABRIC, name: "linen" }],
};

type ItemsPage = {
  items: ItemSummary[];
  nextCursor: string | null;
  total: number;
  /** The URL ids the server could not apply (Review Focus 3). */
  dropped?: string[];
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
  resetRouter();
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
    render(<ItemGrid vocabulary={vocabulary} />);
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
    render(<ItemGrid vocabulary={vocabulary} />);

    const photographs = await screen.findAllByRole("img");
    expect(photographs[0].getAttribute("alt")).toBe("Piece 0, a beige shirt");
    expect(photographs[1].getAttribute("alt")).toBe("Beige overshirt");
  });

  it("shows the item count", async () => {
    // FR-7.7. The wardrobe's size, not the page's — 14 pieces behind a page
    // of three.
    serve(page(someItems(3), 14, "cursor-1"));
    render(<ItemGrid vocabulary={vocabulary} />);
    const count = await screen.findByText(/14 pieces/i);
    expect(visible(count)).toBe(true);
  });

  it("shows a processing indicator on a pending item", async () => {
    // FR-4.8. A pending photo has no thumbnail yet — the worker has not
    // written one — so the tile has to say so rather than show a hole.
    const items = someItems(2);
    items[1] = { ...items[1], processing: true, thumbnailUrl: null };
    serve(page(items));
    render(<ItemGrid vocabulary={vocabulary} />);
    const pending = await screen.findByLabelText(/still processing/i);
    expect(visible(pending)).toBe(true);
    expect(screen.queryAllByLabelText(/still processing/i)).toHaveLength(1);
  });

  it("loads the next page when loadMore is called", async () => {
    serve(
      page(someItems(2), 3, "cursor-1"),
      page(someItems(1, 2), 3, null),
    );
    render(<ItemGrid vocabulary={vocabulary} />);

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
    render(<ItemGrid vocabulary={vocabulary} />);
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
    render(<ItemGrid vocabulary={vocabulary} />);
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
    render(<ItemGrid vocabulary={vocabulary} />);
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
    render(<ItemGrid vocabulary={vocabulary} />);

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

/**
 * Plan 2 Task 10's scope extension. Everything above is the unfiltered grid;
 * these are the ones that would have let a filter sheet ship over a grid that
 * ignored it.
 */
describe("the grid under a filter set", () => {
  it("forwards the URL's filters, sort and search to the route", async () => {
    setSearch(`tag=${LINEN}&untagged=${STYLE}&sort=name_asc&q=linen+shirt`);
    serve(page(someItems(1), 1));
    render(<ItemGrid vocabulary={vocabulary} />);
    await screen.findAllByRole("img");

    expect(requested).toHaveLength(1);
    const asked = new URL(requested[0], "http://localhost");
    expect(asked.pathname).toBe("/api/items");
    expect(asked.searchParams.getAll("tag")).toEqual([LINEN]);
    expect(asked.searchParams.getAll("untagged")).toEqual([STYLE]);
    expect(asked.searchParams.get("sort")).toBe("name_asc");
    expect(asked.searchParams.get("q")).toBe("linen shirt");
    // The first page carries no cursor, and `limit` is the route's own
    // default — the grid does not have an opinion about the page size.
    expect(asked.searchParams.get("cursor")).toBeNull();
    expect(asked.searchParams.get("limit")).toBeNull();
  });

  it("restarts the list when the filters change", async () => {
    // A cursor is only meaningful under the filter set that issued it, so a
    // filter change cannot continue from one: it would page through a list
    // that no longer exists.
    serve(page(someItems(2), 2, "cursor-1"), page(someItems(1, 9), 1));
    render(<ItemGrid vocabulary={vocabulary} />);
    await screen.findByText("Piece 0");

    act(() => {
      setSearch(`tag=${LINEN}`);
    });
    expect(await screen.findByText("Piece 9")).toBeTruthy();

    // Replaced, not appended — and the count is the matching one.
    expect(screen.queryByText("Piece 0")).toBeNull();
    expect(await screen.findAllByRole("img")).toHaveLength(1);
    expect(screen.getByText(/^1 piece,/)).toBeTruthy();

    expect(requested).toHaveLength(2);
    const second = new URL(requested[1], "http://localhost");
    expect(second.searchParams.getAll("tag")).toEqual([LINEN]);
    expect(second.searchParams.get("cursor")).toBeNull();
  });

  it("names the order the grid is actually in", async () => {
    // FR-7.9. This line said "newest first" unconditionally while nothing
    // could change the sort; Task 10 made `sort` reachable from the URL, so
    // the label is now a sentence the screen can be caught lying in. (Task
    // 14 ships the control that sets it.)
    setSearch("sort=name_asc");
    serve(page(someItems(2), 2));
    render(<ItemGrid vocabulary={vocabulary} />);
    expect((await screen.findByText(/2 pieces/)).textContent).toBe(
      "2 pieces, by name, A to Z",
    );
  });

  it("falls back to the order the server would have used", async () => {
    // `parseFilters` answers an unrecognised sort with `newest`, silently,
    // and the line has to say the order the wardrobe is *in* rather than the
    // one the URL asked for.
    setSearch("sort=sideways");
    serve(page(someItems(2), 2));
    render(<ItemGrid vocabulary={vocabulary} />);
    expect((await screen.findByText(/2 pieces/)).textContent).toBe(
      "2 pieces, newest first",
    );
  });

  it("prices the way out when a filter really matched nothing", async () => {
    // FR-7.7's nothing-matches screen, not the empty wardrobe: there is a
    // filter on, the server applied it, and it reached nothing. The second
    // response is the facets request `NoMatches` makes for its prices.
    setSearch(`tag=${LINEN}`);
    serve(page([], 0), page([], 0));
    render(<ItemGrid vocabulary={vocabulary} />);

    expect(await screen.findByText(/nothing matches/i)).toBeTruthy();
    expect(screen.queryByText(/nothing in here yet/i)).toBeNull();
  });

  it("an empty result under a filter that was dropped is an empty wardrobe", async () => {
    // The bookmark FR-7.12 makes possible and Review Focus 3 answers: the
    // link still names a tag, the tag is gone, so the server filtered
    // nothing at all. "Nothing matches your filters" would be a lie about
    // the cause, and the only thing that separates the two screens is
    // `dropped` — which is why `useItems` returns it again.
    setSearch(`tag=${LINEN}`);
    serve({ items: [], nextCursor: null, total: 0, dropped: [LINEN] });
    render(<ItemGrid vocabulary={vocabulary} />);

    expect(await screen.findByText(/nothing in here yet/i)).toBeTruthy();
    expect(screen.queryByText(/nothing matches/i)).toBeNull();
  });

  it("does not refetch when something else in the URL changes", async () => {
    // Only the four parameters the route reads restart the list. A `cursor`
    // left in the URL by a link, or anything a later screen hangs off it,
    // must not throw the grid away and fetch it again.
    serve(page(someItems(2), 2));
    render(<ItemGrid vocabulary={vocabulary} />);
    await screen.findByText("Piece 0");

    act(() => {
      setSearch("cursor=cursor-9&opened=1");
    });
    expect(requested).toHaveLength(1);
  });

  it("ignores a page the previous filter set asked for", async () => {
    /*
     * The race this exists for: the unfiltered first page is slow, the user
     * ticks a filter, the filtered page comes back first, and then the
     * unfiltered one lands on top of it — a grid showing the whole wardrobe
     * under an active filter chip. The generation counter is what makes that
     * impossible, and nothing about it is visible when it breaks.
     */
    const pending: Array<(body: ItemsPage) => void> = [];
    vi.stubGlobal(
      "fetch",
      vi.fn((input: unknown) => {
        requested.push(String(input));
        return new Promise<Response>((resolve) => {
          pending.push((body) =>
            resolve(
              new Response(JSON.stringify(body), {
                status: 200,
                headers: { "content-type": "application/json" },
              }),
            ),
          );
        });
      }),
    );

    render(<ItemGrid vocabulary={vocabulary} />);
    await screen.findByText(/opening your wardrobe/i);

    act(() => {
      setSearch(`tag=${LINEN}`);
    });
    expect(requested).toHaveLength(2);

    // The filtered answer arrives first.
    await act(async () => {
      pending[1](page(someItems(1, 9), 1));
    });
    expect(await screen.findByText("Piece 9")).toBeTruthy();

    // Then the abandoned unfiltered one, with a whole wardrobe in it.
    await act(async () => {
      pending[0](page(someItems(2), 2, "cursor-1"));
    });
    expect(screen.queryByText("Piece 0")).toBeNull();
    expect(screen.getByText(/^1 piece,/)).toBeTruthy();
    expect(screen.queryByRole("button", { name: /show \d+ more/i })).toBeNull();
  });

  it("continues the filtered list, not the unfiltered one, on show more", async () => {
    setSearch(`tag=${LINEN}`);
    serve(
      page(someItems(2), 3, "cursor-1"),
      page(someItems(1, 2), 3, null),
    );
    render(<ItemGrid vocabulary={vocabulary} />);
    fireEvent.click(await screen.findByRole("button", { name: /show 1 more/i }));
    await screen.findByText("Piece 2");

    const second = new URL(requested[1], "http://localhost");
    expect(second.searchParams.getAll("tag")).toEqual([LINEN]);
    expect(second.searchParams.get("cursor")).toBe("cursor-1");
  });
});
