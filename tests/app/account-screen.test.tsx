// @vitest-environment jsdom
import { cleanup, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";

import { AccountScreen } from "../../src/app/(app)/you/account";

afterEach(cleanup);

/** The one form on the screen, found the way a browser decides what to POST. */
function signOutForm(): HTMLFormElement {
  const form = document.querySelector<HTMLFormElement>(
    "form[action='/api/auth/signout']",
  );
  if (!form) throw new Error("no sign-out form on the account screen");
  return form;
}

describe("AccountScreen", () => {
  it("says which account you are signed in to", () => {
    render(<AccountScreen email="udit@example.com" verified />);
    expect(screen.getByText("udit@example.com")).not.toBeNull();
  });

  it("signs out with a POST, never a link", () => {
    /*
     * `POST /api/auth/signout`'s own comment is the reason, and it is a
     * real one: the session cookie is `sameSite: 'lax'`, which a cross-site
     * *top-level navigation* still carries. A GET sign-out could therefore be
     * fired by a plain `<a>` or a link prefetch on somebody else's page, and
     * the user would simply find themselves signed out. A cross-site POST
     * does not carry the cookie at all.
     *
     * So this asserts both halves: there is a form that POSTs, and there is
     * no anchor anywhere on the screen pointing at the sign-out route.
     */
    render(<AccountScreen email="udit@example.com" verified />);
    const form = signOutForm();
    expect(form.getAttribute("method")?.toLowerCase()).toBe("post");
    expect(
      form.querySelector("button[type='submit'], input[type='submit']"),
    ).not.toBeNull();
    expect(
      document.querySelectorAll("a[href*='signout']"),
    ).toHaveLength(0);
  });

  it("offers sign-out as a control a thumb can hit", () => {
    render(<AccountScreen email="udit@example.com" verified />);
    const button = screen.getByRole("button", { name: /sign out/i });
    expect(button).not.toBeNull();
    expect(signOutForm().contains(button)).toBe(true);
  });

  it("says what signing out does, and does not overstate it", () => {
    // `revokeSession` deletes this one session, not every session for the
    // account — so the copy must not promise "everywhere else" (UI design doc
    // §2.5: say the consequence, and admit the real limitation).
    render(<AccountScreen email="udit@example.com" verified />);
    expect(screen.getByText(/this device/i)).not.toBeNull();
    expect(screen.queryByText(/everywhere/i)).toBeNull();
  });

  it("confirms a verified address and offers nothing to fix", () => {
    render(<AccountScreen email="udit@example.com" verified />);
    expect(screen.getByText(/confirmed/i)).not.toBeNull();
    expect(screen.queryByRole("button", { name: /send.*again|resend/i })).toBeNull();
  });

  it("names the consequence of an unconfirmed address, and offers the fix", () => {
    // Not cosmetic: `createItemFromPhoto` refuses with `not_verified` until
    // the address is confirmed, so an unverified account cannot add a single
    // photograph — and before this screen existed there was nowhere in the
    // app to resend the link, though `/verify`'s own copy promises one.
    render(<AccountScreen email="udit@example.com" verified={false} />);
    expect(screen.getByText(/not confirmed/i)).not.toBeNull();
    expect(screen.getByText(/photograph/i)).not.toBeNull();
    expect(screen.getByRole("button", { name: /send.*again/i })).not.toBeNull();
  });

  it("reaches the privacy statement from inside the app", () => {
    // FR-1.4's statement was reachable only from the signup screen, which is
    // the one screen a signed-in user can never see again.
    render(<AccountScreen email="udit@example.com" verified />);
    expect(
      screen.getByRole("link", { name: /privacy/i }).getAttribute("href"),
    ).toBe("/privacy");
  });

  it("reaches the vocabulary screens from inside the app", () => {
    /*
     * Plan 2 Task 13 builds `/vocabulary`, and the bottom tabs are Wardrobe,
     * Add and You — so without a link here the four vocabulary screens exist
     * and nothing in the app points at them. That is the same failure `/add`
     * had for sixteen tasks (reachable only from the *empty* wardrobe), which
     * the user found by using the app rather than by reading the code.
     */
    render(<AccountScreen email="udit@example.com" verified />);
    expect(
      screen.getByRole("link", { name: /vocabulary/i }).getAttribute("href"),
    ).toBe("/vocabulary");
  });

  it("never renders the email address into a URL", () => {
    // NFR-4.5 / the privacy rule: an address is not query-string material.
    render(<AccountScreen email="udit@example.com" verified={false} />);
    for (const element of Array.from(
      document.querySelectorAll("a[href], form[action]"),
    )) {
      const target =
        element.getAttribute("href") ?? element.getAttribute("action") ?? "";
      expect(target).not.toContain("udit@example.com");
      expect(target).not.toContain("udit%40example.com");
    }
  });
});
