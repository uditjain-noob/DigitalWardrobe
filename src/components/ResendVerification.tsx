"use client";

import { useState } from "react";

import styles from "./account.module.css";

const ENDPOINT = "/api/auth/verify/resend";

/**
 * Every answer this control can give, in the design doc's voice: name the
 * cause, offer the fix, no apology, and nothing from a mailer or an
 * exception (NFR-5.8, NFR-4.4).
 */
const NOTICES = {
  sent: "Sent. Open the link in that email to confirm this address — it expires in 24 hours.",
  undelivered:
    "The email did not go out. Nothing is wrong with your account; try again in a few minutes.",
  limited:
    "Three verification emails have already gone out for this account in the last hour. Give it a while and try again.",
  signedOut: "This session has expired. Sign in again to send a new link.",
  unreachable:
    "Could not reach the server. Check your connection and try again.",
} as const;

type State = "idle" | "sending" | keyof typeof NOTICES;

/**
 * Sends a fresh verification link (FR-1.2).
 *
 * `POST /api/auth/verify/resend` has existed and been tested since Task 6 and
 * nothing in the UI called it, which mattered more than it looks: an
 * unverified account cannot add a single photograph — `createItemFromPhoto`
 * refuses with `not_verified` — and `/verify`'s own copy tells the user to
 * "sign in and request a new one from your account settings", a screen that
 * did not exist. An account whose first email never arrived was stranded.
 *
 * It is a `fetch` rather than a plain form POST because the route answers
 * JSON, and the one thing worth reading out of that JSON is `emailDelivered`:
 * the route reports a mailer outage on its *success* value (the provider's own
 * error string must never reach a user), so a control that checked only
 * `response.ok` would cheerfully tell somebody to go and look for an email
 * that was never sent.
 */
export function ResendVerification() {
  const [state, setState] = useState<State>("idle");

  async function send(): Promise<void> {
    // One in flight at a time. Each send spends one of three per hour, so a
    // double tap would cost a third of the budget for nothing.
    if (state === "sending") return;
    setState("sending");

    try {
      const response = await fetch(ENDPOINT, {
        method: "POST",
        // The route takes no body — the account comes from the session and
        // never from client input — so the cookie has to go with it.
        credentials: "same-origin",
      });

      if (response.status === 401) {
        setState("signedOut");
        return;
      }
      if (!response.ok) {
        // 429 is the only other refusal this route has.
        setState("limited");
        return;
      }

      const payload = (await response.json().catch(() => null)) as {
        emailDelivered?: unknown;
      } | null;
      setState(payload?.emailDelivered === false ? "undelivered" : "sent");
    } catch {
      setState("unreachable");
    }
  }

  return (
    <>
      <button
        className={styles.button}
        type="button"
        onClick={() => void send()}
        disabled={state === "sending"}
      >
        {state === "sending" ? "Sending…" : "Send the link again"}
      </button>
      {state !== "idle" && state !== "sending" ? (
        <p className={styles.notice} role="status">
          {NOTICES[state]}
        </p>
      ) : null}
    </>
  );
}
