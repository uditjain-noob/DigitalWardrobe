// @vitest-environment jsdom
import { readFileSync } from "node:fs";
import { resolve } from "node:path";

import { cleanup, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { MergeTags } from "../../src/components/MergeTags";

/**
 * FR-5.12's merge, at the one screen that performs it.
 *
 * **The hazard this component exists to make visible:** `mergeTags` deletes
 * the absorbed row, and the absorbed tag's *description* goes with it. A
 * description is the user's own words for what a tag means (FR-5.6) and the
 * only thing that makes a tag like "work-ok" legible to autofill — so it is
 * exactly the kind of thing that is worth copying out before it is destroyed,
 * and exactly the kind of thing nobody remembers they wrote. Both descriptions
 * are therefore on screen, and the discard is stated on the screen that causes
 * it (UI design §2.5).
 *
 * `@testing-library/jest-dom` is not installed in this project, so the
 * assertions are plain Vitest over `textContent`, attributes and
 * `getComputedStyle`.
 */

const push = vi.fn();
const refresh = vi.fn();
vi.mock("next/navigation", () => ({
  useRouter: () => ({ push, refresh }),
}));

/**
 * `linen` sits on 11 pieces and `linen blend` on 9, overlapping on 6, so the
 * union is 14 — a number neither 11 + 9 nor either side alone can produce.
 */
const LINEN = {
  id: "11111111-1111-4111-8111-111111111111",
  name: "linen",
  description: "cool in high summer",
  itemCount: 11,
};

const BLEND = {
  id: "22222222-2222-4222-8222-222222222222",
  name: "linen blend",
  description: "mostly linen, less creasing",
  itemCount: 9,
};

function renderMerge(overrides: Partial<Parameters<typeof MergeTags>[0]> = {}) {
  return render(
    <MergeTags
      subject={LINEN}
      candidate={BLEND}
      itemsAfter={14}
      {...overrides}
    />,
  );
}

/** The two tag panels, in the order they are drawn. */
function panels(): HTMLElement[] {
  return Array.from(
    document.querySelectorAll<HTMLElement>("[data-merge-side]"),
  );
}

function sideOf(name: string): string | null {
  const panel = panels().find((element) =>
    element.textContent?.includes(name),
  );
  return panel?.getAttribute("data-merge-side") ?? null;
}

beforeEach(() => {
  push.mockReset();
  refresh.mockReset();
  vi.stubGlobal(
    "fetch",
    vi.fn(async () => new Response(JSON.stringify({ itemsAfter: 14 }))),
  );
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

describe("MergeTags", () => {
  it("names the survivor first and shows both descriptions", () => {
    renderMerge();

    // "Keep" is said, not implied by position alone — and said once, so the
    // reader is never looking at two things both labelled as the survivor.
    expect(screen.getByText(/keep/i)).not.toBeNull();
    expect(sideOf("linen blend")).toBe("absorbed");
    expect(panels()[0].getAttribute("data-merge-side")).toBe("survivor");
    expect(panels()[0].textContent).toContain("linen");

    // Both descriptions, because the absorbed one is about to cease to exist
    // and this is the last screen that can show it.
    expect(screen.getByText(/mostly linen, less creasing/i)).not.toBeNull();
    expect(screen.getByText(/cool in high summer/i)).not.toBeNull();
  });

  it("warns the absorbed description is discarded", () => {
    renderMerge();
    const warning = screen.getByText(/description is discarded/i);
    expect(warning).not.toBeNull();
    // Beside the description it is about, not in a footnote at the bottom of
    // the screen: the absorbed panel contains it.
    const absorbed = panels().find(
      (panel) => panel.getAttribute("data-merge-side") === "absorbed",
    );
    expect(absorbed?.contains(warning)).toBe(true);
  });

  it("previews the resulting count", () => {
    renderMerge();
    // 14, the union — not 11, not 9, and not 20.
    expect(screen.getByText(/14 pieces/i)).not.toBeNull();
    expect(document.body.textContent).not.toContain("20 pieces");
  });

  it("swaps which tag survives", async () => {
    const { container } = renderMerge();
    expect(sideOf("linen blend")).toBe("absorbed");

    const swap = screen.getByRole("button", { name: /swap/i });
    swap.click();
    await Promise.resolve();

    expect(sideOf("linen blend")).toBe("survivor");
    expect(sideOf("cool in high summer")).toBe("absorbed");
    expect(panels()[0].textContent).toContain("linen blend");
    // The union is symmetric, so the count does not move when the survivor
    // does — and the warning now names the other description.
    expect(container.textContent).toContain("14 pieces");
    expect(
      panels()
        .find((panel) => panel.getAttribute("data-merge-side") === "absorbed")
        ?.textContent,
    ).toContain("description is discarded");
  });

  it("merges into whichever tag is surviving when it is confirmed", async () => {
    renderMerge();
    screen.getByRole("button", { name: /swap/i }).click();
    await Promise.resolve();
    screen.getByRole("button", { name: /^merge/i }).click();
    await Promise.resolve();
    await Promise.resolve();

    // The survivor is the id in the path and the absorbed tag the one in the
    // body. Swapped, so it is `linen` that is destroyed — if the component
    // posted the subject as the survivor regardless, the user's choice would
    // be silently inverted and the wrong description destroyed.
    const [url, init] = (fetch as unknown as ReturnType<typeof vi.fn>).mock
      .calls[0] as [string, RequestInit];
    expect(url).toBe(`/api/vocabulary/tags/${BLEND.id}/merge`);
    expect(init.method).toBe("POST");
    expect(JSON.parse(init.body as string)).toEqual({ absorbTagId: LINEN.id });
  });

  it("says nothing about a description that was never written", () => {
    // A tag with no description must not render an empty quotation or claim
    // that nothing is discarded when a name still is.
    renderMerge({ candidate: { ...BLEND, description: null } });
    expect(screen.queryByText(/mostly linen, less creasing/i)).toBeNull();
    expect(screen.queryByText(/description is discarded/i)).toBeNull();
    // The tag itself still goes, and that is still said.
    expect(document.body.textContent).toMatch(/linen blend/);
    expect(document.body.textContent).toMatch(/goes/i);
  });

  it("invents no colour of its own", () => {
    // Every colour is a theme token, so the panel is right in all four
    // palettes by construction (NFR-3.7's reasoning applied to chrome).
    const css = readFileSync(
      resolve(process.cwd(), "src/components/vocabulary.module.css"),
      "utf8",
    ).replace(/\/\*[\s\S]*?\*\//g, "");
    expect(css).not.toMatch(/#[0-9a-f]{3,8}\b/i);
    expect(css).not.toMatch(/\brgba?\(/i);
    expect(css).not.toMatch(/\bhsla?\(/i);
  });
});
