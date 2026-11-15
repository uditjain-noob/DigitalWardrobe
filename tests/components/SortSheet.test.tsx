// @vitest-environment jsdom
import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
} from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { SortSheet } from "../../src/components/SortSheet";
import filters from "../../src/components/filters.module.css";
import {
  currentUrl,
  resetRouter,
  setSearch,
} from "../helpers/next-navigation";
import { installStylesheets } from "../helpers/styles";

vi.mock("next/navigation", () => import("../helpers/next-navigation"));

/**
 * The Sorting screen (FR-7.9, UI design §3's "Sorting — pieces and
 * categories").
 *
 * Two things are being pinned here beyond "the control exists":
 *
 * - **exactly one ordering is marked.** A sheet that marks none and a sheet
 *   that marks all of them are both screens the user cannot read, and both
 *   would pass a test that only counted the options.
 * - **a sort does not clobber the filters.** The sort is one parameter in a
 *   URL that also carries the filter set (`08ae168` fixed the converse), so
 *   the assertion is on the whole query string rather than on `sort` alone.
 */

let uninstallStyles: (() => void) | null = null;

beforeEach(() => {
  resetRouter();
  uninstallStyles = installStylesheets([
    { path: "src/styles/tokens.css" },
    { path: "src/styles/base.css" },
    { path: "src/components/filters.module.css", classNames: filters },
  ]);
  document.documentElement.dataset.theme = "tissue";
});

afterEach(() => {
  cleanup();
  uninstallStyles?.();
  uninstallStyles = null;
  delete document.documentElement.dataset.theme;
});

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

function openSheet(): void {
  fireEvent.click(screen.getByRole("button", { name: /^sort/i }));
}

function optionsOf(groupName: RegExp): HTMLElement[] {
  const group = screen.getByRole("radiogroup", { name: groupName });
  return Array.from(group.querySelectorAll<HTMLElement>("[role='radio']"));
}

function checked(groupName: RegExp): string[] {
  return optionsOf(groupName)
    .filter((option) => option.getAttribute("aria-checked") === "true")
    .map((option) => option.textContent ?? "");
}

describe("SortSheet", () => {
  it("offers four piece orderings and marks the active one", () => {
    // The URL names one of the four, so the one marked is a fact about the
    // URL rather than about the component's own state.
    setSearch("sort=name_desc");
    render(<SortSheet />);
    openSheet();

    const pieces = optionsOf(/pieces/i);
    // FR-7.9 — date added and name, each in both directions.
    expect(pieces.map((option) => option.textContent)).toEqual([
      "newest first",
      "oldest first",
      "by name, A to Z",
      "by name, Z to A",
    ]);
    for (const option of pieces) expect(visible(option)).toBe(true);

    // Exactly one. A component marking none, or marking all of them, fails
    // here rather than passing a count.
    expect(checked(/pieces/i)).toEqual(["by name, Z to A"]);
  });

  it("marks the default ordering when the URL names none", () => {
    // `parseFilters` falls back to `newest` for a missing *or* unrecognised
    // sort, so the sheet has to agree with the order the server actually
    // used — otherwise the screen is in an order no control is showing.
    render(<SortSheet />);
    openSheet();
    expect(checked(/pieces/i)).toEqual(["newest first"]);

    cleanup();
    setSearch("sort=not-a-sort");
    render(<SortSheet />);
    openSheet();
    expect(checked(/pieces/i)).toEqual(["newest first"]);
  });

  it("offers category ordering separately", () => {
    render(<SortSheet />);
    openSheet();

    // §6's "Category band ordering": the deck's own order is a separate
    // decision from the order pieces are in, so it is a separate group.
    const bands = optionsOf(/categories/i);
    expect(bands.map((option) => option.textContent)).toEqual([
      "my own order",
      "most pieces first",
    ]);
    expect(screen.getByText(/most pieces first/i)).not.toBeNull();
    expect(checked(/categories/i)).toEqual(["my own order"]);

    navigateTo("bands=count_desc");
    expect(checked(/categories/i)).toEqual(["most pieces first"]);
    // And it is not the piece ordering in disguise.
    expect(checked(/pieces/i)).toEqual(["newest first"]);
  });

  it("applying a sort puts it in the URL", () => {
    render(<SortSheet />);
    openSheet();
    fireEvent.click(screen.getByRole("radio", { name: "by name, A to Z" }));

    const url = currentUrl();
    expect(url.searchParams.get("sort")).toBe("name_asc");
    // Applied, not merely announced: the sheet reads the URL back, so the
    // mark moves because the URL moved.
    expect(checked(/pieces/i)).toEqual(["by name, A to Z"]);
  });

  it("applying a category ordering puts it in the URL under its own name", () => {
    render(<SortSheet />);
    openSheet();
    fireEvent.click(screen.getByRole("radio", { name: "most pieces first" }));

    const url = currentUrl();
    expect(url.searchParams.get("bands")).toBe("count_desc");
    // The two orderings are separate parameters. One control writing the
    // other's would make the band deck re-order when a piece sort changed.
    expect(url.searchParams.get("sort")).toBeNull();
  });

  it("the default ordering leaves no trace in the URL", () => {
    setSearch("sort=oldest&bands=count_desc");
    render(<SortSheet />);
    openSheet();
    fireEvent.click(screen.getByRole("radio", { name: "newest first" }));
    fireEvent.click(screen.getByRole("radio", { name: "my own order" }));

    // "As it comes" is the absence of the parameter, as `view` is: a link to
    // the wardrobe should not carry a value that means the default.
    expect(currentUrl().search).toBe("");
  });

  it("keeps the filters a sort is applied over", () => {
    // The whole reason this reuses `filter-params`' builders: `sort` lives
    // in the same query string as the filter set and the view, and a control
    // that rebuilt the string by hand is how a sort comes to clear the
    // filters (the converse of what `08ae168` fixed).
    setSearch(
      "tag=11111111-1111-4111-8111-111111111111&tag=22222222-2222-4222-8222-222222222222&untagged=33333333-3333-4333-8333-333333333333&view=all&q=linen",
    );
    render(<SortSheet />);
    openSheet();
    fireEvent.click(screen.getByRole("radio", { name: "by name, A to Z" }));

    const params = currentUrl().searchParams;
    expect(params.getAll("tag")).toEqual([
      "11111111-1111-4111-8111-111111111111",
      "22222222-2222-4222-8222-222222222222",
    ]);
    expect(params.getAll("untagged")).toEqual([
      "33333333-3333-4333-8333-333333333333",
    ]);
    expect(params.get("view")).toBe("all");
    expect(params.get("q")).toBe("linen");
    expect(params.get("sort")).toBe("name_asc");
  });

  it("says which order it is in before it is opened", () => {
    // The button is the only thing on screen when the sheet is shut, and
    // §2.5 wants a control to say what it is about rather than just name a
    // surface.
    setSearch("sort=oldest");
    render(<SortSheet />);
    const button = screen.getByRole("button", { name: /^sort/i });
    expect(button.getAttribute("aria-label")).toBe("Sort, oldest first");
    expect(button.getAttribute("aria-expanded")).toBe("false");
    // And nothing of the sheet is in the document until it is opened.
    expect(screen.queryByRole("radiogroup")).toBeNull();
  });

  it("closes without changing anything", () => {
    setSearch("sort=oldest");
    render(<SortSheet />);
    openSheet();
    fireEvent.click(screen.getByRole("button", { name: /close/i }));
    expect(screen.queryByRole("radiogroup")).toBeNull();
    expect(currentUrl().searchParams.get("sort")).toBe("oldest");
  });
});
