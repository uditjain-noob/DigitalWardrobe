import { randomUUID } from "node:crypto";

import { and, eq, isNull } from "drizzle-orm";

import { db } from "../../db";
import { items, photos, users } from "../../db/schema";
import { decodeUpload } from "../../lib/images/decode";
import { renderMaster } from "../../lib/images/render";
import { enqueueProcessPhoto } from "../../lib/jobs/queue";
import { getObjectStore, photoKey } from "../../lib/storage";
import { err, ok, type Result } from "../../shared/result";

/**
 * NFR-3.4's per-photo ceiling, in bytes: 15 MiB, the binary reading, which
 * is what every phone and OS means by "15 MB" for a photo. Checked before
 * the decode so that a 100 MB upload costs one length comparison rather
 * than a decoder's attention.
 *
 * Exported for plan 4 Task 4's cover upload, which is the same ceiling on the
 * same kind of request: NFR-3.4 is a limit on *a photograph*, not on a
 * garment, and a second literal is how one of the two comes to accept 20 MB.
 */
export const MAX_UPLOAD_BYTES = 15 * 1024 * 1024;

/** A SQLSTATE: five characters, digits and upper-case letters only. */
const SQLSTATE = /^[0-9A-Z]{5}$/;

/**
 * SQLSTATE classes that say "this session went away", not "the server
 * rejected this transaction". A terminated backend reports 57P01 and a
 * severed socket reports class 08, and neither tells us whether a COMMIT
 * already in flight became durable first — so neither is evidence of
 * rollback.
 *
 * The exclusion is by *class*, and that is load-bearing in a way worth
 * spelling out, because class 57 is not only session loss. It also holds
 * **57014** — `canceling statement due to statement timeout`, which is also
 * what `pg_cancel_backend` produces — and that one *is* a clean server-side
 * rollback that the compensating delete would be right to act on. Measured
 * here: `set local statement_timeout = 200` plus `pg_sleep(2)` inside
 * `db.transaction` escapes as `DatabaseError[severity=ERROR, code=57014]`,
 * which this class test throws away. So the cost of the coarse exclusion is:
 * **if anyone ever configures `statement_timeout` (or starts cancelling
 * backends), every transaction that trips it leaves an orphaned object.**
 *
 * That is acceptable only because nothing does today, and that is a
 * measurement rather than an assumption: this project's Postgres reports
 * `statement_timeout`, `lock_timeout` and
 * `idle_in_transaction_session_timeout` all `0`, and no timeout is set
 * anywhere in the repo or in `docker-compose.yml`. Whoever changes that
 * should narrow this set to the session-loss members (`57P01`/`57P02`/
 * `57P03`) at the same time, and they will only know to if this comment says
 * so.
 */
const SESSION_LOSS_CLASSES = new Set(["08", "57"]);

/**
 * Returns the SQLSTATE of a server-reported failure in `error`'s cause chain,
 * or `null` if there is no positive evidence that the server rejected the
 * transaction.
 *
 * This is the whole authorisation for the compensating delete in
 * `createItemFromPhoto`, so what counts as evidence is deliberately narrow.
 * A link qualifies when it looks like a `pg` `DatabaseError` built from a
 * real `ErrorResponse` packet:
 *
 * - a string `severity`, which is pg's `S` field. Only a server error has
 *   one, which is what keeps a Node `Error` whose `code` happens to be
 *   five upper-case characters (`EPIPE`) from reading as a SQLSTATE;
 * - a `code` of SQLSTATE shape whose class is not a session-loss class;
 * - a `severity` that is not `FATAL`/`PANIC`. pg drops the protocol's
 *   non-localised `V` field and keeps only the localised `S`, so this test is
 *   locale-dependent — but it fails in the safe direction: an unrecognised
 *   spelling reads as "not FATAL", and the worst that costs is a delete that
 *   was already authorised by a SQLSTATE outside 08/57.
 *
 *   This clause is **not** subsumed by the class test, which an earlier
 *   version of this comment claimed. Drizzle calls `pool.connect()` *inside*
 *   `db.transaction`, so a connect-time rejection lands in this `catch`, and
 *   a bad database name arrives as `DatabaseError[severity=FATAL,
 *   code=3D000]` — class `3D`, which `SESSION_LOSS_CLASSES` does not exclude.
 *   Measured. Drop the severity test and that shape starts reading as
 *   evidence of rollback.
 *
 *   What the clause buys, honestly: for every FATAL shape reproducible here
 *   the delete would in fact have been *correct* — a connect-time FATAL means
 *   `BEGIN` was never issued, and `57P01`/`25P03` mean the session died before
 *   COMMIT, so in both the rows are certainly absent. Excluding them costs an
 *   orphan, not a photograph. The severity that actually earns the exclusion
 *   is `PANIC`: Postgres turns a failure *after* the commit record into a
 *   PANIC, so a PANIC is the one severity that can accompany a durable commit.
 *   `FATAL` rides along with it because a session being torn down cannot be
 *   asked anything, which is the same reason class 57 is excluded.
 *
 * Measured against the real Postgres in this repo (`pg` 8.23.1, Drizzle
 * 0.45.4), which is what each clause is calibrated on:
 *
 * | failure | escaping chain | verdict |
 * |---|---|---|
 * | `BEFORE INSERT` trigger raising | `DrizzleQueryError` → `DatabaseError` P0001 ERROR | evidence |
 * | unique violation | → `DatabaseError` 23505 ERROR | evidence |
 * | deferred constraint failing *at* COMMIT | "Failed query: commit" → `DatabaseError` 23505 ERROR, rows gone | evidence |
 * | backend terminated mid-transaction | "Failed query: rollback" → a plain transport `Error`, **no SQLSTATE in the chain**. Three spellings, decided by a race between pg marking the client unqueryable and `ROLLBACK` reaching the wire: `Client has encountered a connection error and is not queryable`, `terminating connection due to administrator command`, `Connection terminated unexpectedly` | none |
 * | acknowledgement lost after COMMIT | `Error: Connection terminated unexpectedly` | none |
 *
 * The chain walk is bounded because a cause chain can be cyclic.
 */
