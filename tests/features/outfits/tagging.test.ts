import { and, asc, eq } from "drizzle-orm";
import { beforeEach, describe, expect, it } from "vitest";

import { db } from "../../../src/db";
import {
  items,
  outfitTags,
  outfits,
  tagTypes,
  tags,
  users,
} from "../../../src/db/schema";
import {
  addOutfitTag,
  listOutfitTags,
  removeOutfitTag,
  replaceOutfitTag,
} from "../../../src/features/outfits/tagging";
import { createOutfit } from "../../../src/features/outfits/manage";
import { seedVocabulary } from "../../../src/features/vocabulary/seed";
import {
  deleteTag,
  mergeTags,
  updateTag,
} from "../../../src/features/vocabulary/tags";
import { resetTestDb } from "../../helpers/db";

/** A well-formed id that was never issued. */
const MISSING_UUID = "00000000-0000-4000-8000-000000000000";

/** Not an id at all — the shape that raises SQLSTATE 22P02 unguarded. */
const MALFORMED_ID = "not-a-uuid";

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
 * An outfit of two pieces, through `createOutfit` rather than straight into
 * the tables — FR-9.3's floor is its rule, and a fixture that wrote the rows
 * itself could tag an outfit that the app would never have created.
 */
async function createTwoPieceOutfit(userId: string): Promise<string> {
  const pieces = await db
    .insert(items)
    .values([{ userId }, { userId }])
    .returning({ id: items.id });
  const created = await createOutfit({
    userId,
    itemIds: pieces.map((piece) => piece.id),
  });
  if (!created.ok) {
    throw new Error(`fixture outfit refused: ${created.error}`);
  }
  return created.value.outfitId;
}

async function typeIdByName(userId: string, name: string): Promise<string> {
  const [row] = await db
    .select({ id: tagTypes.id })
    .from(tagTypes)
    .where(and(eq(tagTypes.userId, userId), eq(tagTypes.name, name)));
  if (row === undefined) {
    throw new Error(`no tag type named ${name}`);
  }
  return row.id;
}

async function tagIdByName(
  userId: string,
  tagTypeId: string,
  name: string,
): Promise<string> {
  const [row] = await db
    .select({ id: tags.id })
    .from(tags)
    .where(
      and(
        eq(tags.userId, userId),
        eq(tags.tagTypeId, tagTypeId),
        eq(tags.name, name),
      ),
    );
  if (row === undefined) {
    throw new Error(`no tag named ${name}`);
  }
  return row.id;
}

async function createTag(
  userId: string,
  tagTypeId: string,
  name: string,
): Promise<string> {
  const [row] = await db
    .insert(tags)
    .values({ userId, tagTypeId, name })
    .returning({ id: tags.id });
  return row.id;
}

async function createType(
  userId: string,
  name: string,
  overrides: {
    multiValue?: boolean;
    hidden?: boolean;
    appliesToItems?: boolean;
    appliesToOutfits?: boolean;
    position?: number;
  } = {},
): Promise<string> {
  const [row] = await db
    .insert(tagTypes)
    .values({
      userId,
      name,
      multiValue: overrides.multiValue ?? true,
      hidden: overrides.hidden ?? false,
      appliesToItems: overrides.appliesToItems ?? true,
      appliesToOutfits: overrides.appliesToOutfits ?? true,
      position: overrides.position ?? 50,
    })
    .returning({ id: tagTypes.id });
  return row.id;
}

/**
 * The links on one outfit, read straight from `outfit_tags` rather than
 * through `listOutfitTags` — so an assertion about what was *written* cannot
 * be satisfied by a bug in the read path, and the read's own rules
 * (`hidden`, `applies_to_outfits`) cannot hide a row that is really there.
 */
async function linksOnOutfit(
  outfitId: string,
): Promise<Array<{ tagId: string; source: string }>> {
  return db
    .select({ tagId: outfitTags.tagId, source: outfitTags.source })
    .from(outfitTags)
    .where(eq(outfitTags.outfitId, outfitId))
    .orderBy(asc(outfitTags.tagId));
}

