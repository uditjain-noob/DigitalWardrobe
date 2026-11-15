// @vitest-environment jsdom
import { readFileSync } from "node:fs";
import { resolve } from "node:path";

import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { SearchHits } from "../../src/components/SearchHits";
import rows from "../../src/components/rows.module.css";
import type { SearchHit } from "../../src/features/query/search";
import {
  currentUrl,
  resetRouter,
  setSearch,
} from "../helpers/next-navigation";
import { installStylesheets } from "../helpers/styles";

vi.mock("next/navigation", () => import("../helpers/next-navigation"));

/**
 * The Search screen (FR-7.8) — and specifically the UI design's own addition
 * to it: *"Search says why each row matched — a description match otherwise
 * looks like a bug."*
 *
 * The fixture is built so the three reasons are genuinely different rather
 * than three spellings of one, which is what makes the "says why" assertions
 * able to fail: the same term reaches `linenShirt` by its name, `plainTshirt`
 * by a tag called *linen*, and `cottonKurta` only through the description the
 * user wrote for a tag called *breathable*. That last row is the whole point
 * of the feature — nothing about the piece contains the word.
 *
 * It mirrors `tests/features/query/search.test.ts`'s own fixture, down to the
 * tag names, so the screen is being tested against the shape the engine
 * really answers with.
 */

const HITS: Record<string, SearchHit> = {
  byName: {
    id: "aaaaaaaa-0000-4000-8000-000000000001",
    displayName: "Linen shirt",
    thumbnailUrl: "/api/photos/p1/thumb",
    createdAt: "2026-11-01T10:00:00.000Z",
    processing: false,
    category: "shirt",
    colour: "beige",
    matchedOn: { field: "name" },
  },
  byTag: {
    id: "aaaaaaaa-0000-4000-8000-000000000002",
    displayName: "Beige t-shirt",
    thumbnailUrl: "/api/photos/p2/thumb",
    createdAt: "2026-10-01T10:00:00.000Z",
    processing: false,
    category: "t-shirt",
    colour: "beige",
    matchedOn: { field: "tag", tagName: "linen" },
  },
  byDescription: {
    id: "aaaaaaaa-0000-4000-8000-000000000003",
    displayName: "Cotton kurta",
    thumbnailUrl: null,
    createdAt: "2026-09-01T10:00:00.000Z",
    processing: true,
    category: "kurta",
    colour: null,
    matchedOn: {
      field: "description",
      tagName: "breathable",
      description: "Loose weave, cooler than linen in July.",
    },
  },
  uncategorised: {
    id: "aaaaaaaa-0000-4000-8000-000000000004",
    displayName: "Silk scarf",
    thumbnailUrl: "/api/photos/p4/thumb",
    createdAt: "2026-08-01T10:00:00.000Z",
    processing: false,
    category: null,
    colour: "ivory",
    matchedOn: { field: "tag", tagName: "linen blend" },
  },
};

let requested: string[] = [];
let uninstallStyles: (() => void) | null = null;

/** Answers `GET /api/search` with these hits, whatever the term. */
function serve(hits: SearchHit[], options: { status?: number } = {}): void {
  vi.stubGlobal(
    "fetch",
    vi.fn(async (input: unknown) => {
      requested.push(String(input));
      const status = options.status ?? 200;
      return new Response(status === 200 ? JSON.stringify({ hits }) : "", {
        status,
        headers: { "content-type": "application/json" },
      });
    }),
  );
}

/**
 * Long enough for the box's debounce to have fired if it was going to.
 *
 * Only the *negative* assertions need it — "typing nothing asks for nothing"
 * is a claim about a request that never happens, and `findBy*` cannot wait
 * for an absence.
 */
function settle(): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, 250));
}

function typeInBox(term: string): void {
  // `fireEvent.change`, never `.value = …` + an `input` event: React dedupes
  // the latter against the value it already believes is there, so the box
  // would stay empty and the assertion would be measuring nothing.
  fireEvent.change(screen.getByRole("searchbox"), { target: { value: term } });
}

