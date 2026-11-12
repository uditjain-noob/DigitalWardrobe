/**
 * The four theme palettes, and the measurement that guards them.
 *
 * These values are the single source of truth: `src/styles/tokens.css` is
 * generated from this file (`npm run tokens`) and a test asserts the file on
 * disk is byte-identical to what this file generates, so the CSS and the
 * measured values cannot drift apart.
 *
 * Verbatim from the UI design doc §2.1. Three WCAG AA failures shipped into an
 * earlier draft of these palettes and were found by computing the ratios, not
 * by looking at them — `tests/styles/contrast.test.ts` is NFR-8.1's standing
 * assertion that they stay fixed.
 */

export const TOKEN_NAMES = [
  "ground",
  "surface",
  "ink",
  "dim",
  "line",
  "accent",
  "accentInk",
  "cut",
] as const;

export type TokenName = (typeof TOKEN_NAMES)[number];

export type Tokens = Record<TokenName, string>;

/** The four complete palettes. `system` is not one of them — it resolves. */
export const PALETTE_NAMES = ["khadi", "tissue", "chalk", "indigo"] as const;

export type PaletteName = (typeof PALETTE_NAMES)[number];

/**
 * The user-facing setting. Five options, not four themes plus a toggle
 * (NFR-8.5); `system` is the default and its label is "Match my device".
 */
export type ThemeName = PaletteName | "system";

export const THEMES: Record<PaletteName, Tokens> = {
  // Undyed handloom.
  khadi: {
    ground: "#E4E0D2",
    surface: "#F2EFE6",
    ink: "#2A2A24",
    dim: "#666355",
    line: "#CFCABA",
    accent: "#35603F",
    accentInk: "#F2EFE6",
    cut: "#D6D1BF",
  },
  // Pattern tissue.
  tissue: {
    ground: "#EBE6E3",
    surface: "#F7F4F2",
    ink: "#23201F",
    dim: "#6F6662",
    line: "#D8D1CD",
    accent: "#2C4A7C",
    accentInk: "#FFFFFF",
    cut: "#DED7D3",
  },
  // Tailor's chalk on wool.
  chalk: {
    ground: "#1C1D1A",
    surface: "#262823",
    ink: "#EDEAE3",
    dim: "#9A9A90",
    line: "#3A3D35",
    accent: "#7FB2C7",
    accentInk: "#13201F",
    cut: "#2E302A",
  },
  // An indigo vat with brass.
  indigo: {
    ground: "#141C2B",
    surface: "#1D2739",
    ink: "#E6EAF2",
    dim: "#8694AB",
    line: "#2E3B53",
    accent: "#C9A227",
    accentInk: "#141C2B",
    cut: "#223047",
  },
};

/**
 * Whether each palette is light-first or dark-first. Emitted as
 * `color-scheme` so form controls, scrollbars and the viewport's own
 * background match the palette instead of the device setting.
 */
export const PALETTE_SCHEME: Record<PaletteName, "light" | "dark"> = {
  khadi: "light",
  tissue: "light",
  chalk: "dark",
  indigo: "dark",
};

/**
 * Which palette each theme shows in each device appearance (NFR-8.5).
 *
 * "Match my device" is the default and pairs Tissue with Indigo. Khadi pairs
 * with Chalk for a user who prefers that pair — but only `system` follows the
 * device: a pinned theme holds in both appearances, which is the point of
 * pinning it.
 */
export const SYSTEM_PAIRING: { light: PaletteName; dark: PaletteName } = {
  light: "tissue",
  dark: "indigo",
};

/** The palette a stored preference shows, given the device's appearance. */
export function resolveTheme(theme: ThemeName, prefersDark: boolean): PaletteName {
  if (theme === "system") {
    return prefersDark ? SYSTEM_PAIRING.dark : SYSTEM_PAIRING.light;
  }
  return theme;
}

export function isThemeName(value: unknown): value is ThemeName {
  return (
    value === "system" || (PALETTE_NAMES as readonly unknown[]).includes(value)
  );
}

const HEX = /^#(?:[0-9a-fA-F]{3}|[0-9a-fA-F]{6})$/;

function toRgb(hex: string): [number, number, number] {
  if (!HEX.test(hex)) {
    throw new Error(`Not a hex colour: ${hex}`);
  }
  const body = hex.slice(1);
  const full =
    body.length === 3
      ? body
          .split("")
          .map((c) => c + c)
          .join("")
      : body;
  return [
    parseInt(full.slice(0, 2), 16),
    parseInt(full.slice(2, 4), 16),
    parseInt(full.slice(4, 6), 16),
  ];
}

/**
 * WCAG 2.1 relative luminance.
 * https://www.w3.org/TR/WCAG21/#dfn-relative-luminance
 */
export function relativeLuminance(hex: string): number {
  const [r, g, b] = toRgb(hex).map((channel) => {
    const c = channel / 255;
    return c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4;
  });
  return 0.2126 * r + 0.7152 * g + 0.0722 * b;
}

/**
 * WCAG 2.1 contrast ratio, between 1 and 21. Symmetric in its arguments.
 * https://www.w3.org/TR/WCAG21/#dfn-contrast-ratio
 */
export function contrastRatio(a: string, b: string): number {
  const la = relativeLuminance(a);
  const lb = relativeLuminance(b);
  const [lighter, darker] = la >= lb ? [la, lb] : [lb, la];
  return (lighter + 0.05) / (darker + 0.05);
}
