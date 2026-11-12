"use client";

/**
 * Appearance (NFR-8.5). Five options, not four themes plus a toggle: the four
 * palettes plus "Match my device", which is the default.
 *
 * Only `system` follows the device, and it keeps following it — the stored
 * value is the *preference*, never the palette it resolved to, so a user who
 * picks "Match my device" in daylight still gets Indigo at night after a
 * reload.
 */

import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useState,
  type ReactNode,
} from "react";

import {
  isThemeName,
  resolveTheme,
  type PaletteName,
  type ThemeName,
} from "../styles/themes";

export const THEME_STORAGE_KEY = "wardrobe.theme";

const DARK_QUERY = "(prefers-color-scheme: dark)";

export type ThemeContextValue = {
  /** What the user chose. `system` means "Match my device". */
  theme: ThemeName;
  /** The palette actually painted right now. */
  resolved: PaletteName;
  setTheme(theme: ThemeName): void;
};

const ThemeContext = createContext<ThemeContextValue | null>(null);

function storedTheme(): ThemeName {
  if (typeof window === "undefined") return "system";
  try {
    const raw = window.localStorage.getItem(THEME_STORAGE_KEY);
    return isThemeName(raw) ? raw : "system";
  } catch {
    // Private mode, or storage disabled. The app still works; the choice
    // simply does not survive a reload.
    return "system";
  }
}

function devicePrefersDark(): boolean {
  if (typeof window === "undefined" || !window.matchMedia) return false;
  return window.matchMedia(DARK_QUERY).matches;
}

/**
 * The script the document runs before first paint, so no screen flashes the
 * wrong palette while React hydrates. It is the same resolution rule as
 * `resolveTheme`, written out because it has to run with no modules loaded.
 *
 * Kept deliberately tiny and failure-tolerant: if anything throws, the
 * stylesheet's own `prefers-color-scheme` fallback already paints the right
 * pairing.
 */
export const THEME_INIT_SCRIPT = `(function(){try{var s=localStorage.getItem(${JSON.stringify(
  THEME_STORAGE_KEY,
)});var d=matchMedia(${JSON.stringify(DARK_QUERY)}).matches;var t=(s==="khadi"||s==="tissue"||s==="chalk"||s==="indigo")?s:(d?"indigo":"tissue");document.documentElement.dataset.theme=t;}catch(e){}})();`;

export function ThemeProvider({ children }: { children: ReactNode }) {
  const [theme, setThemeState] = useState<ThemeName>(storedTheme);
  const [prefersDark, setPrefersDark] = useState<boolean>(devicePrefersDark);

  // The device setting can change while the app is open — macOS and Android
  // both do it on a schedule — and "Match my device" has to mean it.
  useEffect(() => {
    if (!window.matchMedia) return;
    const query = window.matchMedia(DARK_QUERY);
    setPrefersDark(query.matches);
    const onChange = (event: MediaQueryListEvent) => setPrefersDark(event.matches);
    query.addEventListener("change", onChange);
    return () => query.removeEventListener("change", onChange);
  }, []);

  const resolved = resolveTheme(theme, prefersDark);

  useEffect(() => {
    document.documentElement.dataset.theme = resolved;
  }, [resolved]);

  const setTheme = useCallback((next: ThemeName) => {
    setThemeState(next);
    try {
      window.localStorage.setItem(THEME_STORAGE_KEY, next);
    } catch {
      // See `storedTheme`: the choice applies, it just will not persist.
    }
  }, []);

  const value = useMemo<ThemeContextValue>(
    () => ({ theme, resolved, setTheme }),
    [theme, resolved, setTheme],
  );

  return <ThemeContext.Provider value={value}>{children}</ThemeContext.Provider>;
}

export function useTheme(): ThemeContextValue {
  const value = useContext(ThemeContext);
  if (!value) {
    throw new Error("useTheme must be used inside a ThemeProvider");
  }
  return value;
}
