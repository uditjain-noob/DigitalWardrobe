/**
 * A controllable `window.matchMedia` for jsdom, which ships none.
 *
 * Only `(prefers-color-scheme: dark)` is modelled, because that is the only
 * query the app asks. `set()` flips the device appearance and notifies every
 * listener, which is how "the device setting changed while the app was open"
 * is exercised without a real browser.
 */

const DARK = "(prefers-color-scheme: dark)";

export type FakeMatchMedia = {
  /** Flip the device appearance and notify listeners. */
  set(prefersDark: boolean): void;
  /** How many listeners are currently subscribed — proves cleanup happens. */
  listenerCount(): number;
  /** Put `window.matchMedia` back the way it was. */
  restore(): void;
};

export function installMatchMedia(initialPrefersDark = false): FakeMatchMedia {
  let prefersDark = initialPrefersDark;
  const listeners = new Set<(event: MediaQueryListEvent) => void>();
  const original = Object.getOwnPropertyDescriptor(window, "matchMedia");

  const matchMedia = (query: string): MediaQueryList => {
    const list = {
      media: query,
      get matches() {
        return query === DARK ? prefersDark : false;
      },
      onchange: null,
      addEventListener: (type: string, listener: EventListener) => {
        if (type === "change") {
          listeners.add(listener as (event: MediaQueryListEvent) => void);
        }
      },
      removeEventListener: (type: string, listener: EventListener) => {
        if (type === "change") {
          listeners.delete(listener as (event: MediaQueryListEvent) => void);
        }
      },
      // Deprecated API, kept so a consumer that reaches for it still works.
      addListener: (listener: (event: MediaQueryListEvent) => void) => {
        listeners.add(listener);
      },
      removeListener: (listener: (event: MediaQueryListEvent) => void) => {
        listeners.delete(listener);
      },
      dispatchEvent: () => true,
    };
    return list as unknown as MediaQueryList;
  };

  Object.defineProperty(window, "matchMedia", {
    configurable: true,
    writable: true,
    value: matchMedia,
  });

  return {
    set(next: boolean) {
      prefersDark = next;
      const event = { matches: next, media: DARK } as MediaQueryListEvent;
      for (const listener of [...listeners]) listener(event);
    },
    listenerCount: () => listeners.size,
    restore() {
      listeners.clear();
      if (original) {
        Object.defineProperty(window, "matchMedia", original);
      } else {
        Reflect.deleteProperty(window, "matchMedia");
      }
    },
  };
}
