import { eq } from "drizzle-orm";
import { beforeEach, describe, expect, it } from "vitest";

import { GET as typesGet, POST as typesPost } from "../../src/app/api/vocabulary/types/route";
import { POST as orderPost } from "../../src/app/api/vocabulary/types/order/route";
import {
  DELETE as typeDelete,
  PATCH as typePatch,
} from "../../src/app/api/vocabulary/types/[tagTypeId]/route";
import { POST as tagsPost } from "../../src/app/api/vocabulary/tags/route";
import {
  DELETE as tagDelete,
  PATCH as tagPatch,
} from "../../src/app/api/vocabulary/tags/[tagId]/route";
import { POST as mergePost } from "../../src/app/api/vocabulary/tags/[tagId]/merge/route";
import { db } from "../../src/db";
import { itemTags, items, tagTypes, tags, users } from "../../src/db/schema";
import type { Tag, TagType } from "../../src/features/vocabulary/types";
import { createSession } from "../../src/lib/auth/session";
import { resetTestDb } from "../helpers/db";
import { routeContext, routeJson, routeRequest } from "../helpers/route";

/**
 * Task 13's HTTP surface: the routes the four vocabulary screens write
 * through.
 *
 * The functions behind them are tested directly against the database in
 * `tests/features/vocabulary/`, so what is only testable *here* is what the
 * adapter adds:
 *
 * - **a refusal that could confirm an id is one empty 404**, on every route
 *   that names one. `createTag`, `updateTag`, `mergeTags`, `updateTagType`,
 *   `deleteTagType` and `reorderTagTypes` each already collapse "not yours"
 *   into the same `Result` error as "not there"; a route that answered 403 for
 *   one of them, or leaked a message naming the row, would undo that at the
 *   last inch. Asserted **per route**, with the stranger's answer compared
 *   byte for byte against the answer for an id that was never issued.
 * - **`includeHidden` is this screen's rule, and it is the opposite of the
 *   filter sheet's.** FR-5.4 hides a dimension from tagging and filtering; the
 *   vocabulary screen is where it has to stay visible, in its own group, with
 *   its tag count, or there is no way to bring it back.
 * - **a created type comes back whole**, `tagCount` included, so the sheet
 *   that created it can draw a group for it without a second read.
 */

const APP_ORIGIN = "http://localhost:3000";

/** Two ids of the right shape that name nothing. */
const GONE = "00000000-0000-4000-8000-00000000dead";
const ALSO_GONE = "00000000-0000-4000-8000-00000000beef";

type Answer = { status: number; body: unknown; text: string };

async function answer(response: Response): Promise<Answer> {
  const text = await response.clone().text();
  return {
    status: response.status,
    text,
    body: text === "" ? null : JSON.parse(text),
  };
}

type Fixture = {
  token: string;
  strangerToken: string;
  userId: string;
  type: Record<string, string>;
  tag: Record<string, string>;
  strangerType: string;
  strangerTag: string;
  strangerTag2: string;
};

async function signedInUser(
  email: string,
): Promise<{ userId: string; token: string }> {
  const [row] = await db
    .insert(users)
    .values({
      email,
      passwordHash: "not-a-real-hash",
      emailVerifiedAt: new Date(),
    })
    .returning({ id: users.id });
  const { token } = await createSession(row.id);
  return { userId: row.id, token };
}

/**
 * Four dimensions whose every reported number differs, so a route that
 * answered from the wrong one would be visible rather than merely smaller:
 *
 * | type | builtin | hidden | tags | rules that differ |
 * |---|---|---|---|---|
 * | Category | yes | no | 3 | one value, items only, no inventing |
 * | Fabric | no | no | 2 | several values, may invent |
 * | Occasion | no | no | 0 | outfits only, autofill off entirely |
 * | Pattern | yes | **yes** | 1 | — |
 *
 * Pattern is the FR-5.4 case: hidden, built-in, and holding a tag that sits
 * on a piece, so omitting it from the payload would lose the only route back.
 */
