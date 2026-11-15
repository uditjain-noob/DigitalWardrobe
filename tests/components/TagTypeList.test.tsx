// @vitest-environment jsdom
import { cleanup, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { TagTypeList } from "../../src/components/TagTypeList";
import type { TagType } from "../../src/features/vocabulary/types";

/**
 * FR-5.3's reordering, and FR-5.4's hidden group, at the Your-tags screen.
 *
 * The reason this has tests of its own: `reorderTagTypes` takes the account's
 * **whole** list and refuses a partial one, hidden dimensions included — they
 * come back when unhidden and would otherwise carry stale positions. A list
 * component that posted only the rows it was drawing would therefore produce
 * a refusal rather than a reorder, and the refusal looks exactly like a
 * button that does nothing.
 *
 * `@testing-library/jest-dom` is not installed, so these are plain Vitest
 * assertions over `textContent` and attributes.
 */

const refresh = vi.fn();
vi.mock("next/navigation", () => ({
  useRouter: () => ({ push: vi.fn(), refresh }),
}));

function type(
  name: string,
  position: number,
  overrides: Partial<TagType> = {},
): TagType & { tagCount: number } {
  return {
    id: `0000000${position}-0000-4000-8000-00000000000${position}`,
    userId: "44444444-4444-4444-8444-444444444444",
    name,
    description: null,
    builtin: false,
    hidden: false,
    position,
    multiValue: true,
    appliesToItems: true,
    appliesToOutfits: false,
    autofillSuggest: true,
    autofillInvent: false,
    tagCount: position,
    ...overrides,
  };
}

/**
 * Four dimensions with a hidden one **in the middle of the stored order**,
 * which is the case that separates a correct reorder from a plausible one: a
 * visible row moving down past it must trade places with the next *visible*
 * row, not with the hidden one the reader cannot see.
 */
const CATEGORY = type("Category", 0, { builtin: true, multiValue: false });
const PATTERN = type("Pattern", 1, { builtin: true, hidden: true });
const FABRIC = type("Fabric", 2);
const SEASON = type("Season", 3);
const ALL = [CATEGORY, PATTERN, FABRIC, SEASON];

function postedOrder(): string[] {
  const [, init] = (fetch as unknown as ReturnType<typeof vi.fn>).mock
    .calls[0] as [string, RequestInit];
  return JSON.parse(init.body as string).orderedIds as string[];
}

beforeEach(() => {
  refresh.mockReset();
  vi.stubGlobal(
    "fetch",
    vi.fn(async () => new Response(null, { status: 204 })),
  );
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

describe("TagTypeList", () => {
  it("lists every dimension with its count, and the hidden ones apart", () => {
    render(<TagTypeList types={ALL} />);
    const rows = Array.from(
      document.querySelectorAll<HTMLAnchorElement>("a[href^='/vocabulary/']"),
    );
    expect(rows.map((row) => row.getAttribute("href"))).toEqual([
      `/vocabulary/${CATEGORY.id}`,
      `/vocabulary/${FABRIC.id}`,
      `/vocabulary/${SEASON.id}`,
      // Last, under its own heading, rather than interleaved at position 1.
      `/vocabulary/${PATTERN.id}`,
    ]);
    expect(screen.getByText("Hidden")).not.toBeNull();
    // FR-5.15: the count and the provenance, said rather than inferred.
    expect(rows[0].textContent).toContain("0 tags");
    expect(rows[0].textContent).toContain("built in");
    expect(rows[0].textContent).toContain("one value");
    expect(rows[1].textContent).toContain("2 tags");
    expect(rows[1].textContent).toContain("yours");
    // FR-5.4: a hidden dimension still holds everything it held.
    expect(rows[3].textContent).toContain("1 tag");
  });

  it("posts the whole list, hidden dimensions included", async () => {
    render(<TagTypeList types={ALL} />);
    screen.getByRole("button", { name: /move season up/i }).click();
    await Promise.resolve();

    // All four ids, because `reorderTagTypes` refuses a partial order — and
    // Pattern keeps its index, so unhiding it later does not find it adrift.
    expect(postedOrder()).toEqual([
      CATEGORY.id,
      PATTERN.id,
      SEASON.id,
      FABRIC.id,
    ]);
    expect(
      (fetch as unknown as ReturnType<typeof vi.fn>).mock.calls[0][0],
    ).toBe("/api/vocabulary/types/order");
  });

  it("swaps with the nearest row the reader can see, not the hidden one", async () => {
    render(<TagTypeList types={ALL} />);
    // Category is first, Pattern is hidden and second, Fabric is the next
    // row on screen. Moving Category down must land it after Fabric; a swap
    // with its literal neighbour would move it past Pattern and change
    // nothing visible at all.
    screen.getByRole("button", { name: /move category down/i }).click();
    await Promise.resolve();
    expect(postedOrder()).toEqual([
      FABRIC.id,
      PATTERN.id,
      CATEGORY.id,
      SEASON.id,
    ]);
  });

  it("offers no move that would do nothing", () => {
    render(<TagTypeList types={ALL} />);
    const disabled = (name: RegExp) =>
      (screen.getByRole("button", { name }) as HTMLButtonElement).disabled;
    // Each group's own ends, not the whole list's: Pattern is alone in the
    // hidden group, so it has nowhere to go in either direction.
    expect(disabled(/move category up/i)).toBe(true);
    expect(disabled(/move category down/i)).toBe(false);
    expect(disabled(/move season down/i)).toBe(true);
    expect(disabled(/move pattern up/i)).toBe(true);
    expect(disabled(/move pattern down/i)).toBe(true);
  });

  it("says when an order did not save, rather than appearing to have moved", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => new Response(null, { status: 404 })),
    );
    render(<TagTypeList types={ALL} />);
    screen.getByRole("button", { name: /move season up/i }).click();
    // `findByText` rather than a microtask or two: the refusal path awaits
    // the fetch, then the `catch`, then sets state, and counting those is
    // how a test comes to assert on a render that has not happened yet.
    expect(await screen.findByText(/did not save/i)).not.toBeNull();
    // The rows are drawn from the server's list, so they have not moved —
    // and nothing was refreshed to make it look as though they had.
    expect(refresh).not.toHaveBeenCalled();
  });
});
