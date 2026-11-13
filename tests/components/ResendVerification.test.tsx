// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";

import { ResendVerification } from "../../src/components/ResendVerification";

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

/** Queues what `POST /api/auth/verify/resend` answers. */
function serve(response: Response | Error): ReturnType<typeof vi.fn> {
  const fetch = vi.fn(async () => {
    if (response instanceof Error) throw response;
    return response;
  });
  vi.stubGlobal("fetch", fetch);
  return fetch;
}

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
}

function resendButton(): HTMLElement {
  return screen.getByRole("button", { name: /send.*again/i });
}

function press(): void {
  fireEvent.click(resendButton());
}

describe("ResendVerification", () => {
  it("asks the route that takes no body, with the session cookie", () => {
    // The account to resend for comes only from the session — there is no
    // address input to probe, which is what makes this safe to expose.
    const fetch = serve(json({ ok: true, emailDelivered: true }));
    render(<ResendVerification />);
    press();
    expect(fetch).toHaveBeenCalledTimes(1);
    const [url, init] = fetch.mock.calls[0] as [string, RequestInit];
    expect(url).toBe("/api/auth/verify/resend");
    expect(init.method).toBe("POST");
    expect(init.credentials).toBe("same-origin");
    expect(init.body).toBeUndefined();
  });

  it("says the link is on its way, and when it expires", async () => {
    serve(json({ ok: true, emailDelivered: true }));
    render(<ResendVerification />);
    press();
    expect(await screen.findByText(/24 hours/i)).not.toBeNull();
  });

  it("does not claim an email was sent when the mailer did not send it", async () => {
    // The route reports this on the success value rather than as an error
    // (the mailer's own message must never reach a user), so a screen that
    // only checks `response.ok` tells the user to go and look for an email
    // that does not exist.
    serve(json({ ok: true, emailDelivered: false }));
    render(<ResendVerification />);
    press();
    expect(await screen.findByText(/did not go out/i)).not.toBeNull();
    expect(screen.queryByText(/24 hours/i)).toBeNull();
  });

  it("names the limit rather than apologising, when the limit is hit", async () => {
    // Three per hour is `RESEND_RATE_LIMIT`; the sentence says the number and
    // the window rather than "something went wrong" (§2.5).
    serve(json({ error: "rate_limited" }, 429));
    render(<ResendVerification />);
    press();
    const notice = await screen.findByRole("status");
    expect(notice.textContent).toMatch(/three/i);
    expect(notice.textContent).toMatch(/last hour/i);
    expect(notice.textContent).not.toMatch(/sorry|apolog/i);
  });

  it("says the connection failed rather than showing the exception", async () => {
    serve(new TypeError("Failed to fetch"));
    render(<ResendVerification />);
    press();
    const notice = await screen.findByRole("status");
    expect(notice.textContent).toMatch(/could not reach/i);
    expect(notice.textContent).not.toMatch(/TypeError|fetch/);
  });

  it("will not fire twice while the first one is in flight", async () => {
    // Each send spends one of three per hour, so a double tap must not cost a
    // third of the budget for nothing. Both halves of the guard are in play
    // here — the control disables itself and `send` refuses to re-enter — and
    // the test is of the behaviour rather than of either mechanism: the same
    // element, pressed twice, asks once.
    const fetch = serve(json({ ok: true, emailDelivered: true }));
    render(<ResendVerification />);
    const button = resendButton();
    fireEvent.click(button);
    expect(button).toHaveProperty("disabled", true);
    fireEvent.click(button);
    await waitFor(() => expect(screen.getByRole("status")).not.toBeNull());
    expect(fetch).toHaveBeenCalledTimes(1);
  });
});