async function buildFixture(): Promise<Fixture> {
  const owner = await signedInUser("vocab@example.com");
  const stranger = await signedInUser("stranger-vocab@example.com");

  const typeRows = await db
    .insert(tagTypes)
    .values([
      {
        userId: owner.userId,
        name: "Category",
        description: "What kind of garment it is",
        builtin: true,
        position: 0,
        multiValue: false,
        appliesToItems: true,
        appliesToOutfits: false,
        autofillSuggest: true,
        autofillInvent: false,
      },
      {
        userId: owner.userId,
        name: "Fabric",
        builtin: false,
        position: 1,
        multiValue: true,
        appliesToItems: true,
        appliesToOutfits: false,
        autofillSuggest: true,
        autofillInvent: true,
      },
      {
        userId: owner.userId,
        name: "Occasion",
        builtin: false,
        position: 2,
        multiValue: true,
        appliesToItems: false,
        appliesToOutfits: true,
        autofillSuggest: false,
        autofillInvent: false,
      },
      {
        userId: owner.userId,
        name: "Pattern",
        builtin: true,
        hidden: true,
        position: 3,
        multiValue: true,
      },
    ])
    .returning({ id: tagTypes.id, name: tagTypes.name });
  const type = Object.fromEntries(typeRows.map((row) => [row.name, row.id]));

  const tagRows = await db
    .insert(tags)
    .values([
      { userId: owner.userId, tagTypeId: type.Category, name: "shirt" },
      { userId: owner.userId, tagTypeId: type.Category, name: "trousers" },
      { userId: owner.userId, tagTypeId: type.Category, name: "shoes" },
      {
        userId: owner.userId,
        tagTypeId: type.Fabric,
        name: "linen",
        description: "cool in high summer",
      },
      {
        userId: owner.userId,
        tagTypeId: type.Fabric,
        name: "linen blend",
        description: "mostly linen, less creasing",
      },
      { userId: owner.userId, tagTypeId: type.Pattern, name: "floral" },
    ])
    .returning({ id: tags.id, name: tags.name });
  const tag = Object.fromEntries(tagRows.map((row) => [row.name, row.id]));

  // Two pieces, so the counts the delete previews report are not all 1.
  const itemRows = await db
    .insert(items)
    .values([
      { userId: owner.userId, name: "Linen shirt" },
      { userId: owner.userId, name: "Floral dress" },
    ])
    .returning({ id: items.id, name: items.name });
  const piece = Object.fromEntries(itemRows.map((row) => [row.name, row.id]));
  await db.insert(itemTags).values([
    { itemId: piece["Linen shirt"], tagId: tag.shirt },
    { itemId: piece["Linen shirt"], tagId: tag.linen },
    { itemId: piece["Floral dress"], tagId: tag["linen blend"] },
    { itemId: piece["Floral dress"], tagId: tag.floral },
  ]);

  const [strangerTypeRow] = await db
    .insert(tagTypes)
    .values({ userId: stranger.userId, name: "Category", position: 0 })
    .returning({ id: tagTypes.id });
  const strangerTagRows = await db
    .insert(tags)
    .values([
      {
        userId: stranger.userId,
        tagTypeId: strangerTypeRow.id,
        name: "shirt",
      },
      {
        userId: stranger.userId,
        tagTypeId: strangerTypeRow.id,
        name: "trousers",
      },
    ])
    .returning({ id: tags.id });

  return {
    token: owner.token,
    strangerToken: stranger.token,
    userId: owner.userId,
    type,
    tag,
    strangerType: strangerTypeRow.id,
    strangerTag: strangerTagRows[0].id,
    strangerTag2: strangerTagRows[1].id,
  };
}

type ListBody = {
  types: Array<TagType & { tagCount: number }>;
  hidden: Array<TagType & { tagCount: number }>;
};

async function listTypes(token: string): Promise<ListBody> {
  const response = await typesGet(
    routeRequest(`${APP_ORIGIN}/api/vocabulary/types`, {
      sessionToken: token,
    }),
  );
  const { status, body } = await answer(response);
  expect(status).toBe(200);
  return body as ListBody;
}

