// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { CategoryBands } from "../../src/components/CategoryBands";
import { CategoryView } from "../../src/components/CategoryView";
import { ViewSwitch } from "../../src/components/ViewSwitch";
import filters from "../../src/components/filters.module.css";
import wardrobe from "../../src/components/wardrobe.module.css";
import type { ItemSummary } from "../../src/features/items/list";
import type { Band } from "../../src/features/query/bands";
import type { FilterVocabulary } from "../../src/features/query/filter-params";
import { currentUrl, resetRouter, setSearch } from "../helpers/next-navigation";
import { installStylesheets } from "../helpers/styles";

vi.mock("next/navigation", () => import("../helpers/next-navigation"));
/** The band header and the way back are real links, and these tests tap them. */
vi.mock("next/link", () => import("../helpers/next-link"));

const CATEGORY = "11111111-1111-4111-8111-111111111111";
const FABRIC = "33333333-3333-4333-8333-333333333333";
const SEASON = "55555555-5555-4555-8555-555555555555";

const SHIRTS = "aaaaaaaa-0000-4000-8000-000000000001";
const DRESSES = "aaaaaaaa-0000-4000-8000-000000000002";
const LINEN = "bbbbbbbb-0000-4000-8000-000000000001";
const SILK = "bbbbbbbb-0000-4000-8000-000000000002";
const WINTER = "cccccccc-0000-4000-8000-000000000001";

function vocabulary(): FilterVocabulary {
  return {
    types: [
      { id: CATEGORY, name: "Category", hidden: false, appliesToItems: true },
      { id: FABRIC, name: "Fabric", hidden: false, appliesToItems: true },
      { id: SEASON, name: "Season", hidden: false, appliesToItems: true },
    ],
    tags: [
      { id: SHIRTS, tagTypeId: CATEGORY, name: "Shirts" },
      { id: DRESSES, tagTypeId: CATEGORY, name: "Dresses" },
      { id: LINEN, tagTypeId: FABRIC, name: "linen" },
      { id: SILK, tagTypeId: FABRIC, name: "silk" },
      { id: WINTER, tagTypeId: SEASON, name: "winter" },
    ],
  };
}

type BandsPayload = {
  bands: Band[];
  droppedNames: string[];
  dropped: string[];
};

let requested: string[] = [];
let uninstallStyles: (() => void) | null = null;

function someItems(count: number): ItemSummary[] {
  return Array.from({ length: count }, (_, index) => ({
    id: `item-${index}`,
    displayName: `Piece ${index}`,
    thumbnailUrl: `/api/photos/photo-${index}/thumb`,
    createdAt: new Date(Date.UTC(2026, 10, 3, 12, 0, index)).toISOString(),
    processing: false,
    category: "shirt",
    colour: "beige",
  }));
}

function band(
  tagId: string,
  name: string,
  count: number,
  preview: ItemSummary[],
): Band {
  return { tagId, name, count, preview };
}

/**
 * Answers every request these screens make, routed by path: the band deck,
 * the facet counts behind a category's quick filters, and the grid inside it.
 */
