import { useSyncExternalStore } from "react";

/**
 * A `next/navigation` stand-in for component tests, driven from the test.
 *
 * A module rather than an inline `vi.mock` factory because two things need to
 * reach it: the code under test (through `vi.mock("next/navigation", () =>
 * import("../helpers/next-navigation"))`) and the test itself, which has to
 * set the starting URL and read back where a component navigated to.
 *
 * **It really re-renders.** The point of putting filter state in the URL
 * (FR-7.12) is that the screen is a function of the URL, so a stub whose
 * `push` only records the href would let a component pass by keeping the
 * state locally and announcing it. `useSearchParams` here subscribes through
 * `useSyncExternalStore`, so a `push` re-renders every component reading it —
 * which is what Next does, and the only arrangement under which "the URL is
 * the state" is a claim a test can falsify.
 */

let search = new URLSearchParams();
let pathname = "/wardrobe";
const listeners = new Set<() => void>();

/** Every href handed to `push`/`replace`, in order. */
export const navigations: string[] = [];

function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

function snapshot(): URLSearchParams {
  return search;
}

function emit(): void {
  for (const listener of [...listeners]) listener();
}

/** The state the component sees, as a URL. */
export function currentUrl(): URL {
  const query = search.toString();
  return new URL(`http://localhost${pathname}${query === "" ? "" : `?${query}`}`);
}

/** Puts the browser at a URL without a component having navigated there. */
export function setSearch(query: string): void {
  search = new URLSearchParams(query);
  emit();
}

export function resetRouter(): void {
  search = new URLSearchParams();
  pathname = "/wardrobe";
  navigations.length = 0;
  listeners.clear();
}

export function usePathname(): string {
  return pathname;
}

export function useSearchParams(): URLSearchParams {
  return useSyncExternalStore(subscribe, snapshot, snapshot);
}

function go(href: string): void {
  navigations.push(href);
  const [path, query = ""] = href.split("?");
  pathname = path;
  search = new URLSearchParams(query);
  emit();
}

export function useRouter(): {
  push: (href: string) => void;
  replace: (href: string) => void;
  back: () => void;
  forward: () => void;
  refresh: () => void;
  prefetch: () => void;
} {
  return {
    push: go,
    replace: go,
    back: () => {},
    forward: () => {},
    refresh: () => {},
    prefetch: () => {},
  };
}
