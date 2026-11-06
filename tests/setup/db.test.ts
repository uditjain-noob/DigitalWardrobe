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

/**
 * Runs `body` with this process's `uncaughtException` handling borrowed, and
 * resolves to the messages of any uncaught exceptions it produced.
 *
 * The two tests below are about errors that arrive when **no query is waiting
 * for them**. node-postgres delivers those by `emit("error")`, and an
 * `emit("error")` with no listener throws — asynchronously, out of a socket
 * read, so it is an uncaught exception and there is nothing for an ordinary
 * assertion to catch. Left to vitest, the result is `Errors 1 error` and exit
 * 1 *while the test itself prints as passed* (measured, repeatedly), which
 * fails `npm test` without pointing at anything.
 *
 * Setting vitest's own handlers aside for the length of the window is what
 * turns that into a named assertion. The handlers are restored in `finally`,
 * the borrow lasts a few hundred milliseconds, and `fileParallelism: false`
 * plus vitest's sequential-within-a-file execution mean nothing else is
 * running while it is held.
 */
async function uncaughtDuring(body: () => Promise<void>): Promise<string[]> {
  const vitestHandlers = process.listeners("uncaughtException");
  const caught: string[] = [];
  const capture = (error: unknown): void => {
    caught.push(error instanceof Error ? error.message : String(error));
  };
  process.removeAllListeners("uncaughtException");
  process.on("uncaughtException", capture);
  try {
    await body();
  } finally {
    process.off("uncaughtException", capture);
    for (const handler of vitestHandlers) {
      process.on("uncaughtException", handler);
    }
  }
  return caught;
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
  //
  // Note that the per-client handler does *not* cover this window: an idle
  // client carries two `error` listeners (ours, plus pg-pool's `idleListener`,
  // re-attached in `_release`), and the idle one re-emits on the **pool**, so
  // it is `pool.on("error")` and nothing else that keeps this from throwing.
  // Measured this round, with the per-client handler present and
  // `pool.on("error")` removed: still one uncaught
  // `terminating connection due to administrator command`.
  const victim = await pool.connect();
  const killer = await pool.connect();
  const pid = await backendPid(victim);
  victim.release();

  const uncaught = await uncaughtDuring(async () => {
    await killer.query(`select pg_terminate_backend(${pid})`);
    killer.release();
    // Long enough for the FATAL packet to reach the idle client's socket.
    await new Promise((resolve) => setTimeout(resolve, 500));
  });

  expect(
    uncaught,
    "a terminated idle pooled client raised an uncaught exception: pool.on(\"error\") in src/db/index.ts is missing",
  ).toEqual([]);

  // And the pool still works, i.e. the error was absorbed rather than leaving
  // it broken.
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

  // Read this before trusting the first half of the test name: this test does
  // **not** enter the no-listener window. Its victim has `select pg_sleep(10)`
  // in flight when the backend dies, so pg hands the FATAL to that query's
  // callback and `emit("error")` never fires at all. Measured on the version
  // of this file that had no test below: strip the per-client handler *and*
  // the two lines below, and it came back 6 passed, exit 0 — no uncaught
  // exception, nothing red. The window itself is covered behaviourally by
  // `absorbs the FATAL when a checked-out client is terminated between
  // statements`, below. What this test covers on its own is the second half of
  // its name, which is the important converse: swallowing hides nothing, and
  // an in-flight query still rejects with the database's own words.
  //
  // The two lines below are therefore redundant localisers rather than the
  // coverage — both windows now fail a named assertion in their own test — and
  // they are kept only because a `listenerCount` going red names the missing
  // registration in one line.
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

it("absorbs the FATAL when a checked-out client is terminated between statements", async () => {
  // The behavioural test for the *other* half of `src/db/index.ts`'s pool
  // protection, and the half that matters to `createItemFromPhoto`.
  //
  // Why the test above does not cover it, measured: its victim has
  // `select pg_sleep(10)` in flight when the backend dies, so pg hands the
  // FATAL to that query's callback and never calls `emit("error")` at all.
  // Measured on the version of this file that did not yet contain this test:
  // remove the per-client handler *and* the two `listenerCount` lines from
  // that test, and the file came back 6 passed, exit 0 — so it never entered
  // the no-listener window its own comment described.
  //
  // This test enters it: a client checked out and sitting **between**
  // statements, which is where a transaction spends most of its life. Read
  // from `node_modules/pg-pool/index.js` — `_acquireClient` does
  // `client.removeListener('error', idleListener)` and `_release` puts it
  // back — so for the whole duration of a checkout the only `error` listener
  // on the client is the one `src/db/index.ts` attaches on `connect`. Without
  // it, pg's `emit("error")` has nowhere to go and throws out of the socket
  // read.
  //
  // That throw is an *uncaught exception*, not a rejected promise, which is
  // why the round before this one reached for a `listenerCount` assertion
  // instead. `uncaughtDuring` is what makes it assertable; see its comment.
  const victim = await pool.connect();
  const killer = await pool.connect();
  const pid = await backendPid(victim);

  let uncaught: string[];
  try {
    uncaught = await uncaughtDuring(async () => {
      // `victim` is checked out with nothing in flight: the window.
      await killer.query(`select pg_terminate_backend(${pid})`);
      // Long enough for the FATAL packet to be read off the victim's socket.
      await new Promise((resolve) => setTimeout(resolve, 500));
    });
  } finally {
    // A truthy argument destroys the client rather than returning a broken
    // connection to the pool.
    victim.release(new Error("terminated"));
    killer.release();
  }

  expect(
    uncaught,
    "a terminated checked-out client raised an uncaught exception: the per-client client.on(\"error\") in src/db/index.ts is missing",
  ).toEqual([]);

  // And the pool still works afterwards, i.e. the handler absorbed the error
  // rather than leaving the pool in a broken state.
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