/** The names an outfit carries, as the vocabulary currently spells them. */
async function tagNamesOnOutfit(outfitId: string): Promise<string[]> {
  const rows = await db
    .select({ name: tags.name })
    .from(outfitTags)
    .innerJoin(tags, eq(tags.id, outfitTags.tagId))
    .where(eq(outfitTags.outfitId, outfitId))
    .orderBy(asc(tags.name));
  return rows.map((row) => row.name);
}

/** The tag ids of one type sitting on one outfit, straight from the tables. */
async function tagsOnOutfit(
  outfitId: string,
  tagTypeId: string,
): Promise<string[]> {
  const rows = await db
    .select({ id: tags.id })
    .from(outfitTags)
    .innerJoin(tags, eq(tags.id, outfitTags.tagId))
    .where(
      and(eq(outfitTags.outfitId, outfitId), eq(tags.tagTypeId, tagTypeId)),
    )
    .orderBy(asc(tags.name), asc(tags.id));
  return rows.map((row) => row.id);
}

/**
 * Counts the statements a block sends to Postgres, by wrapping the pool's own
 * `query` for the duration — `listOutfitTags` must read the whole grouping in
 * one statement whatever the vocabulary's size (NFR-2.2), and a reading of
 * the function is not evidence of that.
 */
async function countQueries<T>(
  run: () => Promise<T>,
): Promise<{ result: T; queries: number }> {
  const client = db.$client as unknown as {
    query: (...args: never[]) => unknown;
  };
  const owned = Object.prototype.hasOwnProperty.call(client, "query");
  const original = client.query;
  let queries = 0;
  client.query = function counted(this: unknown, ...args: never[]) {
    queries += 1;
    return original.apply(this, args);
  };
  try {
    return { result: await run(), queries };
  } finally {
    if (owned) {
      client.query = original;
    } else {
      delete (client as Partial<typeof client>).query;
    }
  }
}

function groupsOf(
  result: Awaited<ReturnType<typeof listOutfitTags>>,
): Record<string, Array<{ id: string; name: string }>> {
  if (!result.ok) {
    throw new Error(`expected ok, got ${result.error}`);
  }
  return result.value;
}

