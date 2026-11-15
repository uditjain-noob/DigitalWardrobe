import { asc, eq } from "drizzle-orm";
import { beforeEach, describe, expect, it } from "vitest";

import { db } from "../../../src/db";
import { items, outfitItems, outfits, users } from "../../../src/db/schema";
import { createOutfit, getOutfit } from "../../../src/features/outfits/manage";
import {
  addPieces,
  outfitsContaining,
  removePieces,
  reorderPieces,
} from "../../../src/features/outfits/membership";
import { seedVocabulary } from "../../../src/features/vocabulary/seed";
import { resetTestDb } from "../../helpers/db";

/** A well-formed id that was never issued. */
const MISSING_UUID = "00000000-0000-4000-8000-000000000000";

/** Not an id at all — the shape that raises SQLSTATE 22P02 unguarded. */
const MALFORMED_ID = "not-a-uuid";

/**
 * **Pinned piece ids, and the reordering test is the reason.**
 *
 * `reorderPieces` writes `position`, and an assertion that the pieces come
 * back `[c, a, b]` is worthless if `[c, a, b]` is also the order the heap,
 * the ids or `created_at` would give. These three are inserted in the order
 * a, b, c, ascend in that same order as uuids, and the outfit is built in
 * that same order too — so the expected order below differs from insertion
 * order, from id order, from `created_at` order *and* from the order stored
 * before the reorder, all at once. An implementation that wrote no positions
 * at all would return `[a, b, c]` and fail.
 */
const PIECE_IDS = {
  a: "11111111-1111-4111-8111-111111111111",
  b: "22222222-2222-4222-8222-222222222222",
  c: "33333333-3333-4333-8333-333333333333",
  /**
   * Two more, for the same reason one step along: `addPieces` takes an
   * **array** (the Phase 2 seam), so the order several pieces arrive in is
   * part of its contract. These are inserted d, e and added e, d — so the
   * expected tail differs from insertion order and from id order at once.
   */
  d: "44444444-4444-4444-8444-444444444444",
  e: "55555555-5555-4555-8555-555555555555",
} as const;

async function createUser(email: string): Promise<string> {
  const [row] = await db
    .insert(users)
    .values({
      email,
      passwordHash: "not-a-real-hash",
      emailVerifiedAt: new Date(),
    })
    .returning({ id: users.id });
  await seedVocabulary(row.id);
  return row.id;
}

/**
 * A piece, straight into `items` — no photograph and no upload, for
 * `manage.test.ts`' reason: what these tests need is a row with an owner, and
 * `createItemFromPhoto` would add an object store and a worker stub to every
 * one of them.
 */
async function insertItem(userId: string, id?: string): Promise<string> {
  const [row] = await db
    .insert(items)
    .values(id === undefined ? { userId } : { id, userId })
    .returning({ id: items.id });
  return row.id;
}

async function insertItems(userId: string, count: number): Promise<string[]> {
  const ids: string[] = [];
  for (let index = 0; index < count; index++) {
    ids.push(await insertItem(userId));
  }
  return ids;
}

/** The membership rows of one outfit, in stored order. */
async function membership(
  outfitId: string,
): Promise<Array<{ itemId: string; position: number }>> {
  return db
    .select({ itemId: outfitItems.itemId, position: outfitItems.position })
    .from(outfitItems)
    .where(eq(outfitItems.outfitId, outfitId))
    .orderBy(asc(outfitItems.position), asc(outfitItems.itemId));
}

/** The stored positions on their own — dense means exactly `0 … n-1`. */
async function positions(outfitId: string): Promise<number[]> {
  return (await membership(outfitId)).map((row) => row.position);
}

async function makeOutfit(userId: string, itemIds: string[]): Promise<string> {
  const created = await createOutfit({ userId, itemIds });
  if (!created.ok) {
    throw new Error(`fixture failed to create an outfit: ${created.error}`);
  }
  return created.value.outfitId;
}

/** Forces a row's creation timestamp, so the library order is assertable. */
async function backdateOutfit(outfitId: string, when: Date): Promise<void> {
  await db
    .update(outfits)
    .set({ createdAt: when })
    .where(eq(outfits.id, outfitId));
}

