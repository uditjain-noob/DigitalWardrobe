/**
 * UUID shape, any version.
 *
 * Not validation for its own sake. `items.id`, `photos.id` and every other
 * key in this schema is a Postgres `uuid` column, so a malformed id reaches
 * the server and raises SQLSTATE 22P02 (`invalid input syntax for type
 * uuid`) — measured — which escapes a use case as a thrown error and a route
 * as a 500. That is both a crash on a path any stranger can reach and an
 * answer that distinguishes "malformed" from "not yours", so every use case
 * that takes an id from a URL or a request body checks the shape first and
 * then takes the same `not_found` path as everything else.
 */
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export function isUuid(value: string): boolean {
  return UUID.test(value);
}