function serve(
  options: {
    bands?: Band[];
    droppedNames?: string[];
    facets?: Record<string, number>;
    items?: ItemSummary[];
    total?: number;
  } = {},
): void {
  const bandsBody: BandsPayload = {
    bands: options.bands ?? [],
    droppedNames: options.droppedNames ?? [],
    dropped: [],
  };
  const items = options.items ?? [];
  vi.stubGlobal(
    "fetch",
    vi.fn(async (input: unknown) => {
      const url = String(input);
      requested.push(url);
      const body = url.includes("/api/items/bands")
        ? bandsBody
        : url.includes("/api/items/facets")
          ? { facets: options.facets ?? {}, relax: [], dropped: [] }
          : {
              items,
              nextCursor: null,
              total: options.total ?? items.length,
              dropped: [],
            };
      return new Response(JSON.stringify(body), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    }),
  );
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

/** The band headings, in the order the deck drew them. */
function bandNames(): string[] {
  return Array.from(
    document.querySelectorAll<HTMLElement>(`.${wardrobe.bandName}`),
  ).map((heading) => heading.textContent ?? "");
}

function asked(path: string): URL {
  const found = requested.find((url) => url.includes(path));
  if (found === undefined) {
    throw new Error(`nothing asked for ${path}; asked for ${requested}`);
  }
  return new URL(found, "http://localhost");
}

beforeEach(() => {
  requested = [];
  resetRouter();
  serve();
  uninstallStyles = installStylesheets([
    { path: "src/styles/tokens.css" },
    { path: "src/styles/base.css" },
    { path: "src/components/wardrobe.module.css", classNames: wardrobe },
    { path: "src/components/filters.module.css", classNames: filters },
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

describe("CategoryBands", () => {
  it("renders a band per category with its matching count", async () => {
    serve({
      bands: [
        band(SHIRTS, "Shirts", 23, someItems(6)),
        band(DRESSES, "Dresses", 5, someItems(3)),
      ],
    });
    render(<CategoryBands vocabulary={vocabulary()} />);

    const seeAll = await screen.findByText(/see all 23/i);
    expect(visible(seeAll)).toBe(true);
    // §2.4's band is a name, a matching count and "See all n" — both bands,
    // each with its own number.
    expect(visible(screen.getByText("Shirts"))).toBe(true);
    expect(visible(screen.getByText("Dresses"))).toBe(true);
    expect(visible(screen.getByText(/see all 5/i))).toBe(true);
    // Six previews in the first fan, three in the second.
    expect(screen.getAllByRole("img")).toHaveLength(9);
  });

  it("shows matching counts, not totals, when filtered", async () => {
    // The fixture is built so the three plausible numbers differ: 4 is the
    // band's matching count, 6 is how many pieces its preview carries, and
    // 23 is what the band held before the filter. Only one of them is right,
    // and a component that drew `preview.length` would read as plausible.
    setSearch(`tag=${LINEN}`);
    serve({
      bands: [band(SHIRTS, "Shirts", 4, someItems(6))],
      droppedNames: ["Dresses"],
    });
    render(<CategoryBands vocabulary={vocabulary()} />);

    expect(visible(await screen.findByText(/see all 4/i))).toBe(true);
    expect(screen.queryByText(/see all 6/i)).toBeNull();
    expect(screen.queryByText(/see all 23/i)).toBeNull();

    // And the count is the *filtered* one because the filter went with the
    // request, not because the fixture said 4.
    const bands = asked("/api/items/bands");
    expect(bands.pathname).toBe("/api/items/bands");
    expect(bands.searchParams.getAll("tag")).toEqual([LINEN]);
  });

  it("draws the bands in the order the URL asks for", async () => {
    // §6's "Category band ordering", written by the Sorting sheet
    // (`SortSheet`) and read here. Without this the sheet would be writing a
    // parameter nothing honours — the shape of the two unreachable
    // capabilities this project has already shipped.
    //
    // The payload deliberately arrives in the vocabulary's own order, with
    // the *largest* band last, so "most pieces first" is a different
    // sequence from the one handed in rather than the same one by luck.
    const payload = {
      bands: [
        band(SHIRTS, "Shirts", 5, someItems(1)),
        band(DRESSES, "Dresses", 23, someItems(1)),
      ],
    };

    serve(payload);
    render(<CategoryBands vocabulary={vocabulary()} />);
    await screen.findByText(/see all 5/i);
    expect(bandNames()).toEqual(["Shirts", "Dresses"]);

    cleanup();
    setSearch("bands=count_desc");
    serve(payload);
    render(<CategoryBands vocabulary={vocabulary()} />);
    await screen.findByText(/see all 23/i);
    expect(bandNames()).toEqual(["Dresses", "Shirts"]);

    // The order is not a filter: it must not re-issue the deck's request
    // under a different query, which would restart the list behind it.
    expect(asked("/api/items/bands").searchParams.get("bands")).toBeNull();
  });

  it("names the categories it dropped", async () => {
    // UI design §6: "A dropped category is named — with filters on, a
    // vanished band reads as a bug."
    setSearch(`tag=${LINEN}`);
    serve({
      bands: [band(SHIRTS, "Shirts", 4, someItems(2))],
      droppedNames: ["Tops", "Dresses", "Skirts", "Shoes", "Accessories"],
    });
    render(<CategoryBands vocabulary={vocabulary()} />);

    const sentence = await screen.findByText(
      /Tops, Dresses, Skirts, Shoes and Accessories/,
    );
    expect(visible(sentence)).toBe(true);
    // It says why they are gone, not merely that they are.
    expect(sentence.textContent).toMatch(/nothing/i);
  });

  it("tapping a band header opens that category", async () => {
    serve({ bands: [band(SHIRTS, "Shirts", 23, someItems(2))] });
    render(<CategoryBands vocabulary={vocabulary()} />);

    fireEvent.click(await screen.findByRole("link", { name: /shirts/i }));

    const url = currentUrl();
    expect(url.pathname).toMatch(/category/);
    expect(url.pathname).toBe(`/wardrobe/category/${SHIRTS}`);
  });

  it("the switch moves to Everything without clearing filters", async () => {
    // §2.4: "Segmented switch — Categories ↔ Everything; does not reset
    // active filters."
    setSearch(`tag=${LINEN}&tag=${SILK}`);
    serve({ bands: [band(SHIRTS, "Shirts", 4, someItems(2))] });
    render(
      <ViewSwitch
        categories={<CategoryBands vocabulary={vocabulary()} />}
        everything={<p>The flat grid</p>}
      />,
    );
    await screen.findByText(/see all 4/i);

    fireEvent.click(screen.getByRole("button", { name: /everything/i }));

    // It really moved — without this, a switch that did nothing at all would
    // pass the assertion below, since the filters were in the URL already.
    expect(await screen.findByText("The flat grid")).not.toBeNull();
    expect(screen.queryByText(/see all 4/i)).toBeNull();
    expect(currentUrl().searchParams.getAll("tag")).toHaveLength(2);
    expect(currentUrl().searchParams.getAll("tag")).toEqual([LINEN, SILK]);
  });
});

describe("inside a category", () => {
  it("quick filters are tags those pieces actually carry", async () => {
    // `facetCounts` gives *every* visible tag a key, zeroes included, because
    // a missing key and a zero are different things to draw. So "silk is
    // absent" is a statement about the count, not about the key — a screen
    // that filtered on key presence would show a silk chip that reaches
    // nothing.
    serve({
      facets: { [LINEN]: 6, [SILK]: 0, [WINTER]: 2, [DRESSES]: 3 },
      items: someItems(2),
    });
    render(
      <CategoryView
        tagId={SHIRTS}
        name="Shirts"
        vocabulary={vocabulary()}
      />,
    );

    // "linen 6" is drawn as two spans — `TagChip` keeps the count out of the
    // accessible name's way — so the chip is found by the name it announces.
    const linen = await screen.findByLabelText(/linen, 6 pieces/i);
    expect(visible(linen)).toBe(true);
    expect(visible(screen.getByText("linen"))).toBe(true);
    expect(visible(screen.getByLabelText(/winter, 2 pieces/i))).toBe(true);

    expect(screen.queryByText(/silk/i)).toBeNull();
    // Nor the band's own dimension: inside Shirts, a Dresses chip would
    // *widen* the result to shirts-or-dresses, which is the opposite of what
    // a filter chip means.
    expect(screen.queryByText(/dresses/i)).toBeNull();

    // And the counts are counts *within this category*, which is what makes
    // "those pieces" true.
    expect(asked("/api/items/facets").searchParams.getAll("tag")).toEqual([
      SHIRTS,
    ]);
    expect(asked("/api/items?").searchParams.getAll("tag")).toEqual([SHIRTS]);
  });

  it("offers a named way back", async () => {
    serve({ facets: { [LINEN]: 6 }, items: someItems(1) });
    render(
      <CategoryView
        tagId={SHIRTS}
        name="Shirts"
        vocabulary={vocabulary()}
      />,
    );

    const back = await screen.findByRole("link", { name: /all categories/i });
    expect(visible(back)).toBe(true);
    expect(back.getAttribute("href")).toBe("/wardrobe");

    fireEvent.click(back);
    expect(currentUrl().pathname).toBe("/wardrobe");
  });
});
