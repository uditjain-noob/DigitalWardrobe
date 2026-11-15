import { eq, sql } from "drizzle-orm";

import { db } from "../../db";
import { photos, users } from "../../db/schema";
import { env } from "../../env";
import { err, ok, type Result } from "../../shared/result";
import { isCapExempt } from "./exempt";

/**
 * The storage half of NFR-7.3's per-account caps: a maximum number of stored
 * bytes per account (`MAX_STORAGE_BYTES_PER_ACCOUNT`), exemptable for the
 * author's own account (`CAP_EXEMPT_EMAILS`).
 *
 * **This is not all of HARDENING H1.** H1 is `checkCaps` — the storage cap
 * *and* the item cap, wired into the capture path's marked seam in
 * `prepareStoredMaster` and into `restoreItem`. That remains parked and
 * milestone 2's, and those seams are still where they were. What is here is
 * the storage half, written because plan 4 Task 4 needs it for a reason the
 * garment path does not share:
 *
 * **a cover photograph has no row, so nothing can ever count it after the
 * fact.** Garment bytes are recorded on a `photos` row, so an uncapped
 * upload today is still measurable tomorrow and a cap switched on later sees
 * every byte already stored. A cover is deliberately not a row at all (see
 * `outfits.cover_photo_id`), so the only moment its bytes can be weighed is
 * the moment they are about to be written. A seam here would not be a seam;
 * it would be a hole that closes over.
 *
 * **What it counts, and the gap that follows.** `used` is the sum of
 * `original_bytes + display_bytes + thumb_bytes` over the account's `photos`
 * rows — every garment photograph, and nothing else. Cover bytes are
 * therefore **not** counted once stored: an account can hold
 * `MAX_OUTFITS_PER_ACCOUNT` covers of two renditions each that this function
 * never sees. Bounded, not unbounded, and the bound is measured rather than
 * guessed: the largest display-plus-thumb pair this app can produce is
 * **643,997 bytes** (`renderDisplay` + `renderThumbnail` of the 12.2 MP
 * `large-15mb.jpg` fixture — 632,787 + 11,210; the other fixtures are all
 * under 5 KB), so at the configured 500 outfits the uncounted ceiling is
 * ~322 MB against a 5 GiB cap, about 6%. It cannot be closed without
 * somewhere to record the number, which means a column or a table — a schema
 * change, so it is recorded for HARDENING rather than taken here.
 *
 * **Count-then-insert**, like `outfit-caps.ts` and `vocab-caps.ts`: two
 * concurrent uploads can both see the last free headroom and land over the
 * cap by one upload's worth. The same bound HARDENING H25 records, for the
 * same reason — the overshoot is bounded by in-flight requests, and the
 * alternatives make every upload pay for a race one person pressing a button
 * twice cannot usefully win.
 */

/**
 * The account's email and how many stored bytes it holds, in one statement.
 *
 * A `left join` aggregate rather than a correlated subquery, which is a
 * measurement and not a preference — `vocab-caps.ts`' `tagTypeUsage` carries
 * the argument: inside a single-table `select`, Drizzle renders a subquery's
 * column references unqualified, which is valid SQL that silently matches
 * nothing, and the cap then never fires.
 *
 * `coalesce` twice, at two different levels, and both are load-bearing:
 * inside the sum because `display_bytes` and `thumb_bytes` are null until the
 * worker has rendered them (and `x + null` is null in SQL, which would make
 * one pending photograph erase the whole account's usage), and around the sum
 * because `sum()` over no rows is null — the state every new account is in.
 *
 * No row at all means no such user, which the caller reads as "nothing to
 * cap": a cap check is the wrong place to invent an error for a user id that
 * does not exist, and every write that follows is scoped by that id anyway.
 */
async function storageUsage(
  userId: string,
): Promise<{ email: string; used: number } | null> {
  const [row] = await db
    .select({
      email: users.email,
      used: sql<string>`coalesce(sum(
        coalesce(${photos.originalBytes}, 0)
        + coalesce(${photos.displayBytes}, 0)
        + coalesce(${photos.thumbBytes}, 0)
      ), 0)`,
    })
    .from(users)
    .leftJoin(photos, eq(photos.userId, users.id))
    .where(eq(users.id, userId))
    .groupBy(users.id);
  return row === undefined
    ? null
    : { email: row.email, used: Number(row.used) };
}

/**
 * Refuses `addingBytes` more stored bytes when they would take the account
 * past `MAX_STORAGE_BYTES_PER_ACCOUNT`.
 *
 * Asked **before** the bytes are written and with the *stored* size, not the
 * uploaded one: the point of a cap is to not store the bytes, and what is
 * charged is what is kept (NFR-3.2 renders every rendition down from the
 * upload).
 *
 * Landing exactly on the cap is allowed and the next byte is not, which is
 * the reading that makes the number mean what it says.
 */
export async function checkStorageCap(input: {
  userId: string;
  addingBytes: number;
}): Promise<Result<void, "storage_cap_reached">> {
  const usage = await storageUsage(input.userId);
  if (usage === null || isCapExempt(usage.email)) {
    return ok(undefined);
  }
  return usage.used + input.addingBytes > env.MAX_STORAGE_BYTES_PER_ACCOUNT
    ? err("storage_cap_reached")
    : ok(undefined);
}
