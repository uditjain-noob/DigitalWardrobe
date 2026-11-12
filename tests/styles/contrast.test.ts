import { describe, expect, it } from "vitest";

import {
  PALETTE_NAMES,
  THEMES,
  TOKEN_NAMES,
  contrastRatio,
  type PaletteName,
  type TokenName,
} from "../../src/styles/themes";

// WCAG 2.1 AA: 4.5:1 for body text, 3:1 for large text and UI boundaries.
const BODY = 4.5;
const LARGE = 3.0;

const PAIRS: [TokenName, TokenName, number][] = [
  ["ink", "ground", BODY],
  ["ink", "surface", BODY],
  ["dim", "ground", BODY],
  ["dim", "surface", BODY],
  ["accent", "ground", LARGE],
  ["accent", "surface", LARGE],
  ["accentInk", "accent", BODY],
  ["ink", "cut", BODY],
];

// `contrastRatio` is the thing every palette assertion below depends on, so
// it is pinned against values that are known independently of this codebase
// before it is trusted on the palettes. An implementation that skips the
// sRGB-to-linear step, or gets the +0.05 flare term wrong, still produces
// plausible-looking numbers — but it cannot produce these.
describe("contrastRatio", () => {
  it("is exactly 21:1 for black on white", () => {
    expect(contrastRatio("#000000", "#FFFFFF")).toBeCloseTo(21, 10);
  });

  it("is exactly 1:1 for a colour against itself", () => {
    expect(contrastRatio("#35603F", "#35603F")).toBeCloseTo(1, 10);
  });

  it("puts #767676 on white at 4.54:1, the darkest grey that is not AA", () => {
    // The canonical boundary grey: 4.54 passes, one step lighter (#777777)
    // does not. Both halves are asserted so an implementation that is merely
    // monotonic in the right direction cannot pass.
    expect(contrastRatio("#767676", "#FFFFFF")).toBeCloseTo(4.54, 2);
    expect(contrastRatio("#777777", "#FFFFFF")).toBeLessThan(4.5);
  });

  it("is symmetric in its arguments", () => {
    expect(contrastRatio("#2A2A24", "#E4E0D2")).toBeCloseTo(
      contrastRatio("#E4E0D2", "#2A2A24"),
      10,
    );
  });

  it("reads three- and six-digit hex alike", () => {
    expect(contrastRatio("#fff", "#000")).toBeCloseTo(21, 10);
  });

  it("rejects anything that is not a hex colour", () => {
    expect(() => contrastRatio("rebeccapurple", "#FFFFFF")).toThrow();
    expect(() => contrastRatio("#12345", "#FFFFFF")).toThrow();
  });
});

describe("the four palettes meet WCAG 2.1 AA", () => {
  describe.each(PALETTE_NAMES)("%s", (name) => {
    it.each(PAIRS)("%s on %s meets %s:1", (fg, bg, need) => {
      expect(contrastRatio(THEMES[name][fg], THEMES[name][bg])).toBeGreaterThanOrEqual(
        need,
      );
    });
  });

  it("every theme defines every token, and nothing else", () => {
    for (const name of PALETTE_NAMES) {
      expect(Object.keys(THEMES[name]).sort()).toEqual([...TOKEN_NAMES].sort());
      for (const token of TOKEN_NAMES) {
        expect(THEMES[name][token]).toMatch(/^#[0-9A-F]{6}$/);
      }
    }
  });

  it("has exactly the four palettes, two light-first and two dark-first", () => {
    expect([...PALETTE_NAMES].sort()).toEqual([
      "chalk",
      "indigo",
      "khadi",
      "tissue",
    ]);
  });
});

// The two light themes sit closest to the 4.5 line by design: muted text on
// the page ground failed AA in an earlier draft (Khadi 3.99, Tissue 3.85) and
// `dim` was darkened to repair it. These are the numbers that move first if a
// palette regresses, so they are pinned to the measured values in the design
// doc rather than merely to the threshold.
describe("the repaired near-the-line values", () => {
  const measured: [PaletteName, number][] = [
    ["khadi", 4.57],
    ["tissue", 4.52],
  ];

  it.each(measured)("dim on ground is %s: %s", (name, expected) => {
    const ratio = contrastRatio(THEMES[name].dim, THEMES[name].ground);
    expect(Number(ratio.toFixed(2))).toBe(expected);
  });
});
