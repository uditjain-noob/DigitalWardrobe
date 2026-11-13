import { cookies } from "next/headers";
import type { NextRequest } from "next/server";

import { env } from "../../env";
import { type SessionUser, validateSessionToken } from "./session";

/**
 * Whether the session cookie carries `Secure`, i.e. is sent over HTTPS only.
 *
 * Always true in production — a session token crossing a network in clear
 * text is the whole reason the flag exists, and production sits behind Caddy
 * with TLS.
 *
 * False in development, because `secure: true` unconditionally makes the app
 * unusable from anything but the developer's own machine, in a way that
 * looks like a different bug entirely. Browsers special-case
 * `http://localhost` and store `Secure` cookies there, but they do **not**
 * special-case a LAN address: on `http://192.168.1.21:3000` a phone silently
 * discards the cookie, so signing up appears to succeed and then every page
 * bounces back to sign-in. That is how this was found — on a phone, not in
 * any test, because every test and every local browse happens on
 * `localhost`, which is precisely the one origin where the bug cannot appear.
 *
 * Keyed off `NODE_ENV` rather than off `APP_URL`'s scheme on purpose: a typo
 * in a URL should not be able to silently turn the flag off in production.
 */
const SECURE_COOKIES = process.env.NODE_ENV === "production";

/**
 * `sameSite: 'lax'` plus Next Server Actions' built-in origin check is this
 * project's CSRF protection (NFR-4.8) — do not weaken either half of it.
 */
export async function setSessionCookie(
  token: string,
  expiresAt: Date,
): Promise<void> {
  const store = await cookies();
  store.set(env.SESSION_COOKIE_NAME, token, {
    httpOnly: true,
    secure: SECURE_COOKIES,
    sameSite: "lax",
    path: "/",
    expires: expiresAt,
  });
}

export async function clearSessionCookie(): Promise<void> {
  const store = await cookies();
  store.delete({
    name: env.SESSION_COOKIE_NAME,
    path: "/",
  });
}

/**
 * Reads the session cookie from the current request and resolves it to the
 * signed-in user, or `null` if there is no cookie or the token no longer
 * validates (unknown, expired, or revoked).
 */
export async function getCurrentUser(): Promise<SessionUser | null> {
  const store = await cookies();
  const token = store.get(env.SESSION_COOKIE_NAME)?.value;
  if (!token) {
    return null;
  }
  return validateSessionToken(token);
}

/**
 * The same resolution as `getCurrentUser`, for a route handler that already
 * has the request in hand.
 *
 * Both read one cookie and hand it to the same `validateSessionToken`, so
 * there is one session-validation path, not two. What differs is only where
 * the cookie comes from: `cookies()` reaches into Next's request-scoped
 * async storage, which exists only inside a real server request — measured,
 * calling it from Vitest throws ``Error: `cookies` was called outside a
 * request scope``. A route handler is a plain function of its `Request`, so
 * taking the cookie from the argument lets Task 12's authorisation check be
 * tested by calling the handler directly, with nothing mocked. Prefer this
 * in route handlers; `getCurrentUser` stays for server components and
 * actions, which have no request to be handed.
 */
export async function getUserForRequest(
  request: NextRequest,
): Promise<SessionUser | null> {
  const token = request.cookies.get(env.SESSION_COOKIE_NAME)?.value;
  if (!token) {
    return null;
  }
  return validateSessionToken(token);
}
