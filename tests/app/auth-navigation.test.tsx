// @vitest-environment jsdom
import { cleanup, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";

import { ConfirmResetForm } from "../../src/app/(auth)/reset/forms";
import { SignupForm } from "../../src/app/(auth)/signup/forms";

/**
 * The auth screens are the one part of the app with no bottom bar — a signed
 * out visitor has nowhere to navigate to — so every way out of them has to be
 * a link on the screen itself. These are the three dead ends found by walking
 * the app with nothing but clicks; each is a sentence of existing copy that
 * promised an affordance the screen did not have.
 */

afterEach(cleanup);

function linkTo(href: string): HTMLAnchorElement | null {
  return document.querySelector<HTMLAnchorElement>(`a[href='${href}']`);
}

describe("getting out of the auth screens by clicking", () => {
  it("signup offers the sign-in screen it tells you to use", () => {
    // The `email_taken` message says "Try signing in instead" and there was
    // no link to sign in on the screen that says it.
    render(<SignupForm errorCode="email_taken" />);
    expect(screen.getByText(/try signing in instead/i)).not.toBeNull();
    expect(linkTo("/signin")).not.toBeNull();
  });

  it("signup offers the sign-in screen even with no error", () => {
    render(<SignupForm />);
    expect(linkTo("/signin")).not.toBeNull();
  });

  it("a dead reset link offers the new one its own message promises", () => {
    // `ERROR_MESSAGES.invalid` says "Request a new one below", and the page's
    // token branch renders only this form — there is no "below".
    render(<ConfirmResetForm token="whatever" errorCode="invalid" />);
    expect(screen.getByText(/request a new one/i)).not.toBeNull();
    expect(linkTo("/reset")).not.toBeNull();
  });

  it("does not put the reset token into a link", () => {
    // The raw token travels in the URL and the hidden field only — a link
    // carrying it would hand it to a referrer header.
    render(<ConfirmResetForm token="a-real-token" errorCode="invalid" />);
    for (const anchor of Array.from(document.querySelectorAll("a[href]"))) {
      expect(anchor.getAttribute("href")).not.toContain("a-real-token");
    }
  });
});
