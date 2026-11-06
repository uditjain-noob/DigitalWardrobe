import type { Pool } from "pg";
import { sql } from "drizzle-orm";
import { expect, it } from "vitest";

import { db } from "../../src/db";
import { parseEnv } from "../../src/env";

/** The `pg.Pool` behind the Drizzle instance. */
const pool = db.$client as Pool;

/** The backend pid behind a checked-out client. */
async function backendPid(client: {
  query: (text: string) => Promise<{ rows: { pid: number }[] }>;
}): Promise<number> {
  const { rows } = await client.query("select pg_backend_pid() as pid");
  return rows[0].pid;
}

/** Every message in the rejection's `cause` chain, or "" if it resolved. */
async function causeChainOf(promise: Promise<unknown>): Promise<string> {
  const messages: string[] = [];
  let current: unknown = await promise.then(
    () => null,
    (error: unknown) => error,
  );
  while (current instanceof Error && messages.length < 10) {
    messages.push(current.message);
    current = current.cause;
  }
  return messages.join(" | ");
}

it("connects to the test database and runs migrations", async () => {
  const rows = await db.execute(sql`select 1 as ok`);
  expect(rows.rows[0].ok).toBe(1);
});

it("rejects a missing required env var", () => {
  expect(() => parseEnv({})).toThrow(/DATABASE_URL/);
});

it("bounds how long acquiring a pooled connection can wait", async () => {
  // pg's default is `undefined`, i.e. wait forever, and the upload path holds
  // an up-to-15 MiB buffer across its database calls — including a failure
  // path that needs a second connection while the first is being torn down.
  // An unbounded wait pins that request and its buffer for as long as a hung
  // Postgres stays hung. Asserted as a range rather than a literal so the
  // value can be tuned, but not to "forever" and not to something that
  // ordinary contention would trip (acquiring a fresh connection measures
  // ~14 ms here).
  const timeout = pool.options.connectionTimeoutMillis;
  expect(timeout).toBeGreaterThanOrEqual(1_000);
  expect(timeout).toBeLessThanOrEqual(15_000);
});

it("survives the backend of an idle pooled client being terminated", async () => {
  // A Postgres restart, or any `pg_terminate_backend`, delivers an error to
  // every connection the pool is holding idle. node-postgres re-emits an idle
  // client's error on the pool, and an `EventEmitter` `emit("error")` with no
  // listener *throws* — asynchronously, so it is an uncaught exception and the
  // process dies. Measured before `src/db/index.ts` had its handlers: the web
  // process and the worker both exit non-zero with `terminating connection due
  // to administrator command`, which also means the compensating delete in
  // `createItemFromPhoto` never gets to run on the very failure it is written
  // for.
  //
  // The killer is a second checked-out client rather than `db.execute`, so the
  // pool cannot hand the terminate statement the victim's own connection.
  const victim = await pool.connect();
  const killer = await pool.connect();
  const pid = await backendPid(victim);
  victim.release();

  await killer.query(`select pg_terminate_backend(${pid})`);
  killer.release();

  // Long enough for the FATAL packet to reach the idle client's socket.
  await new Promise((resolve) => setTimeout(resolve, 300));

  // Reaching this line at all is most of the assertion: without the handlers
  // the error above takes the whole process down rather than failing a test.
  const rows = await db.execute(sql`select 1 as ok`);
  expect(rows.rows[0].ok).toBe(1);
});

it("survives the backend of a checked-out client being terminated, and still rejects its query", async () => {
  // The other window, and the one that matters to `createItemFromPhoto`: a
  // client checked out and sitting between statements, which is exactly where
  // a transaction spends most of its life. pg-pool removes its own idle
  // listener for the duration of a checkout (`_acquireClient`), so a client in
  // this state has no error listener at all and the FATAL packet surfaces
  // straight out of the socket read — measured, this took down a whole vitest
  // run before `src/db/index.ts` attached a per-client handler on `connect`.
  //
  // The second half of the assertion is that swallowing hides nothing: the
  // query that was in flight when the connection broke still rejects, with
  // the database's own words.
  const victim = await pool.connect();
  const killer = await pool.connect();
  const pid = await backendPid(victim);

  // Both windows, asserted structurally as well, because the behavioural
  // failure is a *process* failure: with the handlers removed, vitest reports
  // "Uncaught Exception: terminating connection due to administrator command"
  // and exits 1 while still printing these tests as passed (measured, three
  // runs out of three). These two assertions are what points at the cause
  // rather than at the run.
  expect(pool.listenerCount("error")).toBeGreaterThan(0);
  expect(victim.listenerCount("error")).toBeGreaterThan(0);

  const inFlight = victim.query("select pg_sleep(10)");
  await killer.query(`select pg_terminate_backend(${pid})`);

  await expect(inFlight).rejects.toThrow(/terminating connection/);
  // A truthy argument destroys the client instead of returning a broken
  // connection to the pool.
  victim.release(new Error("terminated"));
  killer.release();

  await new Promise((resolve) => setTimeout(resolve, 300));
  const rows = await db.execute(sql`select 1 as ok`);
  expect(rows.rows[0].ok).toBe(1);
});

it("still surfaces an ordinary query error to its caller", async () => {
  // The handlers in `src/db/index.ts` swallow *asynchronous* client errors
  // only. A failure that belongs to a statement must keep reaching the code
  // that issued it, or every `Result`-returning use case above would start
  // reporting success on a failed write.
  // Drizzle wraps the driver's error in a `DrizzleQueryError` whose own
  // message is the failed SQL, so the database's complaint is one `cause`
  // down — and it is the complaint, not the wrapper, that proves the error
  // was not swallowed on its way here.
  expect(await causeChainOf(db.execute(sql`select 1 / 0`))).toMatch(
    /division by zero/,
  );
  expect(
    await causeChainOf(db.execute(sql`select * from wardrobe_no_such_table`)),
  ).toMatch(/does not exist/);
});
