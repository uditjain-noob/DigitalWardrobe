import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

import { describe, expect, it } from "vitest";

import {
  PALETTE_NAMES,
  PALETTE_SCHEME,
  THEMES,
  TOKEN_NAMES,
  type PaletteName,
} from "../../src/styles/themes";
import { TOKENS_CSS_PATH, cssVarName, renderTokensCss } from "../../src/styles/tokens-css";

const onDisk = readFileSync(fileURLToPath(TOKENS_CSS_PATH), "utf8");

/**
 * Parse `[data-theme="x"] { --a: #b; }` blocks back out of the stylesheet.
 * The point is to read what the browser would read, rather than to trust the
 * generator's own output — a generator that emitted the same wrong value
 * twice would still pass a pure string comparison.
 */
function parseThemeBlocks(css: string): Record<string, Record<string, string>> {
  const blocks: Record<string, Record<string, string>> = {};
  const blockRe = /\[data-theme="([a-z]+)"\]\s*\{([^}]*)\}/g;
  for (const [, name, body] of css.matchAll(blockRe)) {
    const declarations: Record<string, string> = {};
    for (const [, prop, value] of body.matchAll(/([\w-]+)\s*:\s*([^;]+);/g)) {
      declarations[prop] = value.trim();
    }
    blocks[name] = declarations;
  }
  return blocks;
}

describe("src/styles/tokens.css", () => {
  it("is byte-identical to what THEMES generates", () => {
    // This is the whole anti-drift mechanism: editing a palette without
    // running `npm run tokens` fails here, and editing tokens.css by hand
    // fails here too.
    expect(onDisk).toBe(renderTokensCss());
  });

  it("carries one block per palette and no others", () => {
    expect(Object.keys(parseThemeBlocks(onDisk)).sort()).toEqual(
      [...PALETTE_NAMES].sort(),
    );
  });

  it("declares exactly the token values THEMES holds", () => {
    const blocks = parseThemeBlocks(onDisk);
    for (const name of PALETTE_NAMES) {
      for (const token of TOKEN_NAMES) {
        expect(blocks[name][cssVarName(token)]).toBe(THEMES[name][token]);
      }
    }
  });

  it("tells the browser whether each palette is light or dark", () => {
    const blocks = parseThemeBlocks(onDisk);
    for (const name of PALETTE_NAMES) {
      expect(blocks[name]["color-scheme"]).toBe(PALETTE_SCHEME[name]);
    }
  });

  it("names the custom properties in kebab-case", () => {
    expect(cssVarName("accentInk")).toBe("--accent-ink");
    expect(cssVarName("ground")).toBe("--ground");
  });

  it("falls back to the system pairing before any theme is applied", () => {
    // The inline script in the layout sets data-theme before paint, but a
    // browser with JavaScript off, or the instant before hydration, still
    // needs a complete palette rather than unset custom properties.
    const light = THEMES.tissue;
    const dark: PaletteName = "indigo";
    expect(onDisk).toContain(`:root {`);
    expect(onDisk).toContain(light.ground);
    expect(onDisk).toContain("prefers-color-scheme: dark");
    expect(onDisk).toContain(THEMES[dark].ground);
  });
});
