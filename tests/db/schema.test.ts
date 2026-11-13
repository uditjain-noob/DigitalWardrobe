import { sql } from "drizzle-orm";
import { beforeEach, describe, expect, it } from "vitest";

import { db } from "../../src/db";
import { emailTokens, users } from "../../src/db/schema";
import { resetTestDb } from "../helpers/db";

describe("users table", () => {
  beforeEach(async () => {
    await resetTestDb();
  });

  it("inserts a user and fills in id/createdAt defaults", async () => {
    const [row] = await db
      .insert(users)
      .values({ email: "person@example.com", passwordHash: "hash" })
      .returning();

    expect(row.id).toBeTruthy();
    expect(row.createdAt).toBeInstanceOf(Date);
    expect(row.emailVerifiedAt).toBeNull();
    expect(row.deletedAt).toBeNull();
  });

  it("rejects a second user whose email differs only by case — enforced by the database, not application code", async () => {
    await db
      .insert(users)
      .values({ email: "same@example.com", passwordHash: "hash" });

    await expect(
      db.insert(users).values({ email: "SAME@EXAMPLE.com", passwordHash: "hash" }),
    ).rejects.toThrow();
  });
});

describe("email_tokens table", () => {
  beforeEach(async () => {
    await resetTestDb();
  });

  /**
   * The sibling of `photos.status` in HARDENING H14: `purpose` is declared
   * with a Drizzle `enum`, which is a TypeScript-only narrowing that emits no
   * SQL. Every consumer treats a non-matching purpose as an unusable token,
   * so an unknown value is not a disclosure — but a token row whose purpose
   * no branch handles is a row nothing will ever consume or expire, and
   * `item_tags.source` already carries the constraint, so this is the house
   * style now. Fixed in the same migration as `photos.status`, because
   * fixing one and not the other is what leaves the next reader guessing
   * which columns are guarded.
   */
  it("refuses a token purpose the database does not know", async () => {
    const [user] = await db
      .insert(users)
      .values({ email: "tokens@example.com", passwordHash: "hash" })
      .returning({ id: users.id });
    const expiresAt = new Date(Date.now() + 60_000);

    // Raw SQL on purpose: the assertion is about the *database*, not the type.
    await expect(
      db.execute(
        sql`insert into ${emailTokens} (id, user_id, purpose, expires_at)
            values ('hash-banana', ${user.id}, 'banana', ${expiresAt.toISOString()})`,
      ),
    ).rejects.toThrow();
    await expect(
      db.insert(emailTokens).values({
        id: "hash-verify",
        userId: user.id,
        purpose: "verify",
        expiresAt,
      }),
    ).resolves.toBeDefined();
  });
});
