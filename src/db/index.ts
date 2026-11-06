import { Pool } from "pg";
import { drizzle } from "drizzle-orm/node-postgres";

import { env } from "../env";
import * as schema from "./schema";

/**
 * How long a caller may wait for a pooled connection before the acquisition
 * fails (pg's default is `undefined`, which means "wait forever").
 *
 * Unbounded is the wrong default for this app for one measured reason: the
 * upload path (`src/features/items/create.ts`) holds an up-to-15 MiB buffer
 * while it talks to the database, and its failure path needs a *second*
 * connection while the first is being torn down. With `max: 10` and Postgres
 * *hung* rather than dead — all ten clients checked out and none of them
 * answering — an unbounded wait pins that request, and its buffer, for as
 * long as the outage lasts.
 *
 * 5,000 ms, because:
 *
 * - it is ~350x the measured cost of acquiring a fresh pooled connection on
 *   this machine (14 ms, re-review finding 1's measurement), so ordinary
 *   contention never reaches it;
 * - it matches NFR-2.3's five-second budget for the upload round trip, which
 *   is the longest a request should plausibly stay alive waiting for
 *   anything at all; and
 * - every acquisition in the app resolves a timeout to a *safe* branch. In
 *   particular `createItemFromPhoto`'s compensating delete treats a failed
 *   probe as "the row may have landed" and keeps the object, so this timeout
 *   can cost an orphaned object but never a photograph.
 */
const CONNECTION_TIMEOUT_MS = 5_000;

const pool = new Pool({
  connectionString: env.DATABASE_URL,
  connectionTimeoutMillis: CONNECTION_TIMEOUT_MS,
});

/**
 * Swallows an *asynchronous* client error — one that arrives when no query is
 * waiting for it — so that it cannot take the process down.
 *
 * Deliberately silent, and deliberately not a rethrow. node-postgres delivers
 * a connection-level error to the in-flight query when there is one, and
 * otherwise by `emit("error")` on the client; `EventEmitter` turns an
 * `emit("error")` with no listener into a throw, which for an asynchronous
 * event means an uncaught exception and process death. Measured against the
 * real Postgres in this repo, both of these killed the process before this
 * handler existed:
 *
 * - a client sitting **idle in the pool** whose backend is terminated
 *   (`pg_terminate_backend`, or any Postgres restart): pg re-emits the error
 *   on the pool, and with no `pool.on("error")` the process exited non-zero
 *   with `terminating connection due to administrator command`;
 * - a client **checked out but between statements** — the gap inside a
 *   transaction — whose backend is terminated: pg-pool removes its own idle
 *   listener while a client is checked out (`_acquireClient`), so the error
 *   has no listener at all and the FATAL 57P01 packet surfaces straight out
 *   of the socket read. This one took a whole `vitest` run down.
 *
 * That second case is the exact failure `createItemFromPhoto`'s compensating
 * delete is written for, so without this handler that logic would never get
 * to run. Hence both registrations below.
 *
 * Nothing is hidden by swallowing: a query that is in flight when the
 * connection breaks still rejects with the connection error, the client is
 * marked unqueryable so the next statement on it rejects too, and the pool
 * discards it. Only the duplicate, caller-less copy of the same news is
 * dropped. There is no logger in this project yet (NFR-4.4 will shape what it
 * may print); when there is one, this is the place to log at warn level.
 */
function ignoreAsyncClientError(): void {
  // Intentionally empty — see the doc comment above.
}

pool.on("error", ignoreAsyncClientError);
pool.on("connect", (client) => {
  client.on("error", ignoreAsyncClientError);
});

export const db = drizzle(pool, { schema });
