// @vitest-environment jsdom
import {
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { ArchivedPieces } from "../../src/components/ArchivedPieces";
import rows from "../../src/components/rows.module.css";
import type { ArchivedItem } from "../../src/features/items/lifecycle";
import { installStylesheets } from "../helpers/styles";

/**
 * The Archived-pieces screen (FR-8.3, FR-8.4, UI design §3's "Archived
 * pieces — with the 'in no outfits' column").
 *
 * ## The outfit column is zero everywhere until plan 4
 *
 * `listArchived` sets `outfitCount: 0` for every row, because outfits do not
 * exist yet. So the fixture below hands the component a row with a *non-zero*
 * count — a shape the payload cannot produce today but will the moment plan 4
 * fills that field — and that is deliberate: it is the only way the "only the
 * ones in no outfits" assertions can distinguish the rule from "every piece",
 * which is what they would be asserting against a fixture of all zeroes. The
 * screen is being tested for the behaviour it will have to have, with the
 * honest note on screen today that nothing is in an outfit yet.
 */

const ARCHIVED: Record<string, ArchivedItem> = {
  shirt: {
    id: "aaaaaaaa-0000-4000-8000-000000000001",
    displayName: "Linen shirt",
    thumbnailUrl: "/api/photos/p1/thumb",
    createdAt: "2026-03-02T10:00:00.000Z",
    processing: false,
    category: "shirt",
    colour: "beige",
    archivedAt: "2026-11-12T12:00:00.000Z",
    outfitCount: 0,
  },
  kurta: {
    id: "aaaaaaaa-0000-4000-8000-000000000002",
    displayName: "Cotton kurta",
    thumbnailUrl: null,
    createdAt: "2026-02-01T10:00:00.000Z",
    processing: true,
    category: "kurta",
    colour: null,
    archivedAt: "2026-10-04T12:00:00.000Z",
    outfitCount: 0,
  },
  /** Plan 4's shape: a piece an outfit still uses. */
  jacket: {
    id: "aaaaaaaa-0000-4000-8000-000000000003",
    displayName: "Linen blend jacket",
    thumbnailUrl: "/api/photos/p3/thumb",
    createdAt: "2026-01-04T10:00:00.000Z",
    processing: false,
    category: "jacket",
    colour: "oat",
    archivedAt: "2026-09-01T12:00:00.000Z",
    outfitCount: 2,
  },
};

type Call = { url: string; method: string; body: unknown };

let calls: Call[] = [];
let uninstallStyles: (() => void) | null = null;

/**
 * Answers the archive's three calls — the listing, a restore (`PATCH`) and a
 * delete (`DELETE`) — from one description, recording each so the test can
 * assert *which* pieces a bulk action touched rather than only that it fired.
 */
function serve(
  options: {
    items?: ArchivedItem[];
    listStatus?: number;
    failWrites?: boolean;
  } = {},
): void {
  const items = options.items ?? [];
  vi.stubGlobal(
    "fetch",
    vi.fn(async (input: unknown, init?: RequestInit) => {
      const url = String(input);
      const method = init?.method ?? "GET";
      calls.push({
        url,
        method,
        body:
          typeof init?.body === "string"
            ? (JSON.parse(init.body) as unknown)
            : null,
      });
      if (method === "GET") {
        const status = options.listStatus ?? 200;
        return new Response(status === 200 ? JSON.stringify({ items }) : "", {
          status,
          headers: { "content-type": "application/json" },
        });
      }
      return new Response(null, { status: options.failWrites ? 500 : 204 });
    }),
  );
}

function archivedRows(): HTMLElement[] {
  return Array.from(document.querySelectorAll<HTMLElement>("[data-archived]"));
}

function rowFor(name: string): HTMLElement {
  const row = archivedRows().find(
    (candidate) =>
      (candidate.querySelector("[data-row-name]")?.textContent ?? "") === name,
  );
  expect(row, `no archived row for ${name}`).not.toBeUndefined();
  return row as HTMLElement;
}

function textOf(row: HTMLElement, selector: string): string {
  return row.querySelector(selector)?.textContent ?? "";
}

function writes(method: string): Call[] {
  return calls.filter((call) => call.method === method);
}

async function waitForRows(count: number): Promise<void> {
  await waitFor(() => {
    expect(archivedRows()).toHaveLength(count);
  });
}

beforeEach(() => {
  calls = [];
  serve();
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

describe("the archive", () => {
  it("lists archived pieces with when and how many outfits", async () => {
    serve({ items: [ARCHIVED.shirt, ARCHIVED.kurta, ARCHIVED.jacket] });
    render(<ArchivedPieces />);
    await waitForRows(3);

    // When: the date it left the wardrobe, which is the thing the user is
    // orienting by — and each row's own, not one constant.
    expect(textOf(rowFor("Linen shirt"), "[data-archived-at]")).toContain(
      "12 November 2026",
    );
    expect(textOf(rowFor("Cotton kurta"), "[data-archived-at]")).toContain(
      "4 October 2026",
    );

    // How many outfits: §6's whole reason for the column — "the only place
    // that can tell you which are safe to delete".
    expect(textOf(rowFor("Linen shirt"), "[data-outfits]")).toMatch(
      /no outfits/i,
    );
    expect(textOf(rowFor("Linen blend jacket"), "[data-outfits]")).toMatch(
      /2 outfits/i,
    );
  });

  it("restores in one tap with no confirmation", async () => {
    serve({ items: [ARCHIVED.shirt, ARCHIVED.kurta] });
    render(<ArchivedPieces />);
    await waitForRows(2);

    fireEvent.click(
      screen.getByRole("button", { name: /restore linen shirt/i }),
    );

    // One tap: the request goes out with nothing asked in between. FR-8.3 —
    // restoring is reversible, so a confirmation would be ceremony.
    await waitFor(() => {
      expect(writes("PATCH")).toHaveLength(1);
    });
    expect(writes("PATCH")[0].url).toContain(ARCHIVED.shirt.id);
    expect(writes("PATCH")[0].body).toEqual({ archived: false });
    expect(screen.queryByRole("dialog")).toBeNull();

    // And the piece leaves the archive, because it is back in the wardrobe.
    await waitForRows(1);
    expect(archivedRows()[0].textContent).toContain("Cotton kurta");
  });

  it("offers a bulk delete only for pieces in no outfits", async () => {
    serve({ items: [ARCHIVED.shirt, ARCHIVED.kurta, ARCHIVED.jacket] });
    render(<ArchivedPieces />);
    await waitForRows(3);

    // Two of the three. A button offering all three — or counting the whole
    // archive — fails on the number in its own name (§2.4's counted action).
    const button = await screen.findByRole("button", {
      name: /delete the 2 in no outfits/i,
    });
    expect(button).not.toBeNull();

    fireEvent.click(button);
    fireEvent.click(screen.getByRole("button", { name: /delete 2 for good/i }));

    await waitFor(() => {
      expect(writes("DELETE")).toHaveLength(2);
    });
    // Exactly the two, and the jacket an outfit still uses is untouched.
    expect(writes("DELETE").map((call) => call.url.split("/").pop())).toEqual([
      ARCHIVED.shirt.id,
      ARCHIVED.kurta.id,
    ]);
  });

  it("offers no bulk delete when every archived piece is in an outfit", async () => {
    serve({ items: [ARCHIVED.jacket] });
    render(<ArchivedPieces />);
    await waitForRows(1);
    expect(screen.queryByRole("button", { name: /in no outfits/i })).toBeNull();
    // Said rather than left as a missing button.
    expect(screen.getByText(/every piece here is in an outfit/i)).not.toBeNull();
  });

  it("deleting from here names the affected outfits first", async () => {
    serve({ items: [ARCHIVED.shirt, ARCHIVED.kurta, ARCHIVED.jacket] });
    render(<ArchivedPieces />);
    await waitForRows(3);

    fireEvent.click(
      screen.getByRole("button", { name: /delete the 2 in no outfits/i }),
    );

    // Nothing has gone yet: the consequence is stated and agreed to first
    // (FR-8.4).
    expect(writes("DELETE")).toEqual([]);
    const confirmation = screen.getByRole("dialog");

    // What goes, by name and counted.
    expect(confirmation.textContent).toContain("Linen shirt");
    expect(confirmation.textContent).toContain("Cotton kurta");
    // What is at stake, said plainly, with no apology (§2.5).
    expect(confirmation.textContent).toMatch(/photographs/i);
    expect(confirmation.textContent).toMatch(/cannot be undone/i);
    // The outfit consequence, before the deletion rather than after it.
    expect(confirmation.textContent).toMatch(
      /no outfit changes|not in an outfit/i,
    );
    // And the piece that *is* in outfits is named as excluded rather than
    // silently left out.
    expect(confirmation.textContent).toContain("Linen blend jacket");

    fireEvent.click(screen.getByRole("button", { name: /keep them/i }));
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(writes("DELETE")).toEqual([]);
  });

  it("an empty archive says what archiving is for", async () => {
    serve({ items: [] });
    render(<ArchivedPieces />);
    expect(await screen.findByText(/nothing is archived/i)).not.toBeNull();
    // §2.5 — the consequence on the screen that causes it, and the reason
    // archiving is not deletion (NFR-7.3).
    expect(screen.getByText(/nothing is deleted/i)).not.toBeNull();
  });

  it("says the archive could not load rather than that it is empty", async () => {
    serve({ listStatus: 500 });
    render(<ArchivedPieces />);
    expect(await screen.findByText(/could not reach/i)).not.toBeNull();
    expect(screen.queryByText(/nothing is archived/i)).toBeNull();
  });

  it("keeps a piece on screen when its restore fails", async () => {
    // NFR-5.8, and the honest half: a row that vanished on a failed request
    // would read as a restore that worked.
    serve({ items: [ARCHIVED.shirt], failWrites: true });
    render(<ArchivedPieces />);
    await waitForRows(1);
    fireEvent.click(
      screen.getByRole("button", { name: /restore linen shirt/i }),
    );
    expect(await screen.findByText(/could not be restored/i)).not.toBeNull();
    expect(archivedRows()).toHaveLength(1);
  });
});
