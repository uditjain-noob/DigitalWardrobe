// @vitest-environment jsdom
import { readFileSync } from "node:fs";
import { resolve } from "node:path";

import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { FilterSheet } from "../../src/components/FilterSheet";
import filters from "../../src/components/filters.module.css";
import type { FilterVocabulary } from "../../src/features/query/filter-params";
import {
  currentUrl,
  navigations,
  resetRouter,
  setSearch,
} from "../helpers/next-navigation";
import { installStylesheets } from "../helpers/styles";

vi.mock("next/navigation", () => import("../helpers/next-navigation"));

/** NFR-8.2, hard-coded rather than imported from the component. */
const MIN = 44;

const CATEGORY = "11111111-1111-4111-8111-111111111111";
const COLOUR = "22222222-2222-4222-8222-222222222222";
const FABRIC = "33333333-3333-4333-8333-333333333333";
const STYLE = "44444444-4444-4444-8444-444444444444";
const GENERAL = "55555555-5555-4555-8555-555555555555";
const OCCASION = "66666666-6666-4666-8666-666666666666";
const MOOD = "77777777-7777-4777-8777-777777777777";

const SHIRT = "aaaaaaaa-0000-4000-8000-000000000001";
const DRESS = "aaaaaaaa-0000-4000-8000-000000000002";
const LINEN = "bbbbbbbb-0000-4000-8000-000000000001";
const COTTON = "bbbbbbbb-0000-4000-8000-000000000002";
const CASUAL = "cccccccc-0000-4000-8000-000000000001";
const WEDDING = "dddddddd-0000-4000-8000-000000000001";
const BREEZY = "eeeeeeee-0000-4000-8000-000000000001";
const GONE = "ffffffff-0000-4000-8000-000000000009";

/**
 * What the server component hands the sheet: `listTagTypes` and `listTags`
 * as they come, flags and all.
 *
 * Two of the seven types must never appear on the sheet — a hidden one
 * (FR-5.4) and an outfit-only one (FR-5.8) — because those are exactly the
 * two `parseFilters` refuses off a URL. A chip the user can tap and whose
 * filter is then silently dropped is worse than no chip.
 */
function vocabulary(): FilterVocabulary {
  return {
    types: [
      { id: CATEGORY, name: "Category", hidden: false, appliesToItems: true },
      { id: COLOUR, name: "Colour", hidden: false, appliesToItems: true },
      { id: FABRIC, name: "Fabric", hidden: false, appliesToItems: true },
      { id: STYLE, name: "Style", hidden: false, appliesToItems: true },
      { id: GENERAL, name: "General", hidden: false, appliesToItems: true },
      { id: OCCASION, name: "Occasion", hidden: true, appliesToItems: true },
      { id: MOOD, name: "Mood", hidden: false, appliesToItems: false },
    ],
    tags: [
      { id: SHIRT, tagTypeId: CATEGORY, name: "shirt" },
      { id: DRESS, tagTypeId: CATEGORY, name: "dress" },
      { id: LINEN, tagTypeId: FABRIC, name: "linen" },
      { id: COTTON, tagTypeId: FABRIC, name: "cotton" },
      { id: CASUAL, tagTypeId: STYLE, name: "casual" },
      { id: WEDDING, tagTypeId: OCCASION, name: "wedding" },
      { id: BREEZY, tagTypeId: MOOD, name: "breezy" },
    ],
  };
}

let requested: string[] = [];
let uninstallStyles: (() => void) | null = null;

/**
 * Answers both calls the sheet makes — the facet counts and the one-row page
 * whose `total` is the footer's number — from one description of the answer.
 */
