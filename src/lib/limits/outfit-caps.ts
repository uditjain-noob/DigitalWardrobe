import { eq, sql } from "drizzle-orm";

import { db } from "../../db";
import { outfits, users } from "../../db/schema";
import { env } from "../../env";
import { err, ok, type Result } from "../../shared/result";
import { isCapExempt } from "./exempt";

/**
 * The outfit half of NFR-7.3's per-account caps: a maximum number of outfits,
 * configurable without a code change (`MAX_OUTFITS_PER_ACCOUNT`) and
 * exemptable for the author's own account (`CAP_EXEMPT_EMAILS`).
 *
 * **What it protects is NFR-6.2, not the bill.** An outfit row is a handful of
 * bytes and its pieces are already paid for; a cover photograph is bytes, but
 * those are counted by the *storage* cap where they belong (plan 4 Task 4).
 * What a thousandth outfit costs is the promise that the library stays inside
 * NFR-2's targets at the scale NFR-6.1 names — "several hundred outfits per
 * account" — which is a claim about the top of a designed-for range, not about
 * any number a form will accept. The cap is what keeps it falsifiable, and
 * being env-configurable is how it moves once somebody measures the next
 * range.
 *
 * On reaching it, "existing content is never deleted or degraded" (NFR-7.3):
 * this only ever refuses the *next* outfit. An account at the cap can still
 * rename, retag, reorder and delete, and deleting is what frees a slot.
 *
 * **Count-then-insert, so two concurrent creates can both see the last free
 * slot** and land one row over the cap — the same bound `vocab-caps.ts`
 * documents and HARDENING records. Deliberate at this size: the overshoot is
 * bounded by the number of simultaneous requests and costs a row rather than
 * a bill, and the alternatives (a constraint trigger counting siblings on
 * every insert, or a per-account advisory lock) make every create pay for a
 * race one person pressing a button twice cannot usefully win.
 */

/**
 * The account's email and how many outfits it holds, in one statement.
 *
 * A `left join` aggregate rather than a correlated subquery, and that is a
 * measurement rather than a preference — `vocab-caps.ts`' `tagTypeUsage`
 * carries the whole argument: inside a single-table `select`, Drizzle renders
 * the subquery's column references unqualified, which is valid SQL that
 * silently matches nothing, and the cap then never fires.
 *
 * `count(outfits.id)` rather than `count(*)`, because the null-extended row a
 * `left join` produces for an account with no outfits would otherwise count
 * as one — and that is the state every new account is in.
 *
 * No row at all means no such user. The caller reads that as "nothing to
 * cap": the insert that follows fails its own foreign key, and a cap check is
 * the wrong place to invent an error for a user id that does not exist.
 */
async function outfitUsage(
  userId: string,
): Promise<{ email: string; used: number } | null> {
  const [row] = await db
    .select({ email: users.email, used: sql<string>`count(${outfits.id})` })
    .from(users)
    .leftJoin(outfits, eq(outfits.userId, users.id))
    .where(eq(users.id, userId))
    .groupBy(users.id);
  return row === undefined
    ? null
    : { email: row.email, used: Number(row.used) };
}

/** Refuses a new outfit when the account is at `MAX_OUTFITS_PER_ACCOUNT`. */
export async function checkOutfitCap(
  userId: string,
): Promise<Result<void, "outfit_cap_reached">> {
  const usage = await outfitUsage(userId);
  if (usage === null || isCapExempt(usage.email)) {
    return ok(undefined);
  }
  return usage.used >= env.MAX_OUTFITS_PER_ACCOUNT
    ? err("outfit_cap_reached")
    : ok(undefined);
}
