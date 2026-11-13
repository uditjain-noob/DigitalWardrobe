// @vitest-environment jsdom
import { readFileSync } from "node:fs";
import { resolve } from "node:path";

import { cleanup, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import AppLayout from "../../src/app/(app)/layout";
import { BottomNav, DESTINATIONS } from "../../src/components/BottomNav";
import nav from "../../src/components/nav.module.css";
import { contrastRatio, PALETTE_NAMES, THEMES } from "../../src/styles/themes";
import { installStylesheets, rgb } from "../helpers/styles";

/** NFR-8.2, hard-coded rather than imported from the component. */
const MIN = 44;

/**
 * `usePathname` is the only thing the bar reads, so it is the only thing
 * stubbed. A real `next/link` still renders a real anchor under jsdom, which
 * is what the href and accessible-name assertions below are reading.
 */
let pathname = "/wardrobe";
vi.mock("next/navigation", () => ({
  usePathname: () => pathname,
}));

let uninstallStyles: (() => void) | null = null;

beforeEach(() => {
  pathname = "/wardrobe";
  // The real stylesheets, in the real order the app imports them. Without
  // this, `getComputedStyle` answers from nothing: Vitest hashes a CSS
  // module's class names but never loads the file (see `tests/helpers/styles`).
  uninstallStyles = installStylesheets([
    { path: "src/styles/tokens.css" },
    { path: "src/styles/base.css" },
    { path: "src/components/nav.module.css", classNames: nav },
  ]);
});

afterEach(() => {
  cleanup();
  uninstallStyles?.();
  uninstallStyles = null;
  document.documentElement.removeAttribute("data-theme");
  document.documentElement.style.removeProperty("--safe-bottom");
});

function tabs(): HTMLAnchorElement[] {
  return Array.from(
    screen.getByRole("navigation").querySelectorAll<HTMLAnchorElement>("a"),
  );
}

function tabNamed(label: string): HTMLElement {
  return screen.getByRole("link", { name: label });
}

/** `rgb(222, 215, 211)` -> `#DED7D3`, the form `contrastRatio` reads. */
function hex(colour: string): string {
  const channels = colour.match(/\d+/g);
  if (!channels || channels.length < 3) {
    throw new Error(`not an rgb colour: ${colour}`);
  }
  return `#${channels
    .slice(0, 3)
    .map((channel) => Number(channel).toString(16).padStart(2, "0"))
    .join("")}`;
}

/** The rule for `selector` in a stylesheet, as the CSSOM parsed it. */
function declarationOf(
  selector: string,
  property: string,
): string | undefined {
  for (const sheet of Array.from(document.styleSheets)) {
    for (const rule of Array.from(sheet.cssRules)) {
      if (
        rule instanceof CSSStyleRule &&
        rule.selectorText === selector &&
        rule.style.getPropertyValue(property) !== ""
      ) {
        return rule.style.getPropertyValue(property);
      }
    }
  }
  return undefined;
}

describe("BottomNav", () => {
  it("offers Wardrobe, Add and You, in that order", () => {
    // The problem this exists for, stated as a test: before it, `/add` was
    // reachable only from the empty state, so a wardrobe with anything in it
    // had no way to reach the capture screen at all.
    render(<BottomNav />);
    expect(tabs().map((tab) => tab.textContent)).toEqual([
      "Wardrobe",
      "Add",
      "You",
    ]);
    expect(tabs().map((tab) => tab.getAttribute("href"))).toEqual([
      "/wardrobe",
      "/add",
      "/you",
    ]);
  });

  it("does not carry a tab for anything that is not built", () => {
    // Outfits arrive in plan 4 and filtering belongs inside the wardrobe as a
    // sheet, not as a tab. A dead tab is worse than a missing one.
    render(<BottomNav />);
    expect(DESTINATIONS).toHaveLength(3);
    expect(tabs()).toHaveLength(3);
  });

  it.each(DESTINATIONS.map((destination) => destination.href))(
    "marks %s as the current page when you are on it",
    (href) => {
      pathname = href;
      render(<BottomNav />);
      const current = tabs().filter(
        (tab) => tab.getAttribute("aria-current") === "page",
      );
      expect(current).toHaveLength(1);
      expect(current[0].getAttribute("href")).toBe(href);
    },
  );

  it("marks the wardrobe while you are inside a piece of it", () => {
    // Plan 2 adds `/wardrobe/<id>`. A bar that forgets where it is as soon as
    // the user opens a piece is a bar that is wrong on most of the screens.
    pathname = "/wardrobe/some-item-id";
    render(<BottomNav />);
    expect(tabNamed("Wardrobe").getAttribute("aria-current")).toBe("page");
    expect(tabNamed("Add").getAttribute("aria-current")).toBeNull();
  });

  it("marks nothing on a path no tab owns", () => {
    pathname = "/privacy";
    render(<BottomNav />);
    expect(
      tabs().filter((tab) => tab.getAttribute("aria-current") === "page"),
    ).toHaveLength(0);
  });

  it("distinguishes the current tab by more than its colour", () => {
    // `aria-current` serves assistive tech; a rule above the label serves
    // everyone else, including a reader who cannot tell accent from muted.
    // Every tab carries the rule so that becoming current moves nothing —
    // only the colour of 2px that is already there changes.
    pathname = "/add";
    render(<BottomNav />);
    for (const tab of tabs()) {
      expect(getComputedStyle(tab).borderTopWidth).toBe("2px");
    }
    for (const palette of PALETTE_NAMES) {
      document.documentElement.dataset.theme = palette;
      expect(getComputedStyle(tabNamed("Add")).borderTopColor).toBe(
        rgb(THEMES[palette].accent),
      );
      // The bar's own ground, so the rule is invisible until it is current.
      expect(getComputedStyle(tabNamed("You")).borderTopColor).toBe(
        rgb(THEMES[palette].surface),
      );
    }
  });

  it("gives every tab at least 44x44 of tappable area", () => {
    render(<BottomNav />);
    for (const tab of tabs()) {
      const style = getComputedStyle(tab);
      expect(parseFloat(style.minHeight)).toBeGreaterThanOrEqual(MIN);
      // Three equal shares of the bar, which on the narrowest phone this
      // targets (320px) is 106px each — comfortably past 44.
      expect(style.flexGrow).toBe("1");
    }
  });

  it("leaves the 44x44 guarantee to the shared HitArea", () => {
    // NFR-8.2's geometry lives in one component. A bar that re-implemented it
    // with padding would pass the measurement above and still be a second
    // copy of the rule to keep in step.
    render(<BottomNav />);
    for (const tab of tabs()) {
      expect(tab.querySelector("[data-hit-target]")).not.toBeNull();
    }
  });

  it("is fixed to the bottom of the viewport, across the full width", () => {
    render(<BottomNav />);
    const style = getComputedStyle(screen.getByRole("navigation"));
    expect(style.position).toBe("fixed");
    expect(style.bottom).toBe("0px");
    expect(style.left).toBe("0px");
    expect(style.right).toBe("0px");
  });

  it("paints its own ground in every theme, so content cannot be read through it", () => {
    render(<BottomNav />);
    for (const palette of PALETTE_NAMES) {
      document.documentElement.dataset.theme = palette;
      const style = getComputedStyle(screen.getByRole("navigation"));
      expect(style.backgroundColor).toBe(rgb(THEMES[palette].surface));
      expect(style.borderTopColor).toBe(rgb(THEMES[palette].line));
    }
  });

  it("names itself for a reader who navigates by landmark", () => {
    render(<BottomNav />);
    expect(
      screen.getByRole("navigation").getAttribute("aria-label"),
    ).toBeTruthy();
  });

  it("keeps both label colours legible on the bar, in every palette", () => {
    /*
     * The labels are `--text-xs` — 12px, which is nowhere near WCAG's "large
     * text" — so the threshold for both of them is 4.5:1, not the 3:1 the
     * palette table allows `accent` where it is used for large text and UI
     * boundaries. The ratio is computed from the colours the *cascade*
     * produces, so this is a measurement of the bar as it ships rather than
     * of the palette in the abstract: swapping a label onto a token that
     * happens to be quiet enough fails here too.
     */
    render(<BottomNav />);
    const bar = screen.getByRole("navigation");
    for (const palette of PALETTE_NAMES) {
      document.documentElement.dataset.theme = palette;
      const ground = hex(getComputedStyle(bar).backgroundColor);
      for (const tab of tabs()) {
        const ratio = contrastRatio(hex(getComputedStyle(tab).color), ground);
        expect(ratio, `${tab.textContent} on the ${palette} bar`).toBeGreaterThanOrEqual(
          4.5,
        );
      }
    }
  });

  it("invents no colour of its own", () => {
    // Every colour on this bar is a theme token, so it is right in all four
    // palettes by construction rather than by inspection (FR-4.1, NFR-3.7's
    // reasoning applied to chrome).
    const css = readFileSync(
      resolve(process.cwd(), "src/components/nav.module.css"),
      "utf8",
    ).replace(/\/\*[\s\S]*?\*\//g, "");
    expect(css).not.toMatch(/#[0-9a-f]{3,8}\b/i);
    expect(css).not.toMatch(/\brgba?\(/i);
    expect(css).not.toMatch(/\bhsla?\(/i);
  });
});

describe("the (app) shell", () => {
  function renderShell() {
    return render(
      <AppLayout>
        <main data-testid="screen">a screen</main>
      </AppLayout>,
    );
  }

  it("puts the bar on every signed-in screen", () => {
    renderShell();
    expect(screen.getByRole("navigation")).not.toBeNull();
    expect(screen.getByTestId("screen").textContent).toBe("a screen");
  });

  it("reserves at least the bar's height below the content", () => {
    // The bar is fixed, so it is out of flow and would otherwise sit on top
    // of the last row of the grid and the last control on the add screen.
    const { container } = renderShell();
    const shell = container.firstElementChild as HTMLElement;
    const barHeight = parseFloat(
      getComputedStyle(screen.getByRole("navigation")).minHeight,
    );
    expect(barHeight).toBeGreaterThanOrEqual(MIN);
    expect(parseFloat(getComputedStyle(shell).paddingBottom)).toBeGreaterThanOrEqual(
      barHeight,
    );
  });

  it("accounts for the iOS home indicator, through one token", () => {
    /*
     * Measured, not reasoned (jsdom 31, cssstyle): a declaration whose value
     * is `calc(var(--bar-height) + env(safe-area-inset-bottom))` computes to
     * `0px` here — jsdom accepts it and then cannot evaluate it — so a test
     * asserting the inset arithmetic directly would read 0 and be unable to
     * pass. What it *can* do is route the inset through a custom property and
     * then substitute a value for it, which is a real measurement of the
     * wiring: both the bar's own bottom padding and the document's come from
     * `--safe-bottom`.
     */
    renderShell();
    const bar = screen.getByRole("navigation");
    document.documentElement.style.setProperty("--safe-bottom", "34px");
    expect(getComputedStyle(bar).paddingBottom).toBe("34px");
    expect(getComputedStyle(document.body).paddingBottom).toBe("34px");

    // And the token is the inset, which is the one thing above that jsdom
    // cannot evaluate — so it is read out of the shipped stylesheet instead.
    expect(declarationOf(":root", "--safe-bottom")).toContain(
      "env(safe-area-inset-bottom",
    );
  });
});
