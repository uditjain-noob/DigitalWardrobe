import { eq, sql } from "drizzle-orm";
import { beforeEach, describe, expect, it } from "vitest";

import { db } from "../../../src/db";
import { items, photos, users } from "../../../src/db/schema";
import { MAX_PAGE_SIZE } from "../../../src/features/items/list";
import { queryItems } from "../../../src/features/query/sql";
import { resolvePhotoUrl } from "../../../src/features/photos/resolve";
import { resetTestDb } from "../../helpers/db";

async function createUser(email: string): Promise<string> {
  const [row] = await db
    .insert(users)
    .values({
      email,
      passwordHash: "not-a-real-hash",
      emailVerifiedAt: new Date(),
    })
    .returning({ id: users.id });
  return row.id;
}

type ItemOptions = {
  name?: string | null;
  /**
   * A Postgres `timestamptz` literal, written out to the microsecond.
   *
   * Deliberately a string rather than a `Date`: `created_at` is
   * microsecond-precision in Postgres and a JS `Date` is not, so setting it
   * through the driver would quietly round every fixture to a millisecond
   * and make the sub-millisecond pagination case below unwritable.
   */
  createdAt?: string;
  /** The primary photo's status, or `none` for an item with no photo. */
  photo?: "pending" | "ready" | "failed" | "none";
};

async function createItem(
  userId: string,
  options: ItemOptions = {},
): Promise<{ itemId: string; photoId: string | null }> {
  const [item] = await db
    .insert(items)
    .values({ userId, name: options.name ?? null })
    .returning({ id: items.id });

  const status = options.photo ?? "ready";
  let photoId: string | null = null;
  if (status !== "none") {
    const [photo] = await db
      .insert(photos)
      .values({
        userId,
        itemId: item.id,
        originalBytes: 2_169_105,
        // The worker records these in the same update that marks a photo
        // `ready`, so only a ready photo has a thumb.
        thumbBytes: status === "ready" ? 18_432 : null,
        status,
      })
      .returning({ id: photos.id });
    photoId = photo.id;
    await db
      .update(items)
      .set({ primaryPhotoId: photoId })
      .where(eq(items.id, item.id));
  }

  if (options.createdAt !== undefined) {
    await db.execute(
      sql`update items set created_at = ${options.createdAt}::timestamptz where id = ${item.id}::uuid`,
    );
  }

  return { itemId: item.id, photoId };
}

/** Walks every page from the start, returning the ids in the order seen. */
async function drain(
  userId: string,
  limit: number,
): Promise<{ ids: string[]; pages: number }> {
  const ids: string[] = [];
  let cursor: string | undefined;
  let pages = 0;
  // Bounded so a cursor that never advances fails as a test rather than
  // hanging the suite.
  for (; pages < 50; pages++) {
    const page = await wardrobe({ userId, limit, cursor });
    ids.push(...page.items.map((item) => item.id));
    if (page.nextCursor === null) {
      pages++;
      break;
    }
    cursor = page.nextCursor;
  }
  return { ids, pages };
}

/**
 * The wardrobe grid — `queryItems` with nothing applied.
 *
 * These are plan 1 Task 13's twelve `listItems` tests, unchanged except for
 * this one call. `listItems` was replaced at plan 2 Task 6 rather than left
 * beside `queryItems`, so these assertions now hold the filter engine to
 * exactly the behaviour the grid already had: the ordering, the cursor's two
 * hazards, the total, the summary projection, the scoping and the clamp.
 */
function wardrobe(input: { userId: string; limit: number; cursor?: string }) {
  return queryItems({ ...input, filters: [], sort: "newest" });
}

