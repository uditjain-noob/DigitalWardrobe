import { NextRequest } from "next/server";

import { env } from "../../src/env";

/**
 * Route-handler test infrastructure, established at plan 1 Task 12 and meant
 * to be reused by Tasks 13 and 16.
 *
 * App Router handlers are plain functions of `(Request, { params })`, so a
 * test can call one directly and needs no running server. The one thing that
 * does *not* work outside a server is Next's request-scoped storage:
 * measured here, `cookies()` from `next/headers` throws ``Error: `cookies`
 * was called outside a request scope`` when called from Vitest. That is why
 * route handlers in this project read the session off the `NextRequest`
 * they are handed (`getUserForRequest`) rather than out of `next/headers` —
 * it keeps the handler callable with nothing mocked at all, which matters
 * more here than elsewhere because the thing under test *is* the
 * authorisation check. `NextRequest` parses a plain `Cookie` header, so the
 * session token below is a real token from `createSession`, validated
 * against the real Postgres.
 */
export function routeRequest(
  url: string,
  options: { sessionToken?: string } = {},
): NextRequest {
  const headers = new Headers();
  if (options.sessionToken !== undefined) {
    headers.set(
      "cookie",
      `${env.SESSION_COOKIE_NAME}=${encodeURIComponent(options.sessionToken)}`,
    );
  }
  return new NextRequest(url, { headers });
}

/**
 * The second argument an App Router handler receives. Next 15 passes `params`
 * as a promise, so a test has to hand over the same shape rather than a plain
 * object.
 */
export function routeContext<T extends Record<string, string>>(
  params: T,
): { params: Promise<T> } {
  return { params: Promise.resolve(params) };
}