function rollbackEvidence(error: unknown): string | null {
  let current = error;
  for (let depth = 0; current instanceof Error && depth < 10; depth++) {
    const { code, severity } = current as Error & {
      code?: unknown;
      severity?: unknown;
    };
    if (
      typeof severity === "string" &&
      severity !== "FATAL" &&
      severity !== "PANIC" &&
      typeof code === "string" &&
      SQLSTATE.test(code) &&
      !SESSION_LOSS_CLASSES.has(code.slice(0, 2))
    ) {
      return code;
    }
    current = current.cause;
  }
  return null;
}

export type CreateItemInput = {
  userId: string;
  bytes: Buffer;
};

export type CreateItemError =
  | "not_verified"
  | "too_large"
  | "unsupported_format"
  | "corrupt_image"
  | "image_too_large"
  // Task 13 (per-account caps, NFR-7.3) returns these two from the cap check
  // marked below.
  | "item_cap_reached"
  | "storage_cap_reached"
  // Task 16 returns this from the route, not from here: the limit is
  // `upload:<userId>`, 200/hour, and it has to be consumed before the
  // request body is read.
  | "rate_limited";

/** The master `prepareStoredMaster` stored, for the caller to write a row for. */
export type StoredMaster = {
  /** Minted here, because the object key contains it — see below. */
  photoId: string;
  /** The `original` key the bytes were written under. */
  key: string;
  /** The stored master's length, which is what `photos.originalBytes` means. */
  bytes: number;
};

/**
 * Steps 1-6 of NFR-5.2's order — everything that happens before any row
 * exists. Verify the account, check the upload's size, decode, render the
 * master, check the caps, store the master.
 *
 * Why each step is where it is:
 *
 * 1. **Verified?** An unverified address must not be able to consume storage
 *    (NFR-7.5), so this is first and costs one indexed lookup.
 * 2. **Size.** A comparison, before anything expensive.
 * 3. **Decode.** Normalises the format and is the only validation that
 *    proves the bytes are really an image (NFR-4.9). For HEIC this is also
 *    the expensive step, and it is concurrency-capped inside `decodeUpload`.
 * 4. **Render the master** (NFR-3.2). Downscaled to 2560 px on the long
 *    edge, upright, EXIF-free. Measured at 140 ms for a 12.2 MP JPEG, so it
 *    is affordable on the request path, and it is what decouples stored
 *    bytes from NFR-3.4's upload cap. Before the cap check, because the cap
 *    counts stored bytes and these are the stored bytes.
 * 5. **Caps** — Task 13's seam, marked below.
 * 6. **Store the master.** Before any row exists, so a storage failure
 *    cannot leave a row pointing at an object that is not there. The worker
 *    renders `display` and `thumb` later, which is what keeps this inside
 *    NFR-2.3's five seconds.
 *
 * It is a separate function from `createItemFromPhoto` because
 * `addPhotoToItem` (`./photos.ts`) is these same six steps attached to an
 * existing piece rather than a new one, and the two must not be able to
 * drift: every rule here is a rule about *a stored photograph*, not about *a
 * new piece*. The cap seam is the sharp edge — it is marked once, here, so
 * that filling it covers both paths. A second copy of this sequence is how an
 * account would end up able to walk past its storage cap by adding
 * photographs to a piece it already owns.
 *
 * Nothing in here writes a row, so the only thing a failure *after* it can
 * leave behind is one stored object — which is what `discardStoredMaster`
 * is for.
 */
