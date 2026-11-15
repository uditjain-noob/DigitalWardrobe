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
 * The same, for a handler that reads a request body — Task 16's upload
 * route, which takes a `multipart/form-data` POST.
 *
 * `FormData` is handed straight to `NextRequest`: `Request` serialises it and
 * sets the multipart `content-type` with its own boundary, so the handler's
 * `request.formData()` parses exactly the shape a browser's `fetch` would
 * have sent. Measured before being relied on, because a hand-written
 * multipart body with a mismatched boundary parses as empty rather than
 * failing.
 */
export function routePost(
  url: string,
  options: { body: FormData; sessionToken?: string },
): NextRequest {
  const headers = new Headers();
  if (options.sessionToken !== undefined) {
    headers.set(
      "cookie",
      `${env.SESSION_COOKIE_NAME}=${encodeURIComponent(options.sessionToken)}`,
    );
  }
  return new NextRequest(url, { method: "POST", body: options.body, headers });
}

/**
 * The same, for a handler carrying a JSON body or no body at all — plan 2
 * Task 8's `PATCH`/`DELETE /api/items/[itemId]/photos/[photoId]`, and Task
 * 13's vocabulary routes, which is where `POST` joined the list: those take
 * JSON rather than `routePost`'s `multipart/form-data`.
 *
 * `body` is stringified here rather than taken as a string so a test cannot
 * accidentally send a body the handler's `request.json()` would reject for a
 * reason the test did not mean; pass it out as a string deliberately (via
 * `JSON.parse`-unsafe input) only when malformed JSON *is* the case under
 * test.
 */
export function routeJson(
  url: string,
  options: {
    method: "POST" | "PATCH" | "DELETE" | "PUT";
    body?: unknown;
    sessionToken?: string;
  },
): NextRequest {
  const headers = new Headers();
  if (options.sessionToken !== undefined) {
    headers.set(
      "cookie",
      `${env.SESSION_COOKIE_NAME}=${encodeURIComponent(options.sessionToken)}`,
    );
  }
  if (options.body !== undefined) {
    headers.set("content-type", "application/json");
  }
  return new NextRequest(url, {
    method: options.method,
    headers,
    body: options.body === undefined ? undefined : JSON.stringify(options.body),
  });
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
