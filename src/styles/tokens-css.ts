/**
 * Generates `src/styles/tokens.css` from `THEMES`.
 *
 * Two hand-maintained copies of a palette is exactly how the CSS drifts away
 * from the values the contrast test guards, so there is only ever one copy:
 * this module renders the stylesheet, `npm run tokens` writes it, and
 * `tests/styles/tokens-css.test.ts` asserts the file on disk is byte-identical
 * to what this renders. Editing either side alone turns the suite red.
 */

import {
  PALETTE_NAMES,
  PALETTE_SCHEME,
  SYSTEM_PAIRING,
  THEMES,
  TOKEN_NAMES,
  type PaletteName,
  type TokenName,
} from "./themes";

/** Where `npm run tokens` writes, and where the test reads. */
export const TOKENS_CSS_PATH = new URL("./tokens.css", import.meta.url);

/** `accentInk` -> `--accent-ink`. */
export function cssVarName(token: TokenName): string {
  return `--${token.replace(/[A-Z]/g, (c) => `-${c.toLowerCase()}`)}`;
}

function declarations(name: PaletteName, indent: string): string {
  const lines = TOKEN_NAMES.map(
    (token) => `${indent}${cssVarName(token)}: ${THEMES[name][token]};`,
  );
  lines.push(`${indent}color-scheme: ${PALETTE_SCHEME[name]};`);
  return lines.join("\n");
}

export function renderTokensCss(): string {
  const blocks = PALETTE_NAMES.map(
    (name) => `[data-theme="${name}"] {\n${declarations(name, "  ")}\n}`,
  );

  return `/*
 * GENERATED FILE — do not edit.
 *
 * Source: src/styles/themes.ts. Regenerate with \`npm run tokens\`.
 * A test asserts this file is byte-identical to what THEMES generates, so a
 * hand edit here, or a palette change without a regenerate, fails the suite.
 */

/*
 * Before hydration — and for a browser with JavaScript off — the device
 * appearance picks the "Match my device" pairing directly, so no screen ever
 * paints with unset custom properties.
 */
:root {
${declarations(SYSTEM_PAIRING.light, "  ")}
}

@media (prefers-color-scheme: dark) {
  :root {
${declarations(SYSTEM_PAIRING.dark, "    ")}
  }
}

${blocks.join("\n\n")}
`;
}