export async function prepareStoredMaster(
  input: CreateItemInput,
): Promise<Result<StoredMaster, CreateItemError>> {
  // A deleted account, an unknown user id and an unverified address all take
  // this one path and get the same answer, so a caller cannot learn from the
  // error whether an account exists.
  const [user] = await db
    .select({ emailVerifiedAt: users.emailVerifiedAt })
    .from(users)
    .where(and(eq(users.id, input.userId), isNull(users.deletedAt)));
  if (!user || user.emailVerifiedAt === null) {
    return err("not_verified");
  }

  if (input.bytes.length > MAX_UPLOAD_BYTES) {
    return err("too_large");
  }

  const decoded = await decodeUpload(input.bytes);
  if (!decoded.ok) {
    // `DecodeError`'s three members are all members of `CreateItemError`
    // under the same names, deliberately: the reason a photo was refused is
    // the user's business and does not need translating.
    return err(decoded.error);
  }

  // NFR-3.2: what gets stored as `original` is a downscaled master, not the
  // upload. 2560 px on the long edge, upright, with the EXIF (including any
  // GPS) left behind — see `renderMaster`. Measured: the 12.2 MP
  // `large-15mb.jpg` fixture went from 15,591,647 stored bytes to 2,169,105.
  //
  // Fed `decoded.value.buffer`, never `input.bytes`. For JPEG, PNG and WebP
  // those are the same buffer; for HEIC the decoded buffer is the converted
  // JPEG, and handing sharp the HEIC instead would need libheif inside
  // sharp, which is the portability problem `heic-convert` exists to avoid.
  const master = await renderMaster(decoded.value.buffer);

  // ---------------------------------------------------------------------
  // Task 13's seam, and the only one — both `createItemFromPhoto` and
  // `addPhotoToItem` reach storage through this function. The cap check
  // belongs exactly here: after the master is rendered, because
  // `addingBytes` must be the *stored* size, and before the `put`, because
  // the point of a cap is to not store the bytes. It returns
  // `item_cap_reached` / `storage_cap_reached`, which are already in
  // `CreateItemError` above, so adding it is a two-line insertion here and
  // no change to this function's signature or to any caller:
  //
  //   const caps = await checkCaps({
  //     userId: input.userId,
  //     addingBytes: master.bytes,
  //   });
  //   if (!caps.ok) return err(caps.error);
  //
  // One thing to decide when filling it, which only matters now that a
  // second caller exists: `item_cap_reached` counts *pieces*, and
  // `addPhotoToItem` creates none — so the item half of the check is a
  // refusal that path should never produce. Pass the piece's existence in,
  // or split the two checks.
  // ---------------------------------------------------------------------

  // The id is minted here rather than taken from the row's `defaultRandom()`
  // because the object key contains it and the object is written first.
  // Deriving the key from the row instead would mean either storing the
  // bytes under a temporary key and renaming (two round trips, and a rename
  // is a copy in S3), or inserting the row before the bytes exist — which is
  // the one ordering NFR-5.2 rules out.
  const photoId = randomUUID();
  const key = photoKey(input.userId, photoId, "original");
  await getObjectStore().put(key, master.buffer, master.contentType);

  return ok({ photoId, key, bytes: master.bytes });
}