describe("the vocabulary routes", () => {
  let f: Fixture;

  beforeEach(async () => {
    await resetTestDb();
    f = await buildFixture();
  });

  // FR-5.15: the whole vocabulary, every type, its rules, and how many tags
  // it holds — with "built in" or "yours" said rather than inferred.
  it("lists types with rules, tag counts, and builtin or yours", async () => {
    const { types } = await listTypes(f.token);

    expect(types.map((type) => [type.name, type.tagCount, type.builtin])).toEqual([
      ["Category", 3, true],
      ["Fabric", 2, false],
      ["Occasion", 0, false],
    ]);

    // Every rule travels, and the three types disagree on all five of them —
    // so a payload that dropped a rule, or echoed one type's rules onto
    // another, cannot pass this.
    const category = types[0];
    const fabric = types[1];
    const occasion = types[2];
    expect({
      multiValue: category.multiValue,
      appliesToItems: category.appliesToItems,
      appliesToOutfits: category.appliesToOutfits,
      autofillSuggest: category.autofillSuggest,
      autofillInvent: category.autofillInvent,
    }).toEqual({
      multiValue: false,
      appliesToItems: true,
      appliesToOutfits: false,
      autofillSuggest: true,
      autofillInvent: false,
    });
    expect(fabric.multiValue).toBe(true);
    expect(fabric.autofillInvent).toBe(true);
    expect(occasion.appliesToItems).toBe(false);
    expect(occasion.appliesToOutfits).toBe(true);
    expect(occasion.autofillSuggest).toBe(false);
    expect(category.description).toBe("What kind of garment it is");
  });

  // FR-5.4. The filter sheet's rule is the opposite of this one, which is the
  // whole reason this assertion exists: a hidden dimension is invisible where
  // it would clutter, and visible in the one place that can bring it back.
  it("lists hidden types in their own group with their tag counts", async () => {
    const { types, hidden } = await listTypes(f.token);

    expect(types.map((type) => type.name)).not.toContain("Pattern");
    expect(hidden.map((type) => [type.name, type.tagCount, type.builtin])).toEqual([
      ["Pattern", 1, true],
    ]);
    expect(hidden[0].hidden).toBe(true);
    // And the visible group is not the hidden one with a flag: unhiding moves
    // a row between the two.
    await typePatch(
      routeJson(`${APP_ORIGIN}/api/vocabulary/types/${f.type.Pattern}`, {
        method: "PATCH",
        body: { hidden: false },
        sessionToken: f.token,
      }),
      routeContext({ tagTypeId: f.type.Pattern }),
    );
    const after = await listTypes(f.token);
    expect(after.hidden).toEqual([]);
    expect(after.types.map((type) => type.name)).toContain("Pattern");
  });

  it("creating a type from the sheet returns it ready to tag", async () => {
    const response = await typesPost(
      routeJson(`${APP_ORIGIN}/api/vocabulary/types`, {
        method: "POST",
        body: {
          name: "Season",
          description: "when I wear it",
          multiValue: true,
          appliesToItems: true,
          appliesToOutfits: true,
          autofillSuggest: true,
          autofillInvent: false,
        },
        sessionToken: f.token,
      }),
    );
    const { status, body } = await answer(response);
    expect(status).toBe(201);

    const created = body as TagType & { tagCount: number };
    expect(created.name).toBe("Season");
    expect(created.description).toBe("when I wear it");
    expect(created.builtin).toBe(false);
    expect(created.hidden).toBe(false);
    // Ready to tag: the sheet can draw a group for it from this payload
    // alone, which means an id, the rules it will enforce, and the count that
    // makes it the same shape as a row from the list.
    expect(created.id).toMatch(/^[0-9a-f-]{36}$/);
    expect(created.tagCount).toBe(0);
    expect(created.multiValue).toBe(true);
    expect(created.appliesToOutfits).toBe(true);
    expect(created.autofillInvent).toBe(false);
    // After the account's existing types rather than in front of them.
    expect(created.position).toBe(4);

    // And it is really there, in the list the screen reads.
    const { types } = await listTypes(f.token);
    expect(types.map((type) => type.name)).toContain("Season");
  });

  it("refuses an unnamed type rather than creating a blank dimension", async () => {
    const response = await typesPost(
      routeJson(`${APP_ORIGIN}/api/vocabulary/types`, {
        method: "POST",
        body: { name: "   " },
        sessionToken: f.token,
      }),
    );
    const { status, body } = await answer(response);
    expect(status).toBe(400);
    expect((body as { error: string }).error).toBe("invalid_name");
  });

  it("says a name is taken rather than failing silently", async () => {
    const response = await typesPost(
      routeJson(`${APP_ORIGIN}/api/vocabulary/types`, {
        method: "POST",
        // Case-insensitively the same dimension as the shipped Category.
        body: { name: "category" },
        sessionToken: f.token,
      }),
    );
    const { status, body } = await answer(response);
    expect(status).toBe(409);
    expect((body as { error: string }).error).toBe("name_taken");
    expect((body as { message: string }).message).toMatch(/already/i);
  });

  // FR-5.4's other half: the refusal names the thing to do instead.
  it("refuses to delete a built-in type and offers hiding it", async () => {
    const response = await typeDelete(
      routeJson(`${APP_ORIGIN}/api/vocabulary/types/${f.type.Category}`, {
        method: "DELETE",
        sessionToken: f.token,
      }),
      routeContext({ tagTypeId: f.type.Category }),
    );
    const { status, body } = await answer(response);
    expect(status).toBe(409);
    expect((body as { error: string }).error).toBe("builtin");
    expect((body as { message: string }).message).toMatch(/hide/i);

    // Still there, with its tags.
    const { types } = await listTypes(f.token);
    expect(types.map((type) => type.name)).toContain("Category");
  });

  it("deletes a type of the user's own, with its tags and their links", async () => {
    const response = await typeDelete(
      routeJson(`${APP_ORIGIN}/api/vocabulary/types/${f.type.Fabric}`, {
        method: "DELETE",
        sessionToken: f.token,
      }),
      routeContext({ tagTypeId: f.type.Fabric }),
    );
    expect((await answer(response)).status).toBe(204);

    const { types } = await listTypes(f.token);
    expect(types.map((type) => type.name)).toEqual(["Category", "Occasion"]);
    // The pieces are untouched — deleting a dimension cannot reach a
    // photograph.
    expect(await db.select({ id: items.id }).from(items)).toHaveLength(2);
  });

  it("reorders the whole list, hidden types included", async () => {
    const response = await orderPost(
      routeJson(`${APP_ORIGIN}/api/vocabulary/types/order`, {
        method: "POST",
        body: {
          orderedIds: [
            f.type.Occasion,
            f.type.Pattern,
            f.type.Category,
            f.type.Fabric,
          ],
        },
        sessionToken: f.token,
      }),
    );
    expect((await answer(response)).status).toBe(204);

    const { types, hidden } = await listTypes(f.token);
    expect(types.map((type) => type.name)).toEqual([
      "Occasion",
      "Category",
      "Fabric",
    ]);
    expect(hidden.map((type) => type.name)).toEqual(["Pattern"]);
  });

  it("creates, renames, moves and deletes a tag", async () => {
    const created = await answer(
      await tagsPost(
        routeJson(`${APP_ORIGIN}/api/vocabulary/tags`, {
          method: "POST",
          body: {
            tagTypeId: f.type.Fabric,
            name: "wool",
            description: "itches unless lined",
          },
          sessionToken: f.token,
        }),
      ),
    );
    expect(created.status).toBe(201);
    const tag = created.body as Tag;
    expect(tag.name).toBe("wool");
    expect(tag.tagTypeId).toBe(f.type.Fabric);

    const renamed = await answer(
      await tagPatch(
        routeJson(`${APP_ORIGIN}/api/vocabulary/tags/${tag.id}`, {
          method: "PATCH",
          body: { name: "merino", tagTypeId: f.type.Category, description: null },
          sessionToken: f.token,
        }),
        routeContext({ tagId: tag.id }),
      ),
    );
    expect(renamed.status).toBe(200);
    expect(renamed.body).toMatchObject({
      id: tag.id,
      name: "merino",
      tagTypeId: f.type.Category,
      description: null,
    });

    const deleted = await answer(
      await tagDelete(
        routeJson(`${APP_ORIGIN}/api/vocabulary/tags/${tag.id}`, {
          method: "DELETE",
          sessionToken: f.token,
        }),
        routeContext({ tagId: tag.id }),
      ),
    );
    expect(deleted.status).toBe(204);
    expect(
      await db.select({ id: tags.id }).from(tags).where(eq(tags.id, tag.id)),
    ).toHaveLength(0);
  });

  // FR-5.12 through the route the merge screen posts to. The survivor is in
  // the path and the absorbed tag in the body, so the id that is destroyed is
  // never the one the URL names.
  it("merges one tag into another and reports the resulting count", async () => {
    const response = await mergePost(
      routeJson(`${APP_ORIGIN}/api/vocabulary/tags/${f.tag.linen}/merge`, {
        method: "POST",
        body: { absorbTagId: f.tag["linen blend"] },
        sessionToken: f.token,
      }),
      routeContext({ tagId: f.tag.linen }),
    );
    const { status, body } = await answer(response);
    expect(status).toBe(200);
    // One piece each, no overlap, so the union is two — not one (a merge that
    // dropped the absorbed links) and not three (one that double-counted).
    expect(body).toEqual({ itemsAfter: 2 });

    expect(
      await db
        .select({ id: tags.id })
        .from(tags)
        .where(eq(tags.id, f.tag["linen blend"])),
    ).toHaveLength(0);
  });

  it("refuses a merge across two dimensions, saying why", async () => {
    const response = await mergePost(
      routeJson(`${APP_ORIGIN}/api/vocabulary/tags/${f.tag.linen}/merge`, {
        method: "POST",
        body: { absorbTagId: f.tag.shirt },
        sessionToken: f.token,
      }),
      routeContext({ tagId: f.tag.linen }),
    );
    const { status, body } = await answer(response);
    expect(status).toBe(409);
    expect((body as { error: string }).error).toBe("different_types");
    // Both tags are the caller's own, so there is nothing to hide and the
    // message can be useful.
    expect((body as { message: string }).message).toMatch(/same (type|dimension)/i);
  });

  it("refuses a signed-out request with the same 401 everywhere", async () => {
    const responses = [
      await typesGet(routeRequest(`${APP_ORIGIN}/api/vocabulary/types`)),
      await typesPost(
        routeJson(`${APP_ORIGIN}/api/vocabulary/types`, {
          method: "POST",
          body: { name: "Season" },
        }),
      ),
      await orderPost(
        routeJson(`${APP_ORIGIN}/api/vocabulary/types/order`, {
          method: "POST",
          body: { orderedIds: [] },
        }),
      ),
      await typePatch(
        routeJson(`${APP_ORIGIN}/api/vocabulary/types/${f.type.Fabric}`, {
          method: "PATCH",
          body: { name: "Cloth" },
        }),
        routeContext({ tagTypeId: f.type.Fabric }),
      ),
      await typeDelete(
        routeJson(`${APP_ORIGIN}/api/vocabulary/types/${f.type.Fabric}`, {
          method: "DELETE",
        }),
        routeContext({ tagTypeId: f.type.Fabric }),
      ),
      await tagsPost(
        routeJson(`${APP_ORIGIN}/api/vocabulary/tags`, {
          method: "POST",
          body: { tagTypeId: f.type.Fabric, name: "wool" },
        }),
      ),
      await tagPatch(
        routeJson(`${APP_ORIGIN}/api/vocabulary/tags/${f.tag.linen}`, {
          method: "PATCH",
          body: { name: "flax" },
        }),
        routeContext({ tagId: f.tag.linen }),
      ),
      await tagDelete(
        routeJson(`${APP_ORIGIN}/api/vocabulary/tags/${f.tag.linen}`, {
          method: "DELETE",
        }),
        routeContext({ tagId: f.tag.linen }),
      ),
      await mergePost(
        routeJson(`${APP_ORIGIN}/api/vocabulary/tags/${f.tag.linen}/merge`, {
          method: "POST",
          body: { absorbTagId: f.tag["linen blend"] },
        }),
        routeContext({ tagId: f.tag.linen }),
      ),
    ];

    for (const response of responses) {
      const { status, body } = await answer(response);
      expect(status).toBe(401);
      expect(body).toEqual({ error: "unauthorized" });
    }

    // And nothing was written on the way to being refused.
    const remaining = await db.select({ id: tags.id }).from(tags);
    expect(remaining).toHaveLength(8);
  });

  /*
   * Written per route rather than once, because each of these is a separate
   * adapter with its own refusal path, and the property under test is not
   * "it says no" but "it says the *same* no". Each case runs twice — the
   * stranger's session against the owner's real id, and the owner's session
   * against an id that was never issued — and the two answers are compared
   * status, body and all. A 403 on one of them, or a message naming the
   * dimension, would tell a stranger that somebody else's row exists.
   */
  /** The ids one request reaches for, none of them the caller's own. */
  type Target = { typeId: string; tagId: string; otherTagId: string };

  const refusals: Array<{
    route: string;
    call: (token: string, target: Target) => Promise<Response>;
  }> = [
    {
      route: "PATCH /api/vocabulary/types/[tagTypeId]",
      call: (token, { typeId }) =>
        typePatch(
          routeJson(`${APP_ORIGIN}/api/vocabulary/types/${typeId}`, {
            method: "PATCH",
            body: { name: "Mine now" },
            sessionToken: token,
          }),
          routeContext({ tagTypeId: typeId }),
        ),
    },
    {
      route: "DELETE /api/vocabulary/types/[tagTypeId]",
      call: (token, { typeId }) =>
        typeDelete(
          routeJson(`${APP_ORIGIN}/api/vocabulary/types/${typeId}`, {
            method: "DELETE",
            sessionToken: token,
          }),
          routeContext({ tagTypeId: typeId }),
        ),
    },
    {
      route: "POST /api/vocabulary/types/order",
      call: (token, { typeId }) =>
        orderPost(
          routeJson(`${APP_ORIGIN}/api/vocabulary/types/order`, {
            method: "POST",
            body: { orderedIds: [typeId] },
            sessionToken: token,
          }),
        ),
    },
    {
      route: "POST /api/vocabulary/tags",
      call: (token, { typeId }) =>
        tagsPost(
          routeJson(`${APP_ORIGIN}/api/vocabulary/tags`, {
            method: "POST",
            body: { tagTypeId: typeId, name: "trespass" },
            sessionToken: token,
          }),
        ),
    },
    {
      route: "PATCH /api/vocabulary/tags/[tagId]",
      call: (token, { tagId }) =>
        tagPatch(
          routeJson(`${APP_ORIGIN}/api/vocabulary/tags/${tagId}`, {
            method: "PATCH",
            body: { name: "mine now" },
            sessionToken: token,
          }),
          routeContext({ tagId }),
        ),
    },
    {
      route: "DELETE /api/vocabulary/tags/[tagId]",
      call: (token, { tagId }) =>
        tagDelete(
          routeJson(`${APP_ORIGIN}/api/vocabulary/tags/${tagId}`, {
            method: "DELETE",
            sessionToken: token,
          }),
          routeContext({ tagId }),
        ),
    },
    {
      route: "POST /api/vocabulary/tags/[tagId]/merge",
      call: (token, { tagId, otherTagId }) =>
        mergePost(
          routeJson(`${APP_ORIGIN}/api/vocabulary/tags/${tagId}/merge`, {
            method: "POST",
            // Two *different* ids, neither the caller's: a merge of one id
            // into itself is refused on the inputs alone, which would make
            // this assertion pass without the ownership check running at all.
            body: { absorbTagId: otherTagId },
            sessionToken: token,
          }),
          routeContext({ tagId }),
        ),
    },
  ];

  it.each(refusals)("$route refuses another user's ids", async ({ call }) => {
    // The owner, reaching for rows that belong to the stranger.
    const borrowed = await answer(
      await call(f.token, {
        typeId: f.strangerType,
        tagId: f.strangerTag,
        otherTagId: f.strangerTag2,
      }),
    );
    expect(borrowed.status).toBe(404);

    // The same request against ids nobody was ever issued. Identical answer,
    // so the first one confirmed nothing.
    const invented = await answer(
      await call(f.token, {
        typeId: GONE,
        tagId: GONE,
        otherTagId: ALSO_GONE,
      }),
    );
    expect(invented).toEqual(borrowed);
    expect(invented.text).toBe("");

    // And from the other side: the stranger reaching for the owner's rows
    // gets it too, which is the case a 403 would give away.
    const theOtherWay = await answer(
      await call(f.strangerToken, {
        typeId: f.type.Fabric,
        tagId: f.tag.linen,
        otherTagId: f.tag["linen blend"],
      }),
    );
    expect(theOtherWay).toEqual(borrowed);

    // Nothing of the stranger's was touched on the way.
    expect(
      await db
        .select({ name: tags.name })
        .from(tags)
        .where(eq(tags.id, f.strangerTag)),
    ).toEqual([{ name: "shirt" }]);
    expect(
      await db
        .select({ name: tagTypes.name })
        .from(tagTypes)
        .where(eq(tagTypes.id, f.strangerType)),
    ).toEqual([{ name: "Category" }]);

    // And nothing of the owner's, which is what the stranger's attempt went
    // for: a refusal that still performed the write would be a 404 with the
    // damage done.
    expect(
      await db
        .select({ name: tags.name })
        .from(tags)
        .where(eq(tags.id, f.tag.linen)),
    ).toEqual([{ name: "linen" }]);
    expect(
      await db
        .select({ name: tagTypes.name })
        .from(tagTypes)
        .where(eq(tagTypes.id, f.type.Fabric)),
    ).toEqual([{ name: "Fabric" }]);
  });

  it("answers from the requesting account's vocabulary and no other", async () => {
    const { types, hidden } = await listTypes(f.strangerToken);
    expect(types.map((type) => [type.name, type.tagCount])).toEqual([
      ["Category", 2],
    ]);
    expect(hidden).toEqual([]);
  });
});