function hitRows(): HTMLElement[] {
  return Array.from(document.querySelectorAll<HTMLElement>("[data-hit]"));
}

function rowFor(name: string): HTMLElement {
  const row = hitRows().find((candidate) =>
    (candidate.querySelector("[data-hit-name]")?.textContent ?? "").includes(
      name,
    ),
  );
  expect(row, `no hit row for ${name}`).not.toBeUndefined();
  return row as HTMLElement;
}

function textOf(row: HTMLElement, selector: string): string {
  return row.querySelector(selector)?.textContent ?? "";
}

/**
 * Waits for the rows rather than for a piece of text, because a hit's name
 * carries a `<mark>` around the term — and `getByText` reads an element's
 * *direct* text children only, so `findByText("Linen shirt")` would never
 * resolve against `<mark>Linen</mark> shirt`.
 */
async function waitForHits(count: number): Promise<void> {
  await waitFor(() => {
    expect(hitRows()).toHaveLength(count);
  });
}

beforeEach(() => {
  requested = [];
  resetRouter();
  serve([]);
  uninstallStyles = installStylesheets([
    { path: "src/styles/tokens.css" },
    { path: "src/styles/base.css" },
    { path: "src/components/rows.module.css", classNames: rows },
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

describe("SearchHits", () => {
  it("says why each row matched", async () => {
    serve([HITS.byName, HITS.byTag, HITS.byDescription]);
    render(<SearchHits />);
    typeInBox("linen");
    await waitForHits(3);

    // Three rows, three different reasons. A screen that labelled every row
    // the same way, or labelled none, fails all three of these.
    expect(textOf(rowFor("Linen shirt"), "[data-reason]")).toBe("name");
    expect(textOf(rowFor("Beige t-shirt"), "[data-reason]")).toBe(
      "tagged linen",
    );
    expect(textOf(rowFor("Cotton kurta"), "[data-reason]")).toContain(
      "description of breathable",
    );
  });

  it("marks the term in the name it matched", async () => {
    serve([HITS.byName]);
    render(<SearchHits />);
    typeInBox("linen");
    await waitForHits(1);

    // Case-insensitively, as the engine matches: the piece is "Linen shirt"
    // and the term was typed in lower case.
    const marks = Array.from(
      rowFor("Linen shirt").querySelectorAll("[data-hit-name] mark"),
    );
    expect(marks.map((mark) => mark.textContent)).toEqual(["Linen"]);
  });

  it("shows the description that matched, with the term marked", async () => {
    serve([HITS.byDescription]);
    render(<SearchHits />);
    typeInBox("linen");
    await waitForHits(1);

    const row = rowFor("Cotton kurta");
    expect(textOf(row, "[data-reason]")).toContain("description of breathable");
    // The sentence itself, not just the tag's name: a row whose piece,
    // tags and name contain nothing of the term is a mystery without it.
    expect(textOf(row, "[data-matched-description]")).toContain(
      "cooler than linen in July",
    );
    const marks = Array.from(
      row.querySelectorAll("[data-matched-description] mark"),
    );
    expect(marks.map((mark) => mark.textContent)).toEqual(["linen"]);
  });

  it("shows each hit's category", async () => {
    serve([HITS.byName, HITS.byTag, HITS.uncategorised]);
    render(<SearchHits />);
    typeInBox("linen");
    await waitForHits(3);

    // The category is the row's own, not a constant: three rows, three
    // answers, and the third is the honest one for a piece with none.
    expect(textOf(rowFor("Linen shirt"), "[data-hit-category]")).toBe("shirt");
    expect(textOf(rowFor("Beige t-shirt"), "[data-hit-category]")).toBe(
      "t-shirt",
    );
    expect(textOf(rowFor("Silk scarf"), "[data-hit-category]")).toMatch(
      /no category/i,
    );
  });

  it("explains that description matches count", async () => {
    render(<SearchHits />);
    // Before anything is typed, because this is the sentence that makes the
    // third kind of row legible when it arrives.
    expect(screen.getByText(/a tag you wrote mentions/i)).not.toBeNull();
  });

  it("searches what you type", async () => {
    serve([HITS.byName]);
    render(<SearchHits />);
    typeInBox("50% linen");
    await waitForHits(1);

    const asked = requested.filter((url) => url.includes("/api/search"));
    expect(asked.length).toBeGreaterThan(0);
    const term = new URL(
      asked[asked.length - 1],
      "http://localhost",
    ).searchParams.get("q");
    // The term as typed, `%` and all: `searchItems` escapes it as a literal
    // and the screen must not be the thing that mangles it (CLAUDE.md
    // forbids sanitising user text).
    expect(term).toBe("50% linen");
  });

  it("asks for nothing until something is typed", async () => {
    render(<SearchHits />);
    await settle();
    expect(requested.filter((url) => url.includes("/api/search"))).toEqual([]);
    // An empty screen is an invitation to act, never a blank (§2.5).
    expect(screen.getByText(/type a word/i)).not.toBeNull();
  });

  it("stops asking when the box is cleared again", async () => {
    serve([HITS.byName]);
    render(<SearchHits />);
    typeInBox("linen");
    await waitForHits(1);
    const before = requested.length;

    typeInBox("");
    await settle();
    expect(requested.length).toBe(before);
    // And the result it is no longer searching for is off the screen.
    expect(hitRows()).toEqual([]);
  });

  it("says nothing matches, naming the term", async () => {
    serve([]);
    render(<SearchHits />);
    typeInBox("brocade");
    const message = await screen.findByText(/nothing matches/i);
    expect(message.textContent).toContain("brocade");
    expect(hitRows()).toEqual([]);
  });

  it("is reachable again by its URL", async () => {
    // FR-7.12's argument applied to the search term: the URL is the state,
    // so a term arrives from the URL and a typed term goes back into it.
    setSearch("q=linen");
    serve([HITS.byName]);
    render(<SearchHits />);
    expect(
      (screen.getByRole("searchbox") as HTMLInputElement).value,
    ).toBe("linen");
    await waitForHits(1);

    typeInBox("cotton");
    await settle();
    expect(currentUrl().searchParams.get("q")).toBe("cotton");
  });

  it("follows the URL when the URL moves on its own", async () => {
    // The back button, or a link into this screen carrying a term. This is
    // the half that makes the term addressable rather than merely recorded:
    // without it the box keeps a word the URL no longer names.
    serve([HITS.byName]);
    render(<SearchHits />);
    typeInBox("cotton");
    await settle();
    expect(currentUrl().searchParams.get("q")).toBe("cotton");

    act(() => {
      setSearch("q=linen");
    });
    expect((screen.getByRole("searchbox") as HTMLInputElement).value).toBe(
      "linen",
    );
  });

  it("says the search could not run rather than that nothing matched", async () => {
    // NFR-5.8, and the distinction that matters: "nothing matches" after a
    // failed request is a false statement about the wardrobe.
    serve([], { status: 500 });
    render(<SearchHits />);
    typeInBox("linen");
    await screen.findByText(/could not reach/i);
    expect(screen.queryByText(/nothing matches/i)).toBeNull();
  });

  it("invents no colour of its own", () => {
    // Every colour is a theme token, so both list-row screens are right in
    // all four palettes by construction rather than by inspection (NFR-3.7)
    // — including the `<mark>`, which a user agent would otherwise paint
    // black on yellow and illegibly in the two dark palettes.
    const css = readFileSync(
      resolve(process.cwd(), "src/components/rows.module.css"),
      "utf8",
    ).replace(/\/\*[\s\S]*?\*\//g, "");
    expect(css).not.toMatch(/#[0-9a-f]{3,8}\b/i);
    expect(css).not.toMatch(/\brgba?\(/i);
    expect(css).not.toMatch(/\bhsla?\(/i);
  });

  it("counts what it found", async () => {
    serve([HITS.byName, HITS.byTag]);
    render(<SearchHits />);
    typeInBox("linen");
    const count = await screen.findByText(/2 pieces/i);
    expect(count).not.toBeNull();
  });
});