/**
 * Deletes a master written by `prepareStoredMaster` — but only when the
 * database has positively reported that it rejected the transaction that was
 * meant to reference it, and the row provably is not there.
 *
 * A rejected `db.transaction` does *not* mean the transaction rolled back,
 * and the three states are not two. Postgres commits and *then*
 * acknowledges, so a failure is one of:
 *
 *   (a) the server rejected the transaction — it really did roll back;
 *   (b) the rows are durable and only the acknowledgement was lost;
 *   (c) a COMMIT is in flight, outcome not yet decided.
 *
 * Only (a) may delete the object. (b) and (c) must keep it, because deleting
 * there leaves a committed row pointing at nothing — the state NFR-5.2
 * forbids, and strictly worse than the orphan the delete exists to avoid.
 *
 * Asking the database "is the row there?" cannot separate (a) from (c):
 * measured on this project's Postgres, `transaction_isolation` is
 * `read committed`, so a probe on another pooled connection reads an
 * in-flight COMMIT as *absent* — confidently, and wrongly. (The re-review
 * reproduced exactly that: `photos=1, objects=0`.)
 *
 * So the authorisation comes from the error instead, and the default is
 * inverted: delete only on **positive evidence of rollback**, which is a
 * server `ErrorResponse` carrying a SQLSTATE. Absence of evidence then costs
 * an orphaned object, which is recoverable, instead of a photograph, which
 * is not.
 *
 * What that trades away, enumerated rather than summarised — an earlier
 * version of this comment named one case, and there are five. Every row
 * below is a genuine rollback (or a transaction that never began) which this
 * code now keeps the object for:
 *
 *   1. the transaction's backend terminated mid-transaction — a Postgres
 *      restart, an OOM kill on the one box where Postgres shares memory
 *      with the image decoder, `pg_terminate_backend`. The common one,
 *      and the only one that *changed direction* relative to the row
 *      probe, which got it right. Measured: the escaping chain is
 *      "Failed query: rollback" wrapping one of three bare transport
 *      messages (`… is not queryable`, `terminating connection due to
 *      administrator command`, `Connection terminated unexpectedly`) with
 *      no SQLSTATE anywhere in it. Pinned by the
 *      `leaves an orphaned object …` test.
 *   2. a pool-acquisition timeout inside `db.transaction` — Drizzle calls
 *      `pool.connect()` there, so `connectionTimeoutMillis` expiring
 *      under contention lands here as a bare
 *      `Error: timeout exceeded when trying to connect`, no SQLSTATE.
 *      `BEGIN` was never issued, so the rows certainly never existed.
 *      This one is *also* new, and not because of the inversion: before
 *      `src/db/index.ts` set `connectionTimeoutMillis` the acquisition
 *      waited instead, eventually got a connection, and the probe then
 *      answered "absent" correctly. Bounding the wait bought the fix in
 *      that file and paid for it here, in orphans.
 *   3. `ECONNREFUSED`, or a connect-time server FATAL such as `3D000`,
 *      inside `db.transaction` — same shape, same "no `BEGIN`" argument.
 *      Unchanged in direction: the old probe could not reach the database
 *      either, so it also kept the object.
 *   4. `statement_timeout` or `pg_cancel_backend` → `57014`, thrown away
 *      by the class-57 exclusion. Not reachable today; see
 *      `SESSION_LOSS_CLASSES` above for why, and for what changing it
 *      would cost.
 *   5. a non-database exception thrown inside the callback — programmer
 *      error only, today. It stops being only that if the
 *      transactional-outbox note at the end of `createItemFromPhoto` is ever
 *      acted on: a pg-boss `send` failure inside the transaction is
 *      exactly this shape — real rollback, no SQLSTATE, orphan every
 *      time.
 *
 * Each costs one object of at most ~2.8 MB on the operator's storage bill,
 * is invisible to Task 13's cap (which sums `photos` rows), and is swept
 * by Task 11. Against that: across ~24 probed failure shapes there is no
 * reachable one where this code deletes a photograph whose rows survived.
 *
 * One shape this cannot see, for completeness: `COMMIT` on an
 * already-aborted transaction does not reject — Postgres answers
 * `command: ROLLBACK` — so a callback that swallowed a statement error and
 * returned normally would make the caller return `ok` with no rows at all,
 * and nothing here would run. Not reachable while a transaction callback
 * awaits all of its statements and catches nothing.
 *
 * Never throws: it is only ever called from a `catch`, and its own failure
 * must not replace the error being handled with a storage error from the
 * cleanup path.
 */
