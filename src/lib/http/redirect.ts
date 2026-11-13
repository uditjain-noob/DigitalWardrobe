import { NextResponse } from "next/server";

/**
 * A 303 redirect whose `Location` is **relative**, so it lands on whatever
 * host the request actually arrived on.
 *
 * `NextResponse.redirect(new URL(path, request.url))` is the obvious thing
 * and it is wrong off `localhost`. Measured: a signup POST to
 * `http://192.168.1.21:3000/api/auth/signup` answered
 * `location: http://localhost:3000/signup?mail=pending`, because Next
 * resolves `request.url` against the server's own configured origin rather
 * than the `Host` header the client sent. On a phone that redirect points at
 * the phone, and the browser says the site cannot be reached — which is how
 * this was found, not by any test.
 *
 * Reading the `Host` header instead would also work, and is worse: a
 * `Location` built from a client-supplied header is the standard shape of a
 * host-poisoning redirect, and it would need validating against an allowlist
 * to be safe. A relative reference needs no such trust — RFC 7231 §7.1.2
 * permits it explicitly, and the browser resolves it against the URL it
 * already has.
 *
 * This is also what makes the same build work unchanged on `localhost`, on a
 * phone over the LAN, and later behind a real domain and TLS, with no
 * `APP_URL` involved. (`APP_URL` is still right for links inside *emails*,
 * where there is no request to be relative to.)
 */
export function seeOther(destination: string): NextResponse {
  return new NextResponse(null, {
    status: 303,
    headers: { Location: destination },
  });
}
