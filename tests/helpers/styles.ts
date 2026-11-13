import { readFileSync } from "node:fs";
import { resolve } from "node:path";

/**
 * Loads real stylesheets into the jsdom document, so `getComputedStyle`
 * answers from the cascade instead of from nothing.
 *
 * This exists because the obvious ways to assert a screen's geometry and
 * colour under jsdom are all vacuous, and that was measured rather than
 * assumed (jsdom 31, cssstyle):
 *
 * | what the component does | what `getComputedStyle` returns |
 * |---|---|
 * | inline `aspectRatio: "3 / 4"` | `"3 / 4"` — an echo of the string the test's own component just set |
 * | inline `background: "var(--cut)"` | `backgroundColor: "rgba(0, 0, 0, 0)"` — jsdom does not substitute `var()` in an inline shorthand |
 * | `className={styles.plate}` alone | `"auto"` / `"rgba(0, 0, 0, 0)"` — Vitest hashes the class name but never loads the file |
 * | the same class, with the stylesheets in the document | `"3 / 4"` / `"rgb(222, 215, 211)"` |
 *
 * Only the last row is a measurement of the thing that ships. So the test
 * puts the *real* files in the document — the generated `tokens.css` and the
 * component's own stylesheet — and reads what the cascade produces.
 *
 * A CSS module's class names are hashed at build time (`.plate` becomes
 * `._plate_ab12cd`), so the file's selectors are rewritten through the same
 * mapping the component rendered with, which is handed in as the imported
 * module object.
 */
export type Stylesheet = {
  /**
   * The file to load, relative to the project root. (Not `import.meta.url`:
   * under the jsdom environment that is an `http:` URL, not a `file:` one.)
   */
  path: string;
  /**
   * The imported CSS-module object, when the file is a module. Its hashed
   * names replace the plain ones in the file's selectors. Omit for a global
   * stylesheet, whose selectors already match what is rendered.
   */
  classNames?: Record<string, string>;
};

/** Matches a class selector — `.plate`, not `.75rem` or `3.5px`. */
const CLASS_SELECTOR = /\.([A-Za-z_][\w-]*)/g;

function rewrite(css: string, classNames: Record<string, string>): string {
  return css.replace(CLASS_SELECTOR, (whole, name: string) => {
    const hashed = classNames[name];
    return typeof hashed === "string" ? `.${hashed}` : whole;
  });
}

/**
 * Installs the given stylesheets and returns the undo. Call it in
 * `beforeEach` and keep the return for `afterEach`; leaving sheets behind
 * leaks styling into the next test.
 */
export function installStylesheets(sheets: Stylesheet[]): () => void {
  const elements = sheets.map(({ path, classNames }) => {
    const css = readFileSync(resolve(process.cwd(), path), "utf8");
    const element = document.createElement("style");
    element.textContent = classNames ? rewrite(css, classNames) : css;
    document.head.append(element);
    return element;
  });

  return () => {
    for (const element of elements) element.remove();
  };
}

/** `#DED7D3` -> `rgb(222, 215, 211)`, the form `getComputedStyle` returns. */
export function rgb(hex: string): string {
  const body = hex.replace("#", "");
  const channel = (at: number) => parseInt(body.slice(at, at + 2), 16);
  return `rgb(${channel(0)}, ${channel(2)}, ${channel(4)})`;
}