describe("outfit membership", () => {
  let userId: string;
  let strangerId: string;

  beforeEach(async () => {
    await resetTestDb();
    userId = await createUser("owner@example.com");
    strangerId = await createUser("stranger@example.com");
  });

  // FR-9.6
  it("adds a piece to an existing outfit", async () => {
    const [a, b, c] = await insertItems(userId, 3);
    const outfitId = await makeOutfit(userId, [a, b, c]);

    // Adding nothing is an `ok` no-op, not an error and not a write.
    const nothing = await addPieces({ userId, outfitId, itemIds: [] });
    expect(nothing).toEqual({ ok: true, value: undefined });
    expect(await membership(outfitId)).toHaveLength(3);

    const d = await insertItem(userId, PIECE_IDS.d);
    const e = await insertItem(userId, PIECE_IDS.e);

    // Two at once, in the order the caller gave rather than the order they
    // were created or the order their ids sort in — `addPieces` takes an
    // array because FR-10's flow proposes several pieces at a time.
    const several = await addPieces({ userId, outfitId, itemIds: [e, d] });
    expect(several.ok).toBe(true);

    const pieces = await membership(outfitId);
    expect(pieces).toHaveLength(5);
    // Appended at the end, at dense positions — not inserted at 0, and not
    // left at the column default, which would tie with `a`.
    expect(pieces).toEqual([
      { itemId: a, position: 0 },
      { itemId: b, position: 1 },
      { itemId: c, position: 2 },
      { itemId: e, position: 3 },
      { itemId: d, position: 4 },
    ]);
    // And the read path agrees, in the same order.
    const read = await getOutfit({ userId, outfitId });
    expect(read.ok && read.value.items.map((item) => item.id)).toEqual([
      a,
      b,
      c,
      e,
      d,
    ]);
  });

  it("adding a piece already in the outfit is idempotent", async () => {
    const [a, b, c] = await insertItems(userId, 3);
    const outfitId = await makeOutfit(userId, [a, b, c]);
    const before = await membership(outfitId);

    // Once on its own, then beside a genuinely new piece that is itself a
    // repeat — the shape a builder sends when it re-submits its whole list.
    const again = await addPieces({ userId, outfitId, itemIds: [b] });
    expect(again.ok).toBe(true);
    const whole = await addPieces({ userId, outfitId, itemIds: [a, b, c] });
    expect(whole.ok).toBe(true);
    // The same piece named twice in one call must not land twice either.
    const twice = await addPieces({ userId, outfitId, itemIds: [b, b] });
    expect(twice.ok).toBe(true);

    const pieces = await membership(outfitId);
    expect(pieces).toHaveLength(3);
    // Not just the count: the positions are still dense *and* unchanged, so
    // a re-add cannot quietly renumber the board — `b` must not move to the
    // end, and nothing may be left sparse by a skipped append.
    expect(pieces).toEqual(before);
    expect(pieces).toEqual([
      { itemId: a, position: 0 },
      { itemId: b, position: 1 },
      { itemId: c, position: 2 },
    ]);
  });

  it("removes a piece", async () => {
    const [a, b, c, d] = await insertItems(userId, 4);
    const outfitId = await makeOutfit(userId, [a, b, c, d]);
    const theirs = await insertItem(strangerId);

    // The **middle** piece, so the positions left behind are 0, 2, 3 unless
    // they are genuinely reassigned.
    const removed = await removePieces({ userId, outfitId, itemIds: [b] });
    expect(removed.ok).toBe(true);
    expect(await membership(outfitId)).toEqual([
      { itemId: a, position: 0 },
      { itemId: c, position: 1 },
      { itemId: d, position: 2 },
    ]);

    // A request mixing a piece that is in the outfit with ids that are not —
    // somebody else's, never issued, and not an id at all. The member goes,
    // the rest are ignored, and none of them reaches a `uuid` column on the
    // way (SQLSTATE 22P02 would surface here as a thrown error).
    const mixed = await removePieces({
      userId,
      outfitId,
      itemIds: [c, theirs, MISSING_UUID, MALFORMED_ID],
    });
    expect(mixed).toEqual({ ok: true, value: undefined });
    const pieces = await membership(outfitId);
    expect(pieces).toEqual([
      { itemId: a, position: 0 },
      { itemId: d, position: 1 },
    ]);
    // The pieces themselves are untouched: this is a membership write.
    expect(await db.select().from(items)).toHaveLength(5);

    // Removing nothing — every id a non-member, including a piece that was
    // already removed, which is what a retried request looks like — is an
    // `ok` no-op rather than a refusal, even though the outfit is now at
    // FR-9.3's floor and so cannot afford a real removal.
    for (const itemId of [theirs, MISSING_UUID, MALFORMED_ID, b, c]) {
      expect(
        await removePieces({ userId, outfitId, itemIds: [itemId] }),
      ).toEqual({ ok: true, value: undefined });
    }
    expect(await membership(outfitId)).toEqual(pieces);
  });

  // FR-9.3
  it("refuses a removal that would leave fewer than two", async () => {
    const [a, b, c] = await insertItems(userId, 3);
    const three = await makeOutfit(userId, [a, b, c]);

    // One short of the floor is allowed: three minus one is exactly two, and
    // a floor that was off by one in that direction would refuse this.
    const toTwo = await removePieces({ userId, outfitId: three, itemIds: [c] });
    expect(toTwo.ok).toBe(true);
    expect(await membership(three)).toEqual([
      { itemId: a, position: 0 },
      { itemId: b, position: 1 },
    ]);

    // The outfit is now genuinely at the floor, so the next removal is the
    // one FR-9.3 forbids — one piece at a time, and both at once.
    const toOne = await removePieces({ userId, outfitId: three, itemIds: [b] });
    expect(toOne).toEqual({ ok: false, error: "would_leave_too_few" });
    const toNone = await removePieces({
      userId,
      outfitId: three,
      itemIds: [a, b],
    });
    expect(toNone).toEqual({ ok: false, error: "would_leave_too_few" });

    // Refused means nothing was written, not "written and reported".
    expect(await membership(three)).toEqual([
      { itemId: a, position: 0 },
      { itemId: b, position: 1 },
    ]);

    // **An outfit already below the floor** — the state Review Focus 2
    // describes, reached the only legitimate way: `b` is deleted for good, so
    // the membership row cascades and one piece is left. A removal that takes
    // something is still refused, and a removal that takes *nothing* is still
    // `ok`: the floor is a rule about what a removal may do, not a state the
    // outfit has to be in before it may be asked anything.
    await db.delete(items).where(eq(items.id, b));
    expect(await membership(three)).toEqual([{ itemId: a, position: 0 }]);
    expect(
      await removePieces({ userId, outfitId: three, itemIds: [a] }),
    ).toEqual(
      { ok: false, error: "would_leave_too_few" },
    );
    expect(
      await removePieces({ userId, outfitId: three, itemIds: [c] }),
    ).toEqual(
      { ok: true, value: undefined },
    );
    expect(
      await removePieces({ userId, outfitId: three, itemIds: [] }),
    ).toEqual(
      { ok: true, value: undefined },
    );
    expect(await membership(three)).toEqual([{ itemId: a, position: 0 }]);
  });

  it("reorders pieces", async () => {
    const a = await insertItem(userId, PIECE_IDS.a);
    const b = await insertItem(userId, PIECE_IDS.b);
    const c = await insertItem(userId, PIECE_IDS.c);
    // Built a, b, c — so the stored order before the reorder is also the
    // insertion order, the id order and the `created_at` order.
    const outfitId = await makeOutfit(userId, [a, b, c]);
    // A second outfit over the *same three pieces* in a different order. The
    // same piece is in any number of outfits (FR-9.3), so a position write
    // that was scoped by `item_id` alone would renumber this one too — and
    // the user would open an outfit they never touched to find it rearranged.
    const other = await makeOutfit(userId, [b, c, a]);

    const reordered = await reorderPieces({
      userId,
      outfitId,
      orderedItemIds: [c, a, b],
    });
    expect(reordered.ok).toBe(true);
    expect(await membership(other)).toEqual([
      { itemId: b, position: 0 },
      { itemId: c, position: 1 },
      { itemId: a, position: 2 },
    ]);

    const ids = (await membership(outfitId)).map((row) => row.itemId);
    expect(ids).toEqual([c, a, b]);
    // Dense, because the moodboard reads position directly: slot n is the
    // piece at position n.
    expect(await positions(outfitId)).toEqual([0, 1, 2]);
    const read = await getOutfit({ userId, outfitId });
    expect(read.ok && read.value.items.map((item) => item.id)).toEqual([
      c,
      a,
      b,
    ]);
  });

  it("refuses a reorder that omits a piece", async () => {
    const [a, b, c] = await insertItems(userId, 3);
    const outfitId = await makeOutfit(userId, [a, b, c]);
    const theirs = await insertItem(strangerId);

    // Six ways to be an incomplete order, one answer: short, a duplicate
    // standing in for the missing piece (the right *length*, the wrong set),
    // a duplicate **beside** the whole set (the right set, a piece named
    // twice — the one case neither the length check nor the set check sees,
    // and the one that would write a sequence Postgres picks arbitrarily
    // between `(a, 0)` and `(a, 3)`), a piece of somebody else's, a
    // never-issued id, and an id that is not an id at all.
    const attempts = [
      [a, b],
      [a, b, a],
      [a, b, c, a],
      [a, b, theirs],
      [a, b, MISSING_UUID],
      [a, b, MALFORMED_ID],
    ];
    for (const orderedItemIds of attempts) {
      expect(
        await reorderPieces({ userId, outfitId, orderedItemIds }),
      ).toEqual({ ok: false, error: "incomplete_order" });
    }

    // Every attempt left the stored order exactly as it was.
    expect(await membership(outfitId)).toEqual([
      { itemId: a, position: 0 },
      { itemId: b, position: 1 },
      { itemId: c, position: 2 },
    ]);
    // And no attempt added the stranger's piece to the outfit.
    expect(await db.select().from(outfitItems)).toHaveLength(3);
  });

  // FR-7.11
  it("outfitsContaining lists every outfit a piece is in, with counts", async () => {
    const [shared, b, c, d] = await insertItems(userId, 4);

    // Four outfits holding the shared piece, with three different piece
    // counts, and backdated so "newest first" is an assertable order rather
    // than whatever the heap returns.
    const newest = await makeOutfit(userId, [shared, b, c]);
    const middle = await makeOutfit(userId, [shared, b]);
    const older = await makeOutfit(userId, [shared, b, c, d]);
    const oldest = await makeOutfit(userId, [shared, d]);
    await backdateOutfit(newest, new Date("2026-11-04T09:00:00Z"));
    await backdateOutfit(middle, new Date("2026-11-03T09:00:00Z"));
    await backdateOutfit(older, new Date("2026-11-02T09:00:00Z"));
    await backdateOutfit(oldest, new Date("2026-11-01T09:00:00Z"));

    // Two controls: an outfit of this account's that does **not** hold the
    // piece, and a stranger's outfit that holds a piece of their own.
    const without = await makeOutfit(userId, [b, c]);
    const [theirA, theirB] = await insertItems(strangerId, 2);
    const theirs = await makeOutfit(strangerId, [theirA, theirB]);

    const found = await outfitsContaining({ userId, itemId: shared });

    expect(found).toHaveLength(4);
    expect(found[0].pieceCount).toBe(3);
    // The whole shape, in order: the counts are per outfit rather than one
    // number repeated, the names are the derived placeholders, and neither
    // control is in the list.
    expect(found).toEqual([
      { id: newest, displayName: "Outfit, 4 November 2026", pieceCount: 3 },
      { id: middle, displayName: "Outfit, 3 November 2026", pieceCount: 2 },
      { id: older, displayName: "Outfit, 2 November 2026", pieceCount: 4 },
      { id: oldest, displayName: "Outfit, 1 November 2026", pieceCount: 2 },
    ]);
    expect(found.map((outfit) => outfit.id)).not.toContain(without);
    expect(found.map((outfit) => outfit.id)).not.toContain(theirs);

    // A name the user typed wins over the placeholder, as everywhere else.
    await db
      .update(outfits)
      .set({ name: "Sunday" })
      .where(eq(outfits.id, middle));
    const named = await outfitsContaining({ userId, itemId: shared });
    expect(named[1].displayName).toBe("Sunday");

    // A stranger asking about this account's piece, a never-issued id and an
    // id that is not an id are one answer: nothing.
    expect(
      await outfitsContaining({ userId: strangerId, itemId: shared }),
    ).toEqual([]);
    expect(await outfitsContaining({ userId, itemId: MISSING_UUID })).toEqual(
      [],
    );
    expect(await outfitsContaining({ userId, itemId: MALFORMED_ID })).toEqual(
      [],
    );
  });

  // FR-8.2 — an archived piece stays attached to its outfits.
  it("outfitsContaining includes outfits where the piece is archived", async () => {
    const [a, b] = await insertItems(userId, 2);
    const outfitId = await makeOutfit(userId, [a, b]);

    await db
      .update(items)
      .set({ archivedAt: new Date() })
      .where(eq(items.id, a));
    // The fixture has to have actually archived it, or this test is the
    // previous one again under a different name.
    const [archived] = await db
      .select({ archivedAt: items.archivedAt })
      .from(items)
      .where(eq(items.id, a));
    expect(archived.archivedAt).toBeInstanceOf(Date);

    const found = await outfitsContaining({ userId, itemId: a });
    expect(found).toHaveLength(1);
    // The count includes the archived piece too: the outfit still has two.
    expect(found[0]).toEqual({
      id: outfitId,
      displayName: expect.stringMatching(/^Outfit, /),
      pieceCount: 2,
    });

    // And an archived piece can still be added to an outfit (FR-8.2): the
    // record is of something that happened, so "restore, add, archive again"
    // must not be the way to write it.
    const [c, d] = await insertItems(userId, 2);
    const other = await makeOutfit(userId, [c, d]);
    const addedArchived = await addPieces({
      userId,
      outfitId: other,
      itemIds: [a],
    });
    expect(addedArchived.ok).toBe(true);
    expect(await outfitsContaining({ userId, itemId: a })).toHaveLength(2);
  });

  it("refuses another user's outfit", async () => {
    const [theirA, theirB] = await insertItems(strangerId, 2);
    const theirs = await makeOutfit(strangerId, [theirA, theirB]);
    const [mineA, mineB, mineC] = await insertItems(userId, 3);
    const deleted = await makeOutfit(userId, [mineA, mineB]);
    await db.delete(outfits).where(eq(outfits.id, deleted));

    // A stranger's outfit, a never-issued id, a deleted id and a malformed id
    // are one answer, from all three mutators — every argument beside the
    // outfit id is well-formed and really this account's, so nothing but the
    // outfit can be the reason for the refusal.
    const notFound = { ok: false, error: "not_found" };
    for (const outfitId of [theirs, MISSING_UUID, deleted, MALFORMED_ID]) {
      expect(
        await addPieces({ userId, outfitId, itemIds: [mineC] }),
      ).toEqual(notFound);
      expect(
        await removePieces({ userId, outfitId, itemIds: [theirA] }),
      ).toEqual(notFound);
      expect(
        await reorderPieces({
          userId,
          outfitId,
          orderedItemIds: [theirB, theirA],
        }),
      ).toEqual(notFound);
    }

    // **The outfit's refusal wins over the piece's**, so an
    // `'item_not_found'` can never be used to confirm that somebody else's
    // outfit exists: a stranger's outfit asked about a piece that does not
    // exist answers `'not_found'`, exactly as a never-issued outfit does.
    for (const outfitId of [theirs, MISSING_UUID, deleted]) {
      expect(
        await addPieces({ userId, outfitId, itemIds: [MISSING_UUID] }),
      ).toEqual(notFound);
    }

    // The one answer that is *not* `'not_found'` is the one decided from the
    // input alone, before any lookup — and it is therefore the same answer
    // for an outfit of this account's as for a stranger's, so it reveals
    // nothing either. The order of the two checks is what this pins.
    const mine = await makeOutfit(userId, [mineA, mineB]);
    for (const outfitId of [theirs, MISSING_UUID, deleted, mine]) {
      expect(
        await addPieces({ userId, outfitId, itemIds: [MALFORMED_ID] }),
      ).toEqual({ ok: false, error: "item_not_found" });
    }

    // The stranger's outfit is untouched by every attempt: same pieces, same
    // order, nothing added.
    expect(await membership(theirs)).toEqual([
      { itemId: theirA, position: 0 },
      { itemId: theirB, position: 1 },
    ]);
  });

  it("refuses adding another user's piece", async () => {
    const [a, b] = await insertItems(userId, 2);
    const outfitId = await makeOutfit(userId, [a, b]);
    const theirs = await insertItem(strangerId);
    const gone = await insertItem(userId);
    await db.delete(items).where(eq(items.id, gone));

    // A stranger's piece, a never-issued id, a deleted id and a malformed id
    // are one answer, and the outfit id is this account's own in every call,
    // so the refusal can only be about the piece.
    const itemNotFound = { ok: false, error: "item_not_found" };
    const attempts = [theirs, MISSING_UUID, gone, MALFORMED_ID];
    for (const itemId of attempts) {
      expect(await addPieces({ userId, outfitId, itemIds: [itemId] })).toEqual(
        itemNotFound,
      );
      // Beside a piece that *is* usable, so a partial write would show.
      expect(
        await addPieces({ userId, outfitId, itemIds: [itemId, a] }),
      ).toEqual(itemNotFound);
    }

    expect(await membership(outfitId)).toEqual([
      { itemId: a, position: 0 },
      { itemId: b, position: 1 },
    ]);
    // Nothing of the stranger's was written anywhere.
    expect(await db.select().from(outfitItems)).toHaveLength(2);
  });
});