function serve(
  options: {
    facets?: Record<string, number>;
    total?: number;
    dropped?: string[];
  } = {},
): void {
  const facets = options.facets ?? {};
  const total = options.total ?? 0;
  const dropped = options.dropped ?? [];
  vi.stubGlobal(
    "fetch",
    vi.fn(async (input: unknown) => {
      const url = String(input);
      requested.push(url);
      const body = url.includes("/api/items/facets")
        ? { facets, relax: [], dropped }
        : { items: [], nextCursor: null, total, dropped };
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

function chips(): HTMLElement[] {
  return Array.from(document.querySelectorAll<HTMLElement>("[data-chip]"));
}

/**
 * A navigation the component did not make — a bookmark opened, the back
 * button pressed. Wrapped in `act` because it is a React update originating
 * outside an event handler, which is exactly what the real router does.
 */
function navigateTo(query: string): void {
  act(() => {
    setSearch(query);
  });
}

async function openSheet(): Promise<void> {
  fireEvent.click(await screen.findByRole("button", { name: /^filter/i }));
}

function groupNames(): string[] {
  return Array.from(
    document.querySelectorAll<HTMLElement>("[data-group-name]"),
  ).map((heading) => heading.textContent ?? "");
}

beforeEach(() => {
  requested = [];
  resetRouter();
  serve();
  uninstallStyles = installStylesheets([
    { path: "src/styles/tokens.css" },
    { path: "src/styles/base.css" },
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

describe("FilterSheet", () => {
  it("groups tags by type with a count on each", async () => {
    serve({ facets: { [LINEN]: 4, [COTTON]: 11, [SHIRT]: 7 }, total: 23 });
    render(<FilterSheet vocabulary={vocabulary()} />);
    await openSheet();

    // The type is a heading over its own values, in the order the vocabulary
    // gave them (`listTagTypes` orders by the user's `position`).
    expect(groupNames()).toEqual([
      "Category",
      "Colour",
      "Fabric",
      "Style",
      "General",
    ]);

    const linen = await screen.findByRole("button", {
      name: /^linen, 4 pieces$/i,
    });
    expect(visible(linen)).toBe(true);
    expect(linen.textContent).toContain("linen");
    expect(linen.textContent).toContain("4");

    // The count is the tag's own, not a constant and not the wardrobe's.
    expect(
      screen.getByRole("button", { name: /^cotton, 11 pieces$/i }),
    ).not.toBeNull();
    // A tag with no facet entry is drawn, uncounted, rather than dropped:
    // "no pieces" and "unknown" are different things to say.
    const casual = screen.getByRole("button", { name: /^casual$/i });
    expect(casual.textContent).toBe("casual");

    // The sheet's chip inside the Fabric group, not loose in the sheet.
    const fabric = linen.closest("[data-group]");
    expect(fabric?.querySelector("[data-group-name]")?.textContent).toBe(
      "Fabric",
    );
  });

  it("shows the shipped and the user's own types with no distinction", async () => {
    // FR-5.1 — one mechanism describes everything. The sheet is handed no
    // `builtin` flag at all, which is the strongest form of this: there is
    // nothing for it to branch on.
    render(<FilterSheet vocabulary={vocabulary()} />);
    await openSheet();

    const category = screen.getByText("Category").closest("[data-group]");
    const fabric = screen.getByText("Fabric").closest("[data-group]");
    expect(category).not.toBeNull();
    expect(fabric).not.toBeNull();
    expect(fabric?.getAttribute("class")).toBe(category?.getAttribute("class"));

    const shirt = screen.getByRole("button", { name: /^shirt$/i });
    const linen = screen.getByRole("button", { name: /^linen$/i });
    expect(linen.getAttribute("class")).toBe(shirt.getAttribute("class"));
    // No badge, no "built-in", no lock anywhere on the sheet.
    expect(screen.queryByText(/built-?in/i)).toBeNull();

    /*
     * The three assertions above are true *by construction* — the sheet is
     * handed no `builtin` flag, so there is nothing for it to branch on — and
     * this project has been bitten by assertions that could not fail. What
     * can fail is the construction itself: the moment the flag reaches any of
     * these three files, a branch on it becomes possible and this goes red.
     * `appliesToItems` and `hidden` are the only two flags the sheet gets,
     * and they exist because `parseFilters` enforces them.
     */
    for (const file of [
      "src/components/FilterSheet.tsx",
      "src/components/TagChip.tsx",
      "src/features/query/filter-params.ts",
    ]) {
      const source = readFileSync(resolve(process.cwd(), file), "utf8");
      expect(source, file).not.toMatch(/\bbuiltin\b/i);
    }
  });

  it("states the filter logic on screen", async () => {
    // UI design §6 — FR-7.4's any-of/all-of rule is invisible and guessed
    // wrong, so the sheet says it.
    render(<FilterSheet vocabulary={vocabulary()} />);
    await openSheet();
    const logic = screen.getByText(/within a group to widen/i);
    expect(visible(logic)).toBe(true);
    expect(logic.textContent).toMatch(/across groups to narrow/i);
  });

  it("offers 'not tagged' in every group", async () => {
    // FR-7.5 — "nothing in this dimension" is how the user finds what still
    // needs describing, so it is offered in all five, including the three
    // that ship with no values of their own.
    render(<FilterSheet vocabulary={vocabulary()} />);
    await openSheet();
    expect(screen.getAllByText(/not tagged/i)).toHaveLength(5);
    expect(
      screen.getByRole("button", { name: /not tagged in colour/i }),
    ).not.toBeNull();
  });

  it("counts the result in the footer before applying", async () => {
    serve({ total: 9 });
    render(<FilterSheet vocabulary={vocabulary()} />);
    await openSheet();
    const action = await screen.findByRole("button", {
      name: /show 9 pieces/i,
    });
    expect(visible(action)).toBe(true);

    // And the count is the filtered total, from the route that knows it —
    // asked for one row, because only `total` is wanted.
    const page = requested.find((url) => !url.includes("/facets"));
    expect(page).toContain("limit=1");

    // The primary action dismisses the sheet over the grid it just counted.
    fireEvent.click(action);
    expect(screen.queryByRole("dialog")).toBeNull();
  });

  it("toggling a tag updates the URL, not component state", async () => {
    // FR-7.12. The screen is a function of the URL both ways: a tick writes
    // the URL, and a URL the component never wrote shows as ticked.
    render(<FilterSheet vocabulary={vocabulary()} />);
    await openSheet();

    fireEvent.click(screen.getByRole("button", { name: /^linen$/i }));
    expect(currentUrl().searchParams.getAll("tag")).toContain(LINEN);
    expect(navigations.at(-1)).toContain(`tag=${LINEN}`);
    expect(
      screen.getByRole("button", { name: /^linen$/i }).getAttribute("aria-pressed"),
    ).toBe("true");

    // Arriving at the URL from outside — a bookmark, the back button — is the
    // same state. Nothing in the component wrote this one.
    navigateTo(`tag=${COTTON}`);
    expect(
      screen.getByRole("button", { name: /^cotton$/i }).getAttribute("aria-pressed"),
    ).toBe("true");
    expect(
      screen.getByRole("button", { name: /^linen$/i }).getAttribute("aria-pressed"),
    ).toBe("false");

    // Tapping a ticked chip untick it, by removing it from the URL.
    fireEvent.click(screen.getByRole("button", { name: /^cotton$/i }));
    expect(currentUrl().searchParams.getAll("tag")).toEqual([]);
  });

  it("clear removes every filter", async () => {
    setSearch(`tag=${LINEN}&untagged=${STYLE}&q=linen+shirt&sort=name_asc`);
    render(<FilterSheet vocabulary={vocabulary()} />);
    await openSheet();

    fireEvent.click(screen.getByRole("button", { name: /clear all/i }));
    const after = currentUrl().searchParams;
    expect(after.getAll("tag")).toEqual([]);
    expect(after.getAll("untagged")).toEqual([]);
    // The search term and the sort are not filters and survive (FR-7.8,
    // FR-7.9): clearing the filters must not silently discard what the user
    // typed into the search box.
    expect(after.get("q")).toBe("linen shirt");
    expect(after.get("sort")).toBe("name_asc");
  });

  it("leaves the rest of the URL alone", async () => {
    // §2.4: the Categories/Everything switch "does not reset active filters",
    // and the converse has to hold or every chip tap would throw the view
    // away. Task 11 is what adds that parameter; a builder that enumerated
    // the ones it knows about would break on the day it arrives.
    setSearch("view=categories&q=linen");
    render(<FilterSheet vocabulary={vocabulary()} />);
    await openSheet();

    fireEvent.click(screen.getByRole("button", { name: /^linen$/i }));
    expect(currentUrl().searchParams.get("view")).toBe("categories");
    expect(currentUrl().searchParams.get("q")).toBe("linen");

    fireEvent.click(screen.getByRole("button", { name: /clear all/i }));
    expect(currentUrl().searchParams.get("view")).toBe("categories");
  });

  it("renders active filters as removable chips with one clear", async () => {
    // FR-7.6. Visible without opening the sheet, because a filter you cannot
    // see is a wardrobe that looks wrong.
    setSearch(`tag=${LINEN}&tag=${COTTON}&untagged=${STYLE}`);
    render(<FilterSheet vocabulary={vocabulary()} />);

    const active = await screen.findByRole("list", { name: /active filters/i });
    expect(
      Array.from(
        active.querySelectorAll<HTMLElement>("[data-chip-label]"),
      ).map((row) => row.textContent),
    ).toEqual(["Fabric: linen or cotton", "Style: not tagged"]);

    // One chip, one filter removed — the rest stays.
    fireEvent.click(
      screen.getByRole("button", { name: /remove fabric: linen or cotton/i }),
    );
    expect(currentUrl().searchParams.getAll("tag")).toEqual([]);
    expect(currentUrl().searchParams.getAll("untagged")).toEqual([STYLE]);

    // And one Clear beside them, not one per chip.
    expect(screen.getAllByRole("button", { name: /^clear$/i })).toHaveLength(1);
    fireEvent.click(screen.getByRole("button", { name: /^clear$/i }));
    expect(currentUrl().searchParams.getAll("untagged")).toEqual([]);
    expect(screen.queryByRole("list", { name: /active filters/i })).toBeNull();
  });

  it("omits hidden types", async () => {
    // FR-5.4 and FR-5.8, and the reason both matter here rather than being a
    // tidiness point: `parseFilters` drops a hidden type's tag and an
    // outfit-only type's tag off a URL, so a chip for either one would apply
    // a filter that is then thrown away — a screen that silently disagrees
    // with the tap that made it.
    render(<FilterSheet vocabulary={vocabulary()} />);
    await openSheet();
    expect(screen.queryByText("Occasion")).toBeNull();
    expect(screen.queryByText("wedding")).toBeNull();
    expect(screen.queryByText("Mood")).toBeNull();
    expect(screen.queryByText("breezy")).toBeNull();
    expect(groupNames()).not.toContain("Occasion");
    expect(groupNames()).not.toContain("Mood");
  });

  it("says a filter was removed when the link names a tag that is gone", async () => {
    /*
     * Review Focus 3, reaching the screen. `parseFilters` returns the ids it
     * could not apply and every filtering route passes them on; if the client
     * ignores them, a bookmarked "Fabric = linen" whose tag was deleted shows
     * the whole wardrobe under no chip at all — indistinguishable from a
     * filter that simply matched more than expected.
     *
     * The copy names no tag, because a deleted tag has no name left (see
     * `parse-filters.ts`), and it must not print the id either: a uuid is not
     * plain language (NFR-5.8).
     */
    setSearch(`tag=${GONE}&tag=${LINEN}`);
    serve({ total: 4, dropped: [GONE] });
    render(<FilterSheet vocabulary={vocabulary()} />);

    const notice = await screen.findByText(/filter was removed/i);
    expect(visible(notice)).toBe(true);
    expect(notice.textContent).not.toContain(GONE);
    // The part of the link that still works is still applied.
    const active = await screen.findByRole("list", { name: /active filters/i });
    expect(active.textContent).toContain("Fabric: linen");
  });

  it("says nothing about removed filters when nothing was removed", async () => {
    // The other half of the one above: a notice that is always there says
    // nothing. This is the assertion that makes the previous test
    // discriminate between reading `dropped` and hard-coding the sentence.
    setSearch(`tag=${LINEN}`);
    serve({ total: 4, dropped: [] });
    render(<FilterSheet vocabulary={vocabulary()} />);
    await screen.findByRole("list", { name: /active filters/i });
    expect(screen.queryByText(/filter was removed/i)).toBeNull();
  });

  it("every tappable chip has at least 44px of hit area", async () => {
    // NFR-8.2. Chips are drawn ~28px tall by design and must stay that way,
    // so the guarantee is `HitArea`'s overlay rather than a bigger chip.
    setSearch(`tag=${LINEN}&untagged=${STYLE}`);
    render(<FilterSheet vocabulary={vocabulary()} />);
    await openSheet();

    expect(chips().length).toBeGreaterThan(5);
    for (const chip of chips()) {
      const target = chip.querySelector<HTMLElement>("[data-hit-target]");
      expect(target, chip.textContent ?? "").not.toBeNull();
      const style = getComputedStyle(target as HTMLElement);
      expect(parseFloat(style.minWidth)).toBeGreaterThanOrEqual(MIN);
      expect(parseFloat(style.minHeight)).toBeGreaterThanOrEqual(MIN);
    }
  });

  it("asks for counts only when it has something to count", async () => {
    // The default wardrobe open — no filters, sheet shut — must not pay for
    // a facet sweep and a count nobody is looking at. `useItems` is already
    // fetching the grid beside it.
    render(<FilterSheet vocabulary={vocabulary()} />);
    expect(await screen.findByRole("button", { name: /^filter$/i })).not.toBeNull();
    expect(requested).toEqual([]);

    // Filters on, sheet shut: the button carries a live count (§2.4), so one
    // `count(*)` is earning its place — but not the facet sweep, which is two
    // aggregates nobody is looking at until the sheet opens.
    navigateTo(`tag=${LINEN}`);
    expect(
      await screen.findByRole("button", { name: /filter, 0 pieces/i }),
    ).not.toBeNull();
    expect(requested.filter((url) => url.includes("/facets"))).toEqual([]);
    expect(requested.filter((url) => url.includes("limit=1"))).toHaveLength(1);

    // Opening it pays for them, once.
    await openSheet();
    await screen.findByRole("button", { name: /show 0 pieces/i });
    expect(requested.filter((url) => url.includes("/facets"))).toHaveLength(1);
  });

  it("invents no colour of its own", () => {
    // Every colour is a theme token, so the sheet is right in all four
    // palettes by construction rather than by inspection (NFR-3.7).
    const css = readFileSync(
      resolve(process.cwd(), "src/components/filters.module.css"),
      "utf8",
    ).replace(/\/\*[\s\S]*?\*\//g, "");
    expect(css).not.toMatch(/#[0-9a-f]{3,8}\b/i);
    expect(css).not.toMatch(/\brgba?\(/i);
    expect(css).not.toMatch(/\bhsla?\(/i);
  });
});