describe("tagging an outfit", () => {
  let userId: string;
  let strangerId: string;
  let outfitId: string;
  /** Category: one-value, items only — FR-5.8's own example. */
  let categoryId: string;
  let shirtId: string;
  /** Style: several values, items *and* outfits. */
  let styleId: string;
  let formalId: string;
  let casualId: string;
  /** Occasion: one value, outfits only. The `needs_replace` fixture. */
  let occasionId: string;
  let weddingId: string;
  let funeralId: string;

  beforeEach(async () => {
    await resetTestDb();
    userId = await createUser("owner@example.com");
    strangerId = await createUser("stranger@example.com");
    outfitId = await createTwoPieceOutfit(userId);

    categoryId = await typeIdByName(userId, "Category");
    shirtId = await tagIdByName(userId, categoryId, "shirt");
    styleId = await typeIdByName(userId, "Style");
    formalId = await tagIdByName(userId, styleId, "formal");
    casualId = await tagIdByName(userId, styleId, "casual");

    occasionId = await createType(userId, "Occasion", {
      multiValue: false,
      appliesToItems: false,
      appliesToOutfits: true,
      position: 50,
    });
    weddingId = await createTag(userId, occasionId, "wedding");
    funeralId = await createTag(userId, occasionId, "funeral");
  });

  // FR-9.5
  it("tags an outfit from a type marked for outfits", async () => {
    const result = await addOutfitTag({ userId, outfitId, tagId: weddingId });

    expect(result.ok).toBe(true);
    expect(await linksOnOutfit(outfitId)).toEqual([
      { tagId: weddingId, source: "user" },
    ]);
  });

  // FR-5.8. The fixture's tag is a real tag in a real items-only type, so the
  // refusal cannot be `tag_not_found` wearing a different name.
  it("refuses a tag from an items-only type", async () => {
    const added = await addOutfitTag({ userId, outfitId, tagId: shirtId });
    const replaced = await replaceOutfitTag({
      userId,
      outfitId,
      tagTypeId: categoryId,
      tagId: shirtId,
    });

    expect(!added.ok && added.error).toBe("type_not_for_outfits");
    expect(!replaced.ok && replaced.error).toBe("type_not_for_outfits");
    expect(await linksOnOutfit(outfitId)).toHaveLength(0);
  });

  // The distinguishing half of the test above: a tag that is really absent
  // answers `tag_not_found`, so `type_not_for_outfits` reports the rule and
  // not merely a miss.
  it("tells an items-only type apart from a tag that is not there", async () => {
    const missing = await addOutfitTag({
      userId,
      outfitId,
      tagId: MISSING_UUID,
    });

    expect(!missing.ok && missing.error).toBe("tag_not_found");
  });

  it("accepts a tag from a both type", async () => {
    const result = await addOutfitTag({ userId, outfitId, tagId: formalId });

    expect(result.ok).toBe(true);
    expect(await tagsOnOutfit(outfitId, styleId)).toEqual([formalId]);
  });

  // FR-5.7, mirroring `addItemTag`: the user asked to *add*, and silently
  // dropping the value they already set is the thing FR-6.6 forbids.
  it("honours one-or-several on an outfit type", async () => {
    expect((await addOutfitTag({ userId, outfitId, tagId: weddingId })).ok).toBe(
      true,
    );

    const second = await addOutfitTag({ userId, outfitId, tagId: funeralId });
    expect(!second.ok && second.error).toBe("needs_replace");

    // Refused because the type is full, not because the tag was missing: the
    // same add into a several-value type lands, and `funeral` itself is a
    // real tag — proven by the replace below accepting it.
    expect((await addOutfitTag({ userId, outfitId, tagId: formalId })).ok).toBe(
      true,
    );
    expect((await addOutfitTag({ userId, outfitId, tagId: casualId })).ok).toBe(
      true,
    );
    expect(await tagsOnOutfit(outfitId, occasionId)).toEqual([weddingId]);
    expect(await tagsOnOutfit(outfitId, styleId)).toEqual([casualId, formalId]);

    const replaced = await replaceOutfitTag({
      userId,
      outfitId,
      tagTypeId: occasionId,
      tagId: funeralId,
    });
    expect(replaced.ok).toBe(true);
  });

  // Re-adding what is already there adds nothing, so there is nothing to
  // refuse — the same reading `addItemTag` takes.
  it("re-adding the same tag in a one-value type is idempotent", async () => {
    await addOutfitTag({ userId, outfitId, tagId: weddingId });

    expect((await addOutfitTag({ userId, outfitId, tagId: weddingId })).ok).toBe(
      true,
    );
    expect(await tagsOnOutfit(outfitId, occasionId)).toEqual([weddingId]);
  });

  it("replaceOutfitTag swaps a one-value type", async () => {
    await addOutfitTag({ userId, outfitId, tagId: weddingId });
    await addOutfitTag({ userId, outfitId, tagId: formalId });

    const replaced = await replaceOutfitTag({
      userId,
      outfitId,
      tagTypeId: occasionId,
      tagId: funeralId,
    });

    expect(replaced.ok).toBe(true);
    expect(await tagsOnOutfit(outfitId, occasionId)).toEqual([funeralId]);
    // Another dimension's value is untouched by a replace in this one.
    expect(await tagsOnOutfit(outfitId, styleId)).toEqual([formalId]);
  });

  it("replaceOutfitTag with null clears the type", async () => {
    await addOutfitTag({ userId, outfitId, tagId: weddingId });

    const cleared = await replaceOutfitTag({
      userId,
      outfitId,
      tagTypeId: occasionId,
      tagId: null,
    });

    expect(cleared.ok).toBe(true);
    expect(await linksOnOutfit(outfitId)).toHaveLength(0);
  });

  it("replaceOutfitTag collapses a several-value type to exactly one", async () => {
    await addOutfitTag({ userId, outfitId, tagId: formalId });
    await addOutfitTag({ userId, outfitId, tagId: casualId });

    const replaced = await replaceOutfitTag({
      userId,
      outfitId,
      tagTypeId: styleId,
      tagId: casualId,
    });

    expect(replaced.ok).toBe(true);
    expect(await tagsOnOutfit(outfitId, styleId)).toEqual([casualId]);
  });

  it("replaceOutfitTag refuses a tag that lives in another type", async () => {
    const mismatched = await replaceOutfitTag({
      userId,
      outfitId,
      tagTypeId: occasionId,
      tagId: formalId,
    });

    expect(!mismatched.ok && mismatched.error).toBe("tag_not_found");
    expect(await linksOnOutfit(outfitId)).toHaveLength(0);
  });

  it("removes one tag from an outfit, keeping the others", async () => {
    await addOutfitTag({ userId, outfitId, tagId: formalId });
    await addOutfitTag({ userId, outfitId, tagId: casualId });

    const removed = await removeOutfitTag({
      userId,
      outfitId,
      tagId: formalId,
    });

    expect(removed.ok).toBe(true);
    expect(await tagsOnOutfit(outfitId, styleId)).toEqual([casualId]);
  });

  it("removing a tag the outfit does not carry is not_found", async () => {
    const removed = await removeOutfitTag({
      userId,
      outfitId,
      tagId: formalId,
    });

    expect(removed).toEqual({ ok: false, error: "not_found" });
  });

  // FR-5.11, FR-5.12. The vocabulary is shared with pieces, and it is shared
  // by *id*: there is one row carrying the name, so a rename is a rename
  // everywhere at once rather than a sweep that can miss outfits.
  it("shares the vocabulary with items — renaming a tag renames it here", async () => {
    await addOutfitTag({ userId, outfitId, tagId: weddingId });

    const renamed = await updateTag({
      userId,
      tagId: weddingId,
      patch: { name: "voyage" },
    });

    expect(renamed.ok).toBe(true);
    expect(await tagNamesOnOutfit(outfitId)).toContain("voyage");
  });

  // FR-5.12. `outfit_tags.tag_id` cascades, which is what makes this one
  // statement in `deleteTag` rather than a sweep plan 2 would have had to
  // know about outfits to write. Task 1 could not discriminate that FK —
  // nothing it wrote deletes a tag — so this is the test that pins it.
  it("deleting a tag removes it from outfits too", async () => {
    await addOutfitTag({ userId, outfitId, tagId: weddingId });
    await addOutfitTag({ userId, outfitId, tagId: formalId });

    const deleted = await deleteTag({ userId, tagId: weddingId });

    expect(deleted.ok).toBe(true);
    expect(await tagNamesOnOutfit(outfitId)).toEqual(["formal"]);
    // The outfit itself survives losing a tag (FR-9.8's direction: the
    // cascade runs from `tags` to the link, never on to the outfit).
    expect(
      await db.select({ id: outfits.id }).from(outfits).where(eq(outfits.id, outfitId)),
    ).toHaveLength(1);
  });

  // FR-5.12. The hard case is the outfit that already carried both: the link
  // is keyed `(outfit_id, tag_id)`, so re-pointing it at the kept tag is a
  // primary-key violation unless the merge expects it.
  it("merging two tags merges them on outfits, counting a shared outfit once", async () => {
    const both = outfitId;
    const absorbedOnly = await createTwoPieceOutfit(userId);
    const keptOnly = await createTwoPieceOutfit(userId);

    await addOutfitTag({ userId, outfitId: both, tagId: formalId });
    await addOutfitTag({ userId, outfitId: both, tagId: casualId });
    await addOutfitTag({ userId, outfitId: absorbedOnly, tagId: casualId });
    await addOutfitTag({ userId, outfitId: keptOnly, tagId: formalId });

    const merged = await mergeTags({
      userId,
      keepTagId: formalId,
      absorbTagId: casualId,
    });

    expect(merged.ok).toBe(true);
    // The outfit that had both keeps one link, not two and not none.
    expect(await tagsOnOutfit(both, styleId)).toEqual([formalId]);
    // The outfit that had only the absorbed tag now carries the kept one —
    // the half a plain cascade gets wrong by dropping the link entirely.
    expect(await tagsOnOutfit(absorbedOnly, styleId)).toEqual([formalId]);
    expect(await tagsOnOutfit(keptOnly, styleId)).toEqual([formalId]);
    // Three outfits carry it afterwards: the shared one counted once.
    const carriers = await db
      .select({ outfitId: outfitTags.outfitId })
      .from(outfitTags)
      .where(eq(outfitTags.tagId, formalId));
    expect(carriers).toHaveLength(3);
  });

  it("groups listOutfitTags by type, with the type name and source", async () => {
    await addOutfitTag({ userId, outfitId, tagId: weddingId });

    const grouped = groupsOf(await listOutfitTags({ userId, outfitId }));

    expect(grouped[occasionId]).toEqual([
      {
        id: weddingId,
        userId,
        tagTypeId: occasionId,
        name: "wedding",
        description: null,
        typeName: "Occasion",
        source: "user",
      },
    ]);
  });

  // FR-5.8
  it("listOutfitTags omits types not marked for outfits", async () => {
    const keys = Object.keys(groupsOf(await listOutfitTags({ userId, outfitId })));

    expect(keys).not.toContain(categoryId);
    // And the rule is doing the work, not an empty vocabulary: the types that
    // *do* apply are keys.
    expect(keys).toContain(occasionId);
    expect(keys).toContain(styleId);
  });

  it("listOutfitTags includes outfit types the outfit has nothing in", async () => {
    const grouped = groupsOf(await listOutfitTags({ userId, outfitId }));

    expect(Object.keys(grouped)).toContain(occasionId);
    expect(grouped[occasionId]).toEqual([]);
  });

  // FR-5.4. Hiding is a reversible display choice over data that survives it,
  // so the read honours it and the write does not.
  it("listOutfitTags omits hidden types, which stay writable", async () => {
    await db
      .update(tagTypes)
      .set({ hidden: true })
      .where(eq(tagTypes.id, occasionId));

    expect((await addOutfitTag({ userId, outfitId, tagId: weddingId })).ok).toBe(
      true,
    );
    expect(
      Object.keys(groupsOf(await listOutfitTags({ userId, outfitId }))),
    ).not.toContain(occasionId);

    await db
      .update(tagTypes)
      .set({ hidden: false })
      .where(eq(tagTypes.id, occasionId));
    const grouped = groupsOf(await listOutfitTags({ userId, outfitId }));

    expect(grouped[occasionId].map((tag) => tag.id)).toEqual([weddingId]);
  });

  it("listOutfitTags answers an account with every outfit type hidden, not not_found", async () => {
    await db
      .update(tagTypes)
      .set({ hidden: true })
      .where(eq(tagTypes.userId, userId));

    expect(await listOutfitTags({ userId, outfitId })).toEqual({
      ok: true,
      value: {},
    });
  });

  // NFR-2.2: the cost is in the matching rows, not in how many dimensions the
  // account has defined.
  it("reads the whole grouping in one statement", async () => {
    for (let index = 0; index < 8; index++) {
      await createType(userId, `Extra ${index}`, { position: 60 + index });
    }
    await addOutfitTag({ userId, outfitId, tagId: weddingId });
    await addOutfitTag({ userId, outfitId, tagId: formalId });

    const { result, queries } = await countQueries(() =>
      listOutfitTags({ userId, outfitId }),
    );

    // Style, General, Occasion and the eight extras. Category, Colour and
    // Pattern are items-only.
    expect(Object.keys(groupsOf(result))).toHaveLength(11);
    expect(queries).toBe(1);
  });

  // `position`, and nothing else, decides the order (FR-5.3). The fixture is
  // built so that **three** other orderings would all give a different
  // answer: the names descend as the positions ascend, the pinned ids descend
  // as the positions ascend, and both types are created after the seeded ones.
  // Ordering by name, or by id, or by insertion is each visibly wrong here —
  // the first spelling of this test used "Aardvark" at position 1 and "Zebra"
  // at 99, and `order by lower(name)` passed it.
  it("keys listOutfitTags in the user's display order", async () => {
    const [first] = await db
      .insert(tagTypes)
      .values({
        id: "ffffffff-ffff-4fff-8fff-ffffffffffff",
        userId,
        name: "Zenith",
        appliesToOutfits: true,
        position: 1,
      })
      .returning({ id: tagTypes.id });
    const [last] = await db
      .insert(tagTypes)
      .values({
        id: "00000000-0000-4000-8000-000000000001",
        userId,
        name: "Aardvark",
        appliesToOutfits: true,
        position: 99,
      })
      .returning({ id: tagTypes.id });

    const keys = Object.keys(groupsOf(await listOutfitTags({ userId, outfitId })));

    expect(keys[0]).toBe(first.id);
    expect(keys[keys.length - 1]).toBe(last.id);
  });

  it("orders the tags inside a group by name, not by id", async () => {
    // Pinned ids that descend as the names ascend, so an ordering satisfied
    // by the id order is not the one being asserted. This project has shipped
    // four assertions resolved by a uuid coin toss.
    const multi = await createType(userId, "Mood", { position: 70 });
    const [zed] = await db
      .insert(tags)
      .values({
        id: "11111111-1111-4111-8111-111111111111",
        userId,
        tagTypeId: multi,
        name: "zed",
      })
      .returning({ id: tags.id });
    const [alpha] = await db
      .insert(tags)
      .values({
        id: "99999999-9999-4999-8999-999999999999",
        userId,
        tagTypeId: multi,
        name: "alpha",
      })
      .returning({ id: tags.id });
    await addOutfitTag({ userId, outfitId, tagId: zed.id });
    await addOutfitTag({ userId, outfitId, tagId: alpha.id });

    const grouped = groupsOf(await listOutfitTags({ userId, outfitId }));

    expect(grouped[multi].map((tag) => tag.name)).toEqual(["alpha", "zed"]);
  });

  it("reads only this outfit's tags, not the account's", async () => {
    const other = await createTwoPieceOutfit(userId);
    await addOutfitTag({ userId, outfitId, tagId: weddingId });
    await addOutfitTag({ userId, outfitId: other, tagId: formalId });

    const grouped = groupsOf(await listOutfitTags({ userId, outfitId }));

    expect(grouped[occasionId].map((tag) => tag.id)).toEqual([weddingId]);
    expect(grouped[styleId]).toEqual([]);
  });

  it("never reads another user's tags into the grouping", async () => {
    // The stranger's own vocabulary, with the same names, on their own
    // outfit: nothing of theirs may appear under this account's keys.
    const strangerOutfit = await createTwoPieceOutfit(strangerId);
    const strangerStyle = await typeIdByName(strangerId, "Style");
    const strangerFormal = await tagIdByName(strangerId, strangerStyle, "formal");
    await addOutfitTag({
      userId: strangerId,
      outfitId: strangerOutfit,
      tagId: strangerFormal,
    });

    const grouped = groupsOf(await listOutfitTags({ userId, outfitId }));

    expect(Object.keys(grouped)).not.toContain(strangerStyle);
    expect(
      Object.values(grouped)
        .flat()
        .map((tag) => tag.id),
    ).not.toContain(strangerFormal);
  });

  // NFR-4.3. Four well-formed inputs, so nothing earlier in any function can
  // reject them before the ownership check this test exists for.
  it("refuses another user's outfit or tag", async () => {
    const strangerOutfit = await createTwoPieceOutfit(strangerId);
    const strangerStyle = await typeIdByName(strangerId, "Style");
    const strangerFormal = await tagIdByName(strangerId, strangerStyle, "formal");
    const deletedOutfit = await createTwoPieceOutfit(userId);
    await db.delete(outfits).where(eq(outfits.id, deletedOutfit));

    // **The stranger's outfit is really tagged**, by the stranger. Without
    // this the `removeOutfitTag` assertion below could not fail: a delete
    // against an outfit with no links matches nothing whether or not it is
    // scoped by owner, and dropping `and o.user_id = …` left it green.
    expect(
      await addOutfitTag({
        userId: strangerId,
        outfitId: strangerOutfit,
        tagId: strangerFormal,
      }),
    ).toEqual({ ok: true, value: undefined });

    // A stranger's outfit, a never-issued id and a deleted one are one answer,
    // in one shape.
    const foreign = await addOutfitTag({
      userId,
      outfitId: strangerOutfit,
      tagId: formalId,
    });
    const missing = await addOutfitTag({
      userId,
      outfitId: MISSING_UUID,
      tagId: formalId,
    });
    const gone = await addOutfitTag({
      userId,
      outfitId: deletedOutfit,
      tagId: formalId,
    });
    expect([foreign, missing, gone]).toEqual([
      { ok: false, error: "not_found" },
      { ok: false, error: "not_found" },
      { ok: false, error: "not_found" },
    ]);

    // A stranger's *tag* on this account's own outfit is `tag_not_found`, not
    // `type_not_for_outfits` — their Style does apply to outfits, so only the
    // owner scoping can produce this answer.
    expect(
      await addOutfitTag({ userId, outfitId, tagId: strangerFormal }),
    ).toEqual({ ok: false, error: "tag_not_found" });
    expect(
      await replaceOutfitTag({
        userId,
        outfitId,
        tagTypeId: strangerStyle,
        tagId: null,
      }),
    ).toEqual({ ok: false, error: "tag_not_found" });

    // Every function, not only the first.
    expect(
      await replaceOutfitTag({
        userId,
        outfitId: strangerOutfit,
        tagTypeId: styleId,
        tagId: null,
      }),
    ).toEqual({ ok: false, error: "not_found" });
    expect(
      await removeOutfitTag({
        userId,
        outfitId: strangerOutfit,
        tagId: strangerFormal,
      }),
    ).toEqual({ ok: false, error: "not_found" });
    expect(await listOutfitTags({ userId, outfitId: strangerOutfit })).toEqual({
      ok: false,
      error: "not_found",
    });

    // Their tag is still on their outfit, and nothing of ours was written
    // into it on the way past.
    expect(await linksOnOutfit(strangerOutfit)).toEqual([
      { tagId: strangerFormal, source: "user" },
    ]);
  });

  /**
   * `tags.user_id` and `tag_types.user_id` are independent columns, and both
   * `ownedTagWithRules` and `listOutfitTags` scope on the tag's own owner as
   * well as its type's. No write path produces a row where they disagree, so
   * this fixture crafts one — without it, both clauses are invisible to the
   * suite: the type scoping alone already refuses every stranger's tag,
   * because a stranger's tag lives in a stranger's type. Dropping either
   * clause left the whole file green until this test existed.
   */
  it("never accepts or reads a tag whose own owner is somebody else", async () => {
    const [smuggled] = await db
      .insert(tags)
      .values({ userId: strangerId, tagTypeId: styleId, name: "smuggled" })
      .returning({ id: tags.id });

    expect(await addOutfitTag({ userId, outfitId, tagId: smuggled.id })).toEqual(
      { ok: false, error: "tag_not_found" },
    );

    // And one already linked is not read back either.
    await db.insert(outfitTags).values({ outfitId, tagId: smuggled.id });
    const grouped = groupsOf(await listOutfitTags({ userId, outfitId }));

    expect(grouped[styleId]).toEqual([]);
  });

  // A malformed id reaches Postgres as SQLSTATE 22P02 and escapes a route as
  // a 500 — `src/shared/uuid.ts` exists for exactly this.
  it("a malformed id is a refusal, never a thrown 22P02", async () => {
    await expect(
      addOutfitTag({ userId, outfitId: MALFORMED_ID, tagId: formalId }),
    ).resolves.toEqual({ ok: false, error: "not_found" });
    await expect(
      addOutfitTag({ userId, outfitId, tagId: MALFORMED_ID }),
    ).resolves.toEqual({ ok: false, error: "tag_not_found" });
    await expect(
      replaceOutfitTag({
        userId,
        outfitId,
        tagTypeId: MALFORMED_ID,
        tagId: null,
      }),
    ).resolves.toEqual({ ok: false, error: "tag_not_found" });
    await expect(
      replaceOutfitTag({
        userId,
        outfitId,
        tagTypeId: styleId,
        tagId: MALFORMED_ID,
      }),
    ).resolves.toEqual({ ok: false, error: "tag_not_found" });
    await expect(
      removeOutfitTag({ userId, outfitId, tagId: MALFORMED_ID }),
    ).resolves.toEqual({ ok: false, error: "not_found" });
    await expect(
      listOutfitTags({ userId, outfitId: MALFORMED_ID }),
    ).resolves.toEqual({ ok: false, error: "not_found" });
  });
});
