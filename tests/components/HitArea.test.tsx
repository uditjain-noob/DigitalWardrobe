// @vitest-environment jsdom
import { cleanup, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";

import { HitArea } from "../../src/components/HitArea";

const MIN = 44; // NFR-8.2, hard-coded rather than imported from the component.

afterEach(cleanup);

function overlayOf(control: HTMLElement): HTMLElement {
  const overlay = control.querySelector<HTMLElement>("[data-hit-target]");
  if (!overlay) throw new Error("no hit target inside the control");
  return overlay;
}

/**
 * Work out the tappable box the overlay's declarations actually produce for a
 * control drawn at `drawn`, rather than asserting on the declarations as
 * strings. jsdom has no layout engine, so this is an explicit model of the
 * handful of properties involved — but it is a model of the *semantics*: it
 * goes red for a `min-height` of 40, for a `position` that keeps the overlay
 * inside the content box, and for `pointer-events: none`, none of which a
 * class-name assertion would notice.
 */
function tappableBox(
  overlay: HTMLElement,
  drawn: { width: number; height: number },
): { width: number; height: number } {
  const style = getComputedStyle(overlay);

  // A statically positioned overlay cannot exceed its parent's content box,
  // so it adds nothing.
  if (style.position !== "absolute") return drawn;
  // An overlay that does not receive pointer events is decoration.
  if (style.pointerEvents === "none") return drawn;

  const length = (value: string, basis: number): number => {
    if (!value) return 0;
    if (value.endsWith("%")) return (basis * parseFloat(value)) / 100;
    return parseFloat(value) || 0;
  };

  return {
    width: Math.max(
      length(style.width, drawn.width),
      length(style.minWidth, drawn.width),
    ),
    height: Math.max(
      length(style.height, drawn.height),
      length(style.minHeight, drawn.height),
    ),
  };
}

describe("HitArea", () => {
  // The sizes chips, tabs and switches are actually drawn at (design doc
  // §2.3: 24-30px tall by design), plus the degenerate and already-large
  // cases.
  const drawnSizes = [
    { width: 1, height: 1 },
    { width: 24, height: 24 },
    { width: 30, height: 26 },
    { width: 44, height: 44 },
    { width: 120, height: 60 },
  ];

  it.each(drawnSizes)(
    "gives a control drawn %o at least 44x44 of tappable area",
    (drawn) => {
      render(
        <HitArea as="button" data-testid="chip">
          chip
        </HitArea>,
      );
      const box = tappableBox(overlayOf(screen.getByTestId("chip")), drawn);
      expect(box.width).toBeGreaterThanOrEqual(MIN);
      expect(box.height).toBeGreaterThanOrEqual(MIN);
    },
  );

  it("never shrinks a control that is already larger than 44", () => {
    render(
      <HitArea as="button" data-testid="chip">
        chip
      </HitArea>,
    );
    const drawn = { width: 120, height: 60 };
    const box = tappableBox(overlayOf(screen.getByTestId("chip")), drawn);
    expect(box.width).toBeGreaterThanOrEqual(drawn.width);
    expect(box.height).toBeGreaterThanOrEqual(drawn.height);
  });

  it("spends the extra area evenly on both sides of the drawn control", () => {
    // Without centring, a 24px chip would grow 20px to one side only — it
    // would still measure 44, and it would still be wrong: the tap zone would
    // sit off the thing the user is aiming at.
    render(
      <HitArea as="button" data-testid="chip">
        chip
      </HitArea>,
    );
    const style = getComputedStyle(overlayOf(screen.getByTestId("chip")));
    expect(style.left).toBe("50%");
    expect(style.top).toBe("50%");
    expect(style.transform).toContain("translate(-50%, -50%)");
  });

  it("does not change the drawn size of what it wraps", () => {
    render(
      <HitArea as="button" data-testid="chip">
        <span data-testid="drawn">chip</span>
      </HitArea>,
    );
    const control = screen.getByTestId("chip");
    const style = getComputedStyle(control);

    // Padding or a border on the control is exactly the lazy way to reach 44
    // that NFR-8.2 rules out: it would inflate the thing that is drawn.
    for (const property of [
      "paddingTop",
      "paddingRight",
      "paddingBottom",
      "paddingLeft",
      "borderTopWidth",
      "borderRightWidth",
      "borderBottomWidth",
      "borderLeftWidth",
      "minWidth",
      "minHeight",
    ] as const) {
      expect(parseFloat(style[property]) || 0).toBe(0);
    }

    // And the wrapped content is rendered untouched.
    render(<span data-testid="bare">chip</span>);
    expect(screen.getByTestId("drawn").outerHTML).toBe(
      screen.getByTestId("bare").outerHTML.replace("bare", "drawn"),
    );
  });

  it("routes a tap in the expanded area to the control itself", () => {
    // The guarantee is not "there are 44 pixels somewhere nearby" — it is
    // that pressing them activates the control. The overlay must therefore
    // live inside the interactive element, not beside it.
    // React nulls out `currentTarget` once the handler returns, so it is
    // recorded while the event is still live.
    let firedOn: EventTarget | null = null;
    const onClick = vi.fn((event: { currentTarget: EventTarget }) => {
      firedOn = event.currentTarget;
    });
    render(
      <HitArea as="button" data-testid="chip" onClick={onClick}>
        chip
      </HitArea>,
    );
    const control = screen.getByTestId("chip");
    overlayOf(control).click();
    expect(onClick).toHaveBeenCalledTimes(1);
    expect(firedOn).toBe(control);
  });

  it("renders a span by default and the element asked for otherwise", () => {
    const { container } = render(<HitArea>chip</HitArea>);
    expect(container.firstElementChild?.tagName).toBe("SPAN");

    cleanup();
    const asButton = render(<HitArea as="button">chip</HitArea>);
    expect(asButton.container.firstElementChild?.tagName).toBe("BUTTON");
  });

  it("establishes the containing block the overlay is positioned against", () => {
    // An absolutely positioned overlay inside a statically positioned parent
    // escapes to the nearest positioned ancestor, which would put a 44px tap
    // zone somewhere else entirely on the page.
    render(<HitArea data-testid="chip">chip</HitArea>);
    expect(getComputedStyle(screen.getByTestId("chip")).position).toBe("relative");
  });

  it("keeps the overlay out of the accessibility tree and the text", () => {
    render(
      <HitArea as="button" data-testid="chip">
        chip
      </HitArea>,
    );
    const control = screen.getByTestId("chip");
    expect(overlayOf(control).getAttribute("aria-hidden")).toBe("true");
    expect(control).toHaveProperty("textContent", "chip");
  });

  it("forwards the props a chip, tab or switch needs", () => {
    render(
      <HitArea
        as="button"
        data-testid="chip"
        type="button"
        aria-pressed
        className="chip"
      >
        chip
      </HitArea>,
    );
    const control = screen.getByTestId("chip");
    expect(control.getAttribute("type")).toBe("button");
    expect(control.getAttribute("aria-pressed")).toBe("true");
    expect(control.className).toContain("chip");
  });
});
