// @vitest-environment jsdom
import type { ReactNode } from "react";

import { act, cleanup, renderHook } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { ThemeProvider, THEME_STORAGE_KEY, useTheme } from "../../src/components/ThemeProvider";
import { installMatchMedia, type FakeMatchMedia } from "../helpers/match-media";

let device: FakeMatchMedia;

function mount() {
  return renderHook(() => useTheme(), {
    wrapper: ({ children }: { children: ReactNode }) => (
      <ThemeProvider>{children}</ThemeProvider>
    ),
  });
}

/** What the browser would actually paint with. */
function applied(): string | undefined {
  return document.documentElement.dataset.theme;
}

beforeEach(() => {
  window.localStorage.clear();
  delete document.documentElement.dataset.theme;
  device = installMatchMedia(false);
});

afterEach(() => {
  cleanup();
  device.restore();
});

describe("ThemeProvider", () => {
  it("defaults to system", () => {
    const { result } = mount();
    expect(result.current.theme).toBe("system");
  });

  it("system with a light device preference resolves to tissue", () => {
    device.set(false);
    const { result } = mount();
    expect(result.current.resolved).toBe("tissue");
    expect(applied()).toBe("tissue");
  });

  it("system with a dark device preference resolves to indigo", () => {
    device.restore();
    device = installMatchMedia(true);
    const { result } = mount();
    expect(result.current.resolved).toBe("indigo");
    expect(applied()).toBe("indigo");
  });

  it("a pinned theme wins over the device preference", () => {
    const { result } = mount();
    act(() => result.current.setTheme("khadi"));
    expect(applied()).toBe("khadi");

    act(() => device.set(true));
    expect(applied()).toBe("khadi");
    expect(result.current.theme).toBe("khadi");
  });

  it("remembers a pinned theme across a reload", () => {
    const first = mount();
    act(() => first.result.current.setTheme("chalk"));
    first.unmount();

    const { result } = mount();
    expect(result.current.theme).toBe("chalk");
    expect(applied()).toBe("chalk");
  });

  it("follows a device preference that changes while open", () => {
    const { result } = mount();
    expect(applied()).toBe("tissue");

    act(() => device.set(true));
    expect(applied()).toBe("indigo");
    expect(result.current.resolved).toBe("indigo");

    act(() => device.set(false));
    expect(applied()).toBe("tissue");
  });

  // The failure this guards is subtle: persisting the *resolved* palette
  // would pass every test above and still be wrong, because "Match my device"
  // would silently freeze into whichever appearance the device happened to be
  // in the first time the app was opened.
  it("keeps following the device after a reload rather than freezing", () => {
    const first = mount();
    act(() => first.result.current.setTheme("khadi"));
    act(() => first.result.current.setTheme("system"));
    first.unmount();

    device.restore();
    device = installMatchMedia(true);

    const { result } = mount();
    expect(result.current.theme).toBe("system");
    expect(applied()).toBe("indigo");
  });

  it("never writes a resolved palette under the system setting", () => {
    mount();
    expect(window.localStorage.getItem(THEME_STORAGE_KEY)).not.toBe("tissue");

    const second = mount();
    act(() => second.result.current.setTheme("system"));
    expect(window.localStorage.getItem(THEME_STORAGE_KEY)).toBe("system");
  });

  it("ignores a stored value that is not a theme", () => {
    window.localStorage.setItem(THEME_STORAGE_KEY, "banana");
    const { result } = mount();
    expect(result.current.theme).toBe("system");
    expect(applied()).toBe("tissue");
  });

  it("stops listening to the device once unmounted", () => {
    const { unmount } = mount();
    expect(device.listenerCount()).toBe(1);
    unmount();
    expect(device.listenerCount()).toBe(0);
  });

  it("throws if useTheme is called outside the provider", () => {
    expect(() => renderHook(() => useTheme())).toThrow(/ThemeProvider/);
  });
});