describe("the wardrobe grid", () => {
  beforeEach(async () => {
    await resetTestDb();
  });

  // FR-7.1
  it("returns newest first", async () => {
    const userId = await createUser("newest@example.com");
    const oldest = await createItem(userId, {
      createdAt: "2026-11-01 09:00:00+00",
    });
    const older = await createItem(userId, {
      createdAt: "2026-11-02 09:00:00+00",
    });
    const newest = await createItem(userId, {
      createdAt: "2026-11-03 09:00:00+00",
    });

    const page = await wardrobe({ userId, limit: 10 });

    expect(page.items.map((item) => item.id)).toEqual([
      newest.itemId,
      older.itemId,
      oldest.itemId,
    ]);
  });

  it("paginates by cursor without repeating or skipping an item", async () => {
    const userId = await createUser("cursor@example.com");
    // a is oldest, e is newest.
    const created = [];
    for (let day = 1; day <= 5; day++) {
      created.push(
        (
          await createItem(userId, {
            createdAt: `2026-11-0${day} 09:00:00+00`,
          })
        ).itemId,
      );
    }
    const [a, b, c, d, e] = created;

    const first = await wardrobe({ userId, limit: 2 });
    expect(first.items.map((item) => item.id)).toEqual([e, d]);
    expect(first.nextCursor).not.toBeNull();

    // The concurrent insert this test exists for: a *newer* item arrives
    // between the two page reads. Under `offset 2` the second page would
    // come back as [d, c] — repeating d and, over the whole walk, never
    // returning a. The cursor is positional, so the window cannot shift.
    const intruder = await createItem(userId, {
      createdAt: "2026-11-06 09:00:00+00",
    });

    const second = await wardrobe({
      userId,
      limit: 2,
      cursor: first.nextCursor ?? undefined,
    });
    expect(second.items.map((item) => item.id)).toEqual([c, b]);

    const third = await wardrobe({
      userId,
      limit: 2,
      cursor: second.nextCursor ?? undefined,
    });
    expect(third.items.map((item) => item.id)).toEqual([a]);
    expect(third.nextCursor).toBeNull();

    const seen = [...first.items, ...second.items, ...third.items].map(
      (item) => item.id,
    );
    expect(seen).toEqual([e, d, c, b, a]);
    expect(new Set(seen).size).toBe(seen.length);
    // The item inserted mid-walk is newer than where the walk already was,
    // so it belongs to a page that has been passed. It must not appear, and
    // it must not have displaced anything.
    expect(seen).not.toContain(intruder.itemId);
  });

  /**
   * Two hazards that a `(createdAt, id)` cursor only survives if it is built
   * carefully, both measured against this Postgres:
   *
   * - `created_at` is microsecond-precision and `pg` parses it into a JS
   *   `Date`, which is millisecond-precision. A cursor round-tripped through
   *   a `Date` becomes `10:00:00.123` for a row stored at `10:00:00.123456`,
   *   and `(created_at, id) < (cursor)` then does not exclude that row — so
   *   it comes back on the next page. Verified directly against the
   *   database: the comparison returns false.
   * - `now()` is the *transaction* timestamp, so every row inserted by one
   *   statement — which is how a bulk import writes — carries the identical
   *   `created_at`. Without the id in the cursor, the whole tied block
   *   repeats forever.
   */
  it("paginates rows that tie, and rows that differ only below a millisecond", async () => {
    const userId = await createUser("ties@example.com");
    const tied = [];
    for (let i = 0; i < 3; i++) {
      tied.push(
        (await createItem(userId, { createdAt: "2026-11-05 12:00:00.5+00" }))
          .itemId,
      );
    }
    const submilli = [];
    for (const micros of ["250001", "250002", "250003"]) {
      submilli.push(
        (
          await createItem(userId, {
            createdAt: `2026-11-05 12:00:00.${micros}+00`,
          })
        ).itemId,
      );
    }

    const { ids, pages } = await drain(userId, 2);

    expect(ids).toHaveLength(6);
    expect(new Set(ids).size).toBe(6);
    expect([...ids].sort()).toEqual([...tied, ...submilli].sort());
    expect(pages).toBe(3);
    // The tied block is newer than the sub-millisecond block, so ordering
    // still holds across the tie — the tiebreak orders within it, it does
    // not scramble the list.
    expect(ids.slice(0, 3).sort()).toEqual([...tied].sort());
  });

  it("reports total independently of the page size", async () => {
    const userId = await createUser("total@example.com");
    for (let i = 0; i < 30; i++) {
      await createItem(userId, {
        createdAt: `2026-11-05 12:00:00.${String(i).padStart(6, "0")}+00`,
      });
    }

    const small = await wardrobe({ userId, limit: 5 });
    expect(small.items).toHaveLength(5);
    expect(small.total).toBe(30);

    const large = await wardrobe({ userId, limit: MAX_PAGE_SIZE });
    expect(large.items).toHaveLength(30);
    expect(large.total).toBe(30);

    // And it is still the count of *this* user's items on a later page, not
    // a count of what is left to read.
    const later = await wardrobe({
      userId,
      limit: 5,
      cursor: small.nextCursor ?? undefined,
    });
    expect(later.total).toBe(30);
  });

  // FR-4.8
  it("marks a pending photo as processing, and a ready or failed one as not", async () => {
    const userId = await createUser("processing@example.com");
    const pending = await createItem(userId, {
      photo: "pending",
      createdAt: "2026-11-01 09:00:00+00",
    });
    const ready = await createItem(userId, {
      photo: "ready",
      createdAt: "2026-11-02 09:00:00+00",
    });
    const failed = await createItem(userId, {
      photo: "failed",
      createdAt: "2026-11-03 09:00:00+00",
    });

    const page = await wardrobe({ userId, limit: 10 });
    const processing = new Map(
      page.items.map((item) => [item.id, item.processing]),
    );

    expect(processing.get(pending.itemId)).toBe(true);
    // A photo that ended `failed` is finished, not in flight. Showing it as
    // processing would promise the user a thumbnail that is never coming.
    expect(processing.get(failed.itemId)).toBe(false);
    expect(processing.get(ready.itemId)).toBe(false);
  });

  // FR-2.5, reduced until plan 2 derives the name from Category and Colour
  it("falls back to a date-based displayName when name is null", async () => {
    const userId = await createUser("names@example.com");
    const unnamed = await createItem(userId, {
      createdAt: "2026-11-03 09:00:00+00",
    });
    const named = await createItem(userId, {
      name: "Goa shirt",
      createdAt: "2026-11-04 09:00:00+00",
    });

    const page = await wardrobe({ userId, limit: 10 });
    const names = new Map(
      page.items.map((item) => [item.id, item.displayName]),
    );

    expect(names.get(named.itemId)).toBe("Goa shirt");
    expect(names.get(unnamed.itemId)).toBe("Piece added 3 November 2026");
    // Plan 2's `derivedName` keeps this shape as its last resort, so the
    // prefix is the part that has to stay stable.
    expect(names.get(unnamed.itemId)).toMatch(/^Piece added/);
    // FR-2.5's actual requirement: no item is nameless in a list.
    for (const item of page.items) {
      expect(item.displayName.length).toBeGreaterThan(0);
    }
  });

  // NFR-3.6 — the one property that must never regress in this payload
  it("builds thumbnailUrl from the stable photo route, never a signed url", async () => {
    const userId = await createUser("urls@example.com");
    const { itemId, photoId } = await createItem(userId, { photo: "ready" });

    const page = await wardrobe({ userId, limit: 10 });
    const [item] = page.items;
    expect(item.id).toBe(itemId);
    expect(item.thumbnailUrl).toBe(`/api/photos/${photoId}/thumb`);

    // Discriminating against the thing it must not be: the signed URL for
    // the same object is available right here, and it is a credential with a
    // shelf life. Nothing shaped like one may appear anywhere in the
    // payload — not under this key, not under another.
    const signed = await resolvePhotoUrl({
      userId,
      photoId: photoId ?? "",
      version: "thumb",
    });
    expect(signed.ok).toBe(true);
    if (!signed.ok) return;
    expect(signed.value.url).toContain("X-Amz-Signature");
    expect(JSON.stringify(page)).not.toContain("X-Amz");
    expect(item.thumbnailUrl).not.toContain("?");
  });

  it("still lists an item whose primary photo is gone", async () => {
    const userId = await createUser("nophoto@example.com");
    const { itemId } = await createItem(userId, { photo: "none" });

    const page = await wardrobe({ userId, limit: 10 });

    // A wardrobe is a record of what the user owns; an item with no photo
    // row is still an item they own, so dropping it from the grid would
    // silently shrink that record. (`items.primary_photo_id` is
    // `on delete set null`, which is how this state arises.)
    expect(page.items.map((item) => item.id)).toEqual([itemId]);
    expect(page.total).toBe(1);
    expect(page.items[0].thumbnailUrl).toBeNull();
    expect(page.items[0].processing).toBe(false);
  });

  // NFR-4.3
  it("returns only the requesting user's items", async () => {
    const owner = await createUser("owner@example.com");
    const stranger = await createUser("stranger@example.com");
    const fresh = await createUser("fresh@example.com");
    for (let day = 1; day <= 3; day++) {
      await createItem(owner, { createdAt: `2026-11-0${day} 09:00:00+00` });
    }

    const theirs = await wardrobe({ userId: stranger, limit: 10 });

    expect(theirs.items).toHaveLength(0);
    expect(theirs.total).toBe(0);
    // Not merely "empty": a wardrobe full of someone else's items and an
    // account that has never uploaded must be the same answer, so there is
    // nothing to compare.
    expect(theirs).toEqual(await wardrobe({ userId: fresh, limit: 10 }));
    // And the owner's own call still returns them, so the scoping is the
    // filter and not a broken query.
    expect((await wardrobe({ userId: owner, limit: 10 })).total).toBe(3);
  });

  // FR-7.7
  it("returns an empty page and total 0 for a new account", async () => {
    const userId = await createUser("empty@example.com");

    const page = await wardrobe({ userId, limit: 40 });

    expect(page).toEqual({ items: [], nextCursor: null, total: 0 });
  });

  it("clamps an out-of-range limit instead of failing", async () => {
    const userId = await createUser("limits@example.com");
    for (let i = 0; i < 3; i++) {
      await createItem(userId, {
        createdAt: `2026-11-05 12:00:00.${String(i).padStart(6, "0")}+00`,
      });
    }

    // `limit` arrives from a query string. Zero or negative would otherwise
    // reach Postgres as `limit 0` / `limit -1` — an empty page and a thrown
    // error respectively, both on a path a stranger can type.
    expect((await wardrobe({ userId, limit: 0 })).items).toHaveLength(1);
    expect((await wardrobe({ userId, limit: -5 })).items).toHaveLength(1);
    expect((await wardrobe({ userId, limit: 1_000 })).items).toHaveLength(3);
  });

  it("starts from the beginning when handed a cursor it did not issue", async () => {
    const userId = await createUser("badcursor@example.com");
    const newest = await createItem(userId, {
      createdAt: "2026-11-02 09:00:00+00",
    });
    await createItem(userId, { createdAt: "2026-11-01 09:00:00+00" });

    // A cursor is opaque and only ever comes from a previous page, so a
    // malformed one is a hand-typed query string. It must not reach the
    // database as a typed literal: `'banana'::timestamptz` raises SQLSTATE
    // 22007 and a malformed uuid raises 22P02, either of which would escape
    // as a 500.
    //
    // The last three are the ones that discriminate, and they are here
    // because the first four did not: anything without a separator is
    // rejected by the split alone, so a cursor has to *parse* and carry
    // rubbish in its halves to exercise the shape checks. Verified — with
    // those checks removed, the first four still pass and these three throw
    // from Postgres.
    const malformed = ["banana|not-a-uuid", "whatever|", "|"].map((raw) =>
      Buffer.from(raw, "utf8").toString("base64url"),
    );
    for (const cursor of ["banana", "", "!!!", "eyJhIjoxfQ", ...malformed]) {
      const page = await wardrobe({ userId, limit: 1, cursor });
      expect(page.items.map((item) => item.id)).toEqual([newest.itemId]);
      expect(page.total).toBe(2);
    }
  });
});