export async function discardStoredMaster(input: {
  error: unknown;
  userId: string;
  photoId: string;
  key: string;
}): Promise<void> {
  const rollback = rollbackEvidence(input.error);

  // Kept as a veto, not as the authorisation. It is the only check that
  // looks at durable state rather than at an error shape, it costs one
  // indexed read on a path that has already failed, and it covers the case
  // where the SQLSTATE reasoning above turns out to be wrong about some
  // code. A probe that cannot run resolves to "may have landed", so a
  // database that has become unreachable — or a connection acquisition that
  // hits `connectionTimeoutMillis` — keeps the object too.
  const rowLanded =
    rollback === null
      ? true
      : await db
          .select({ id: photos.id })
          .from(photos)
          // Scoped by `userId` as well as by id, per CLAUDE.md's
          // one-boundary rule. Redundant in fact — `photoId` came from
          // `randomUUID()` in `prepareStoredMaster`, so no other user's row
          // can carry it — and that is the point: the convention stays
          // mechanical rather than argued.
          .where(and(eq(photos.id, input.photoId), eq(photos.userId, input.userId)))
          .then(
            (rows) => rows.length > 0,
            () => true,
          );

  if (rollback !== null && !rowLanded) {
    // Nothing references the object and nothing ever will, so delete it —
    // but never at the cost of the real error: a failing delete leaves one
    // orphaned object, while letting its rejection escape would replace the
    // diagnosable cause with a storage error from the cleanup path.
    //
    // What an orphan actually costs, since the comment here once had it
    // backwards: it is *not* charged to the user. Task 13 sums
    // `originalBytes + displayBytes + thumbBytes` over the user's `photos`
    // rows, so an object with no row is invisible to `checkCaps` and shows
    // up only on the operator's object-storage bill. The only handle on it
    // is a key containing a `photoId` no row will ever have, so finding one
    // means listing `users/{userId}/photos/` and diffing against
    // `photos.id` — which is what Task 11's sweep does.
    await getObjectStore()
      .delete([input.key])
      .catch(() => {});
  }
}

/**
 * Creates an item from one uploaded photo (FR-2.1, FR-3.x capture path).
 *
 * The step order is NFR-5.2's whole implementation. Steps 1-6 — verify,
 * size, decode, render, caps, store — are `prepareStoredMaster`, which
 * documents why each is where it is and which `addPhotoToItem` shares. What
 * is left here is what is specific to creating a *piece*:
 *
 * 7. **Insert the item and the photo in one transaction.** Either both rows
 *    exist, with the item pointing at the photo, or neither does.
 * 8. **Enqueue.** Last, because it is the only step whose failure leaves
 *    nothing inconsistent.
 *
 * The failure directions that follow from that order: nothing before step 7
 * can leave a row behind, and the only step that can leave an object behind
 * is step 7 — so step 7 deletes the object it was given only when the
 * database has positively reported that it rejected the transaction. Any
 * other failure keeps the object: see `discardStoredMaster` for why absence
 * of evidence has to cost an orphan rather than a photograph.
 */
export async function createItemFromPhoto(
  input: CreateItemInput,
): Promise<Result<{ itemId: string; photoId: string }, CreateItemError>> {
  const prepared = await prepareStoredMaster(input);
  if (!prepared.ok) {
    return err(prepared.error);
  }
  const { photoId, key, bytes } = prepared.value;

  let itemId: string;
  try {
    itemId = await db.transaction(async (tx) => {
      const [item] = await tx
        .insert(items)
        .values({ userId: input.userId })
        .returning({ id: items.id });
      await tx.insert(photos).values({
        id: photoId,
        userId: input.userId,
        itemId: item.id,
        originalBytes: bytes,
        status: "pending",
        // `width`/`height` stay null: `decoded.value` reports pre-rotation
        // dimensions, and the worker has the post-rotation ones.
      });
      await tx
        .update(items)
        .set({ primaryPhotoId: photoId })
        .where(eq(items.id, item.id));
      return item.id;
    });
  } catch (error) {
    await discardStoredMaster({ error, userId: input.userId, photoId, key });
    throw error;
  }

  // Last, and non-fatal. Everything above is committed and consistent: the
  // item exists, its photo row exists and is `pending`, and the original is
  // stored. Failing the call here would tell the user their upload failed
  // when it did not, and they would retry and create a duplicate item —
  // which is the harm NFR-5.2 is about, in reverse. The photo stays
  // `pending`, a state the app already renders (FR-4.8).
  //
  // What then recovers it: `requeueStrandedPhotos` in `src/lib/jobs/sweep.ts`
  // re-enqueues every photo left `pending` past a threshold, so a queue
  // outage here costs a delayed thumbnail rather than a lost one. The other
  // option — enqueueing inside the transaction above, a transactional outbox
  // for free since pg-boss lives in this same Postgres — was deliberately
  // not taken: a pg-boss failure inside the callback is case 5 of
  // `discardStoredMaster`'s list (a real rollback with no SQLSTATE), so it
  // would turn every queue failure into an orphaned object that only a
  // prefix diff can find. The argument in full is at the end of
  // `src/lib/jobs/queue.ts`.
  await enqueueProcessPhoto(photoId).catch(() => {});

  return ok({ itemId, photoId });
}
