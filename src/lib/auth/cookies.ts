import { cookies } from "next/headers";
import type { NextRequest } from "next/server";

import { env } from "../../env";
import { type SessionUser, validateSessionToken } from "./session";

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
    secure: true,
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
