/**
 * Writes `src/styles/tokens.css` from `THEMES`. Run with `npm run tokens`
 * after changing a palette; the suite fails until you do.
 */
import { writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

import { TOKENS_CSS_PATH, renderTokensCss } from "../src/styles/tokens-css";

const path = fileURLToPath(TOKENS_CSS_PATH);
writeFileSync(path, renderTokensCss(), "utf8");
console.log(`wrote ${path}`);
