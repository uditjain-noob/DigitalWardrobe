import { eq, sql } from "drizzle-orm";

import { db } from "../../db";
import { tagTypes, tags, users } from "../../db/schema";
import { env } from "../../env";
import { err, ok, type Result } from "../../shared/result";

/**
 * The vocabulary half of NFR-7.3's per-account caps: a maximum number of tag
 * types and a maximum number of tags, both configurable without a code change
 * (`MAX_TAG_TYPES_PER_ACCOUNT`, `MAX_TAGS_PER_ACCOUNT`) and both exemptable
 * for the author's own account (`CAP_EXEMPT_EMAILS`).
 *
 * These caps protect something different from the item and storage ones. A
 * thousandth item costs bytes on the operator's bill; a thousandth tag costs
 * almost nothing to store. What it costs is NFR-2.2 — "filtering does not
 * degrade as the user's vocabulary grows" — a promise made at the scale
 * NFR-6.1 names (50 types, 1,000 tags), not at any scale a form will accept.
 * The cap is what keeps that promise falsifiable, and being `env`-configurable
 * is how it moves once somebody measures the next range.
 *
 * On reaching a cap "existing content is never deleted or degraded"
 * (NFR-7.3): these functions only ever refuse the *next* insert.
 *
 * **Both are count-then-insert, so two concurrent creates can both see the
 * last free slot** and land one row over the cap. Deliberate at this size:
 * the overshoot is bounded by the number of simultaneous requests, it costs a
 * row rather than a bill or a photograph, and the alternatives (a constraint
 * trigger counting siblings on every insert, or a per-account advisory lock)
 * make every create pay for a race that one person pressing a button twice
 * cannot usefully win. Recorded in HARDENING.md so it stays a known bound
 * rather than an assumption.
 */

/**
 * Whether this account is exempt (NFR-7.3's "the author's own account can be
 * exempted"). Compared case-insensitively on both sides: `users.email` is
 * `citext`, so the stored address keeps whatever case it was typed in, and an
 * operator writing `Udit@Example.com` in the env file means the same account.
 */
function isExempt(email: string): boolean {
  const normalised = email.trim().toLowerCase();
  return env.CAP_EXEMPT_EMAILS.some(
    (exempt) => exempt.toLowerCase() === normalised,
  );
}

/**
 * The account's email and how many tag types it holds, in one statement.
 *
 * A `left join` aggregate rather than the obvious correlated subquery, and
 * that is a measurement rather than a preference. Written as
 * ``sql`(select count(*) from ${tagTypes} where ${tagTypes.userId} =
 * ${users.id})` `` inside a single-table `select`, Drizzle renders the column
 * references **unqualified** — `where "user_id" = "id"` — and inside that
 * subquery `"id"` is `tag_types.id`, not the outer `users.id`. It is valid
 * SQL that silently matches nothing: the count came back `0` for an account
 * holding fifty types, so the cap never fired. (The same template inside a
 * query that joins *does* get qualified, which is what makes the bug look
 * impossible until the SQL is printed.) Through the query builder the join
 * condition is qualified by construction.
 *
 * `count(tagTypes.id)` rather than `count(*)`, because the null-extended row
 * a `left join` produces for an account with no types would otherwise count
 * as one.
 *
 * No row at all means no such user. The callers read that as "nothing to
 * cap": the insert that follows fails its own foreign key, and a cap check is
 * the wrong place to invent an error for a user id that does not exist.
 */
async function tagTypeUsage(
  userId: string,
): Promise<{ email: string; used: number } | null> {
  const [row] = await db
    .select({ email: users.email, used: sql<string>`count(${tagTypes.id})` })
    .from(users)
    .leftJoin(tagTypes, eq(tagTypes.userId, users.id))
    .where(eq(users.id, userId))
    .groupBy(users.id);
  return row === undefined
    ? null
    : { email: row.email, used: Number(row.used) };
}

/** As `tagTypeUsage`, counting tags. */
async function tagUsage(
  userId: string,
): Promise<{ email: string; used: number } | null> {
  const [row] = await db
    .select({ email: users.email, used: sql<string>`count(${tags.id})` })
    .from(users)
    .leftJoin(tags, eq(tags.userId, users.id))
    .where(eq(users.id, userId))
    .groupBy(users.id);
  return row === undefined
    ? null
    : { email: row.email, used: Number(row.used) };
}

/** Refuses a new tag type when the account is at `MAX_TAG_TYPES_PER_ACCOUNT`. */
export async function checkTagTypeCap(
  userId: string,
): Promise<Result<void, "type_cap_reached">> {
  const usage = await tagTypeUsage(userId);
  if (usage === null || isExempt(usage.email)) {
    return ok(undefined);
  }
  return usage.used >= env.MAX_TAG_TYPES_PER_ACCOUNT
    ? err("type_cap_reached")
    : ok(undefined);
}

/** Refuses a new tag when the account is at `MAX_TAGS_PER_ACCOUNT`. */
export async function checkTagCap(
  userId: string,
): Promise<Result<void, "tag_cap_reached">> {
  const usage = await tagUsage(userId);
  if (usage === null || isExempt(usage.email)) {
    return ok(undefined);
  }
  return usage.used >= env.MAX_TAGS_PER_ACCOUNT
    ? err("tag_cap_reached")
    : ok(undefined);
}
