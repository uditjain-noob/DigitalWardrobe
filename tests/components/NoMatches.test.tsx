// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { NoMatches } from "../../src/components/NoMatches";
import wardrobe from "../../src/components/wardrobe.module.css";
import type { FilterVocabulary } from "../../src/features/query/filter-params";
import type { TagFilter } from "../../src/features/query/filters";
import { currentUrl, resetRouter, setSearch } from "../helpers/next-navigation";
import { installStylesheets } from "../helpers/styles";

vi.mock("next/navigation", () => import("../helpers/next-navigation"));

const FABRIC = "33333333-3333-4333-8333-333333333333";
const SEASON = "55555555-5555-4555-8555-555555555555";

const SILK = "bbbbbbbb-0000-4000-8000-000000000002";
const WINTER = "cccccccc-0000-4000-8000-000000000001";

function vocabulary(): FilterVocabulary {
  return {
    types: [
      { id: FABRIC, name: "Fabric", hidden: false, appliesToItems: true },
      { id: SEASON, name: "Season", hidden: false, appliesToItems: true },
    ],
    tags: [
      { id: SILK, tagTypeId: FABRIC, name: "silk" },
      { id: WINTER, tagTypeId: SEASON, name: "winter" },
    ],
  };
}

const SILK_FILTER: TagFilter = { tagTypeId: FABRIC, tagIds: [SILK] };
const WINTER_FILTER: TagFilter = { tagTypeId: SEASON, tagIds: [WINTER] };

let requested: string[] = [];
let uninstallStyles: (() => void) | null = null;

/**
 * `GET /api/items/facets`, which is where the price of each way out comes
 * from (`relaxCounts`). The route renames the entry's `dropped` field to
 * `filter`, because in a payload that already carries the URL ids it could
 * not apply, two unrelated `dropped` keys is how a client renders the wrong
 * one.
 */
function serve(
  relax: Array<{ filter: TagFilter; count: number }>,
  dropped: string[] = [],
): void {
  vi.stubGlobal(
    "fetch",
    vi.fn(async (input: unknown) => {
      requested.push(String(input));
      return new Response(JSON.stringify({ facets: {}, relax, dropped }), {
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

beforeEach(() => {
  requested = [];
  resetRouter();
  // Two filters, and nothing carries both: the screen FR-7.7 is written for.
  setSearch(`tag=${SILK}&tag=${WINTER}`);
  serve([
    { filter: SILK_FILTER, count: 2 },
    { filter: WINTER_FILTER, count: 4 },
  ]);
  uninstallStyles = installStylesheets([
    { path: "src/styles/tokens.css" },
    { path: "src/styles/base.css" },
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

describe("NoMatches", () => {
  it("says what you do own", async () => {
    render(<NoMatches vocabulary={vocabulary()} dropped={[]} />);

    // The best way out is dropping winter, which leaves four silk pieces —
    // not the two the other offer is worth, and not a total of anything.
    const owned = await screen.findByText(/4 silk pieces/i);
    expect(visible(owned)).toBe(true);
    expect(screen.queryByText(/2 silk pieces/i)).toBeNull();
    expect(owned.textContent).toMatch(/winter/i);
  });

  it("prices dropping each filter", async () => {
    render(<NoMatches vocabulary={vocabulary()} dropped={[]} />);

    const winter = await screen.findByRole("button", { name: /without winter/i });
    expect(visible(winter)).toBe(true);
    expect(winter.textContent).toMatch(/4 pieces/);

    // Every applied filter is priced, not only the best one.
    const silk = screen.getByRole("button", { name: /without silk/i });
    expect(silk.textContent).toMatch(/2 pieces/);
  });

  it("dropping a filter from here applies it", async () => {
    render(<NoMatches vocabulary={vocabulary()} dropped={[]} />);

    fireEvent.click(await screen.findByRole("button", { name: /without winter/i }));

    // The offer the user took, and only that one: silk is still applied.
    expect(currentUrl().searchParams.getAll("tag")).toEqual([SILK]);
  });

  it("offers clear all last", async () => {
    render(<NoMatches vocabulary={vocabulary()} dropped={[]} />);
    await screen.findByRole("button", { name: /without winter/i });

    const buttons = screen.getAllByRole("button");
    expect(buttons).toHaveLength(3);
    // Each priced way out first, the blunt one last — an empty result is a
    // dead end without the offers, and clearing everything throws away a
    // filter set the user may have wanted most of.
    expect(buttons[0].textContent).toMatch(/without winter/i);
    expect(buttons[1].textContent).toMatch(/without silk/i);
    const clear = buttons[2];
    expect(clear.textContent).toMatch(/clear all/i);
    // A counted action, per §2.4.
    expect(clear.textContent).toMatch(/2/);

    fireEvent.click(clear);
    expect(currentUrl().searchParams.getAll("tag")).toEqual([]);
  });
});
