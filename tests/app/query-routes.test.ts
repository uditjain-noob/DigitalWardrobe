import { eq } from "drizzle-orm";
import { beforeEach, describe, expect, it } from "vitest";

import { GET as itemsRoute } from "../../src/app/api/items/route";
import { GET as bandsRoute } from "../../src/app/api/items/bands/route";
import { GET as facetsRoute } from "../../src/app/api/items/facets/route";
import { GET as searchRoute } from "../../src/app/api/search/route";
import { db } from "../../src/db";
import { itemTags, items, tagTypes, tags, users } from "../../src/db/schema";
import type { ItemsPage } from "../../src/features/items/list";
import type { Bands } from "../../src/features/query/bands";
import type { SearchHit } from "../../src/features/query/search";
import { createSession } from "../../src/lib/auth/session";
import { resetTestDb } from "../helpers/db";
import { routeRequest } from "../helpers/route";

/**
 * Task 7's HTTP surface: the four routes the filtering screens read.
 *
 * These are thin adapters, and the engine behind each one is tested directly
 * against the database in `tests/features/query/`. What is only testable
 * *here* is what the adapter adds, and all of it has bitten some project
 * somewhere:
 *
 * - **`dropped` survives the trip.** Review Focus 3 is about a *URL* — a
 *   bookmarked filter naming a tag that has since been deleted. `parseFilters`
 *   reports what it could not apply; a route that computes that and then
 *   leaves it out of the JSON turns the whole mechanism into a silent wrong
 *   answer, and no test of `parseFilters` would notice.
 * - **`%` survives URL decoding.** A search for `50%` arrives as `q=50%25`,
 *   and a route that reads the raw query string rather than the decoded
 *   parameter sees something else entirely.
 * - **every route refuses a signed-out request the same way**, and none of
 *   them answers from another account's wardrobe.
 */

const APP_ORIGIN = "http://localhost:3000";

/** An id of the right shape that names nothing — the dead bookmark's tag. */
const GONE = "00000000-0000-4000-8000-00000000dead";

type Handler = (request: ReturnType<typeof routeRequest>) => Promise<Response>;

const ROUTES: Record<string, { path: string; handler: Handler }> = {
  items: { path: "/api/items", handler: itemsRoute },
  bands: { path: "/api/items/bands", handler: bandsRoute },
  facets: { path: "/api/items/facets", handler: facetsRoute },
  search: { path: "/api/search", handler: searchRoute },
};

async function call(
  route: keyof typeof ROUTES,
  query = "",
  options: { sessionToken?: string } = {},
): Promise<{ status: number; headers: Headers; body: unknown }> {
  const { path, handler } = ROUTES[route];
  const response = await handler(
    routeRequest(`${APP_ORIGIN}${path}${query}`, {
      sessionToken: options.sessionToken,
    }),
  );
  return {
    status: response.status,
    headers: response.headers,
    body: await response.clone().json(),
  };
}

type Fixture = {
  token: string;
  strangerToken: string;
  userId: string;
  categoryType: string;
  fabricType: string;
  tag: Record<string, string>;
  piece: Record<string, string>;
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
 * Four pieces over two dimensions, sized so every number below is wrong under
 * a different implementation rather than merely smaller:
 *
 * | piece | Category | Fabric |
 * |---|---|---|
 * | `linenShirt` ("Linen shirt") | shirt | linen |
 * | `silkShirt` ("Silk shirt") | shirt | silk |
 * | `linenTrousers` ("Linen trousers") | trousers | linen |
 * | `halfLinen` ("50% linen") | — | — |
 *
 * `shoes` is a Category value nothing carries, so it is always a dropped band
 * and always a zero facet; `halfLinen` is in no Category at all, so it is what
 * `untagged` finds and what `%` must reach literally.
 */
async function buildFixture(): Promise<Fixture> {
  const owner = await signedInUser("routes@example.com");
  const stranger = await signedInUser("stranger-routes@example.com");

  const typeRows = await db
    .insert(tagTypes)
    .values([
      { userId: owner.userId, name: "Category", position: 0, multiValue: false },
      { userId: owner.userId, name: "Fabric", position: 1, multiValue: true },
    ])
    .returning({ id: tagTypes.id, name: tagTypes.name });
  const typeId = new Map(typeRows.map((row) => [row.name, row.id]));
  const categoryType = typeId.get("Category") ?? "";
  const fabricType = typeId.get("Fabric") ?? "";

  const tagRows = await db
    .insert(tags)
    .values([
      { userId: owner.userId, tagTypeId: categoryType, name: "shirt", position: 0 },
      { userId: owner.userId, tagTypeId: categoryType, name: "trousers", position: 1 },
      { userId: owner.userId, tagTypeId: categoryType, name: "shoes", position: 2 },
      {
        userId: owner.userId,
        tagTypeId: fabricType,
        name: "linen",
        position: 0,
        description: "cool in high summer",
      },
      { userId: owner.userId, tagTypeId: fabricType, name: "silk", position: 1 },
    ])
    .returning({ id: tags.id, name: tags.name });
  const tag = Object.fromEntries(tagRows.map((row) => [row.name, row.id]));

  const specs = [
    { key: "linenShirt", name: "Linen shirt", tags: ["shirt", "linen"] },
    { key: "silkShirt", name: "Silk shirt", tags: ["shirt", "silk"] },
    { key: "linenTrousers", name: "Linen trousers", tags: ["trousers", "linen"] },
    { key: "halfLinen", name: "50% linen", tags: [] as string[] },
  ];

  const piece: Record<string, string> = {};
  // One at a time: `created_at` defaults to the *transaction* timestamp, so a
  // bulk insert would give every row the same value and the sort assertions
  // below would be testing only the cursor's uuid tiebreak.
  for (const spec of specs) {
    const [row] = await db
      .insert(items)
      .values({ userId: owner.userId, name: spec.name })
      .returning({ id: items.id });
    piece[spec.key] = row.id;
    if (spec.tags.length > 0) {
      await db
        .insert(itemTags)
        .values(spec.tags.map((name) => ({ itemId: row.id, tagId: tag[name] })));
    }
  }

  return {
    token: owner.token,
    strangerToken: stranger.token,
    userId: owner.userId,
    categoryType,
    fabricType,
    tag,
    piece,
  };
}

function namesOf(page: ItemsPage): string[] {
  return page.items.map((item) => item.displayName);
}

describe("the four filtering routes", () => {
  let f: Fixture;

  beforeEach(async () => {
    await resetTestDb();
    f = await buildFixture();
  });

  it("refuses a signed-out request with the same 401 on every route", async () => {
    for (const route of Object.keys(ROUTES) as (keyof typeof ROUTES)[]) {
      const { status, body } = await call(route, "?q=linen");
      expect(status, route).toBe(401);
      // Nothing here is identifying — these URLs name no row — so a 401 is
      // both honest and safe, unlike the photo route's uniform 404.
      expect(body, route).toEqual({ error: "unauthorized" });
    }
  });

  it("keeps every answer out of a shared cache", async () => {
    for (const route of Object.keys(ROUTES) as (keyof typeof ROUTES)[]) {
      const { status, headers } = await call(route, "?q=linen", {
        sessionToken: f.token,
      });
      expect(status, route).toBe(200);
      expect(headers.get("cache-control"), route).toContain("private");
    }
  });

  it("filters the grid by tag, any-of within a type and all-of across", async () => {
    const oneType = (await call(
      "items",
      `?tag=${f.tag.shirt}&tag=${f.tag.trousers}`,
      { sessionToken: f.token },
    )).body as ItemsPage;
    expect(new Set(namesOf(oneType))).toEqual(
      new Set(["Linen shirt", "Silk shirt", "Linen trousers"]),
    );

    const twoTypes = (await call(
      "items",
      `?tag=${f.tag.shirt}&tag=${f.tag.linen}`,
      { sessionToken: f.token },
    )).body as ItemsPage;
    expect(namesOf(twoTypes)).toEqual(["Linen shirt"]);
    expect(twoTypes.total).toBe(1);
  });

  it("reads untagged, sort and q off the query string", async () => {
    const untagged = (await call("items", `?untagged=${f.categoryType}`, {
      sessionToken: f.token,
    })).body as ItemsPage;
    expect(namesOf(untagged)).toEqual(["50% linen"]);

    const ascending = (await call("items", "?sort=name_asc", {
      sessionToken: f.token,
    })).body as ItemsPage;
    expect(namesOf(ascending)).toEqual([
      "50% linen",
      "Linen shirt",
      "Linen trousers",
      "Silk shirt",
    ]);

    // An unrecognised sort falls back rather than failing: the wardrobe is
    // all there, in the default order. Newest first, so declaration order
    // reversed.
    const nonsense = (await call("items", "?sort=sideways", {
      sessionToken: f.token,
    })).body as ItemsPage;
    expect(namesOf(nonsense)).toEqual([
      "50% linen",
      "Linen trousers",
      "Silk shirt",
      "Linen shirt",
    ]);

    const searched = (await call("items", "?q=trousers", {
      sessionToken: f.token,
    })).body as ItemsPage;
    expect(namesOf(searched)).toEqual(["Linen trousers"]);
  });

  // Review Focus 3, at the surface it is actually about: a bookmarked URL.
  it("applies the rest of a filter whose tag is gone, and says what it dropped", async () => {
    const bookmark = `?tag=${GONE}&tag=${f.tag.linen}`;
    const page = (await call("items", bookmark, { sessionToken: f.token }))
      .body as ItemsPage & { dropped: string[] };

    // Half one: the linen filter still applies — two pieces, not the
    // wardrobe's four and not zero.
    expect(new Set(namesOf(page))).toEqual(
      new Set(["Linen shirt", "Linen trousers"]),
    );
    expect(page.total).toBe(2);
    // Half two: the client is told, so the screen can say so.
    expect(page.dropped).toEqual([GONE]);

    // And the same report on the other two routes that accept filters,
    // because each is a screen that would otherwise show less than the user
    // asked for without saying why.
    const banded = (await call("bands", bookmark, { sessionToken: f.token }))
      .body as Bands & { dropped: string[] };
    expect(banded.dropped).toEqual([GONE]);
    expect(banded.bands.map((band) => band.name)).toEqual(["shirt", "trousers"]);

    const faceted = (await call("facets", bookmark, { sessionToken: f.token }))
      .body as { dropped: string[] };
    expect(faceted.dropped).toEqual([GONE]);

    // An unfiltered URL reports nothing dropped — otherwise the assertions
    // above would pass against a route that always reported something.
    const clean = (await call("items", "", { sessionToken: f.token }))
      .body as ItemsPage & { dropped: string[] };
    expect(clean.dropped).toEqual([]);
    expect(clean.total).toBe(4);
  });

  it("returns bands with their counts, and names the ones it dropped", async () => {
    const { body } = await call("bands", "", { sessionToken: f.token });
    const bands = body as Bands & { dropped: string[] };

    expect(
      bands.bands.map((band) => ({ name: band.name, count: band.count })),
    ).toEqual([
      { name: "shirt", count: 2 },
      { name: "trousers", count: 1 },
    ]);
    // `shoes` matches nothing, so it is named rather than silently absent.
    expect(bands.droppedNames).toEqual(["shoes"]);
    expect(bands.bands[0].preview.map((item) => item.displayName)).toEqual([
      "Silk shirt",
      "Linen shirt",
    ]);
    // NFR-3.6: never a signed storage URL in a payload a cache may hold.
    expect(JSON.stringify(bands)).not.toContain("X-Amz");
  });

  it("returns facet counts and the price of dropping each filter", async () => {
    const { body } = await call("facets", `?tag=${f.tag.linen}`, {
      sessionToken: f.token,
    });
    const faceted = body as {
      facets: Record<string, number>;
      relax: Array<{ filter: unknown; count: number }>;
    };

    // Under Fabric=linen: one linen shirt, one linen pair of trousers, no
    // shoes. `silk` is in the *active* type, so it is counted with that
    // type's own filter excluded — otherwise the sheet's only non-zero row
    // would be the one already ticked.
    expect(faceted.facets[f.tag.shirt]).toBe(1);
    expect(faceted.facets[f.tag.trousers]).toBe(1);
    expect(faceted.facets[f.tag.shoes]).toBe(0);
    expect(faceted.facets[f.tag.silk]).toBe(1);
    // A zero is a key, not an absence: the sheet draws it greyed out.
    expect(Object.keys(faceted.facets)).toHaveLength(5);

    // One filter applied, so one way out, priced at the whole wardrobe.
    expect(faceted.relax).toEqual([
      { filter: { tagTypeId: f.fabricType, tagIds: [f.tag.linen] }, count: 4 },
    ]);
  });

  it("searches names, tags and descriptions and says which matched", async () => {
    const { body } = await call("search", "?q=linen", {
      sessionToken: f.token,
    });
    const { hits } = body as { hits: SearchHit[] };

    const by = new Map(hits.map((hit) => [hit.displayName, hit.matchedOn]));
    expect(by.get("Linen shirt")).toEqual({ field: "name" });
    expect(by.get("50% linen")).toEqual({ field: "name" });
    expect(by.get("Linen trousers")).toEqual({ field: "name" });
    // `Silk shirt` is the control: it is named for neither, carries no linen
    // tag, and `silk` has no description — so it must be absent, which is
    // what stops the three assertions above passing against a route that
    // returned the whole wardrobe.
    expect(by.has("Silk shirt")).toBe(false);
    expect(hits).toHaveLength(3);

    // A description-only match, which is the one that reads as a bug unless
    // the route says which tag put the row there — and, since Task 14 built
    // the screen that draws it, which sentence of the user's own did
    // (`MatchedOn`): the piece contains nothing of the term, so the tag's
    // name alone says where to look rather than why it is here.
    const summery = (await call("search", "?q=high+summer", {
      sessionToken: f.token,
    })).body as { hits: SearchHit[] };
    const matchedDescription = {
      field: "description",
      tagName: "linen",
      description: "cool in high summer",
    };
    expect(
      summery.hits.map((hit) => [hit.displayName, hit.matchedOn]),
    ).toEqual([
      ["Linen trousers", matchedDescription],
      ["Linen shirt", matchedDescription],
    ]);
  });

  it("answers a blank search with no hits rather than the whole wardrobe", async () => {
    for (const query of ["", "?q=", "?q=%20%20"]) {
      const { status, body } = await call("search", query, {
        sessionToken: f.token,
      });
      expect(status, query).toBe(200);
      expect((body as { hits: SearchHit[] }).hits, query).toEqual([]);
    }
  });

  // Review Focus 5, through the layer that re-encodes it: `50%` is `q=50%25`
  // on the wire.
  it("treats %, _ and a backslash in q as literal characters", async () => {
    async function hitNames(q: string): Promise<string[]> {
      const { status, body } = await call(
        "search",
        `?q=${encodeURIComponent(q)}`,
        { sessionToken: f.token },
      );
      expect(status, q).toBe(200);
      return (body as { hits: SearchHit[] }).hits.map(
        (hit) => hit.displayName,
      );
    }

    // The literal match, and the whole wardrobe it would otherwise return.
    expect(await hitNames("50%")).toEqual(["50% linen"]);
    expect(await hitNames("%")).toEqual(["50% linen"]);
    // Nothing in this wardrobe contains an underscore or a backslash, and a
    // wildcard `_` would match every one of the four names.
    expect(await hitNames("_")).toEqual([]);
    expect(await hitNames("\\")).toEqual([]);
    // A term *ending* in the escape character is SQLSTATE 22025 unescaped —
    // a 500 from a search box anyone can type.
    for (const q of ["50%\\", "\\%", "\\\\"]) {
      const { status, body } = await call(
        "search",
        `?q=${encodeURIComponent(q)}`,
        { sessionToken: f.token },
      );
      expect(status, q).toBe(200);
      expect((body as { hits: SearchHit[] }).hits, q).toEqual([]);
    }

    // The same escaping on the grid's own `q`, which is a different code path
    // (`searchCondition`, not `searchItems`).
    const grid = (await call("items", `?q=${encodeURIComponent("50%")}`, {
      sessionToken: f.token,
    })).body as ItemsPage;
    expect(namesOf(grid)).toEqual(["50% linen"]);
  });

  it("answers from the requesting account's wardrobe and no other", async () => {
    const options = { sessionToken: f.strangerToken };

    const page = (await call("items", "", options)).body as ItemsPage;
    expect(page.items).toEqual([]);
    expect(page.total).toBe(0);

    // The stranger has no vocabulary of their own, so no bands — and in
    // particular not the owner's.
    expect((await call("bands", "", options)).body).toEqual({
      bands: [],
      droppedNames: [],
      dropped: [],
    });

    const faceted = (await call("facets", "", options)).body as {
      facets: Record<string, number>;
    };
    expect(faceted.facets).toEqual({});

    expect((await call("search", "?q=linen", options)).body).toEqual({
      hits: [],
    });

    // The owner's own tag ids, presented by the stranger, are dropped rather
    // than applied — and dropping them cannot confirm they exist, because an
    // id that never existed gets the identical answer.
    const borrowed = (await call("items", `?tag=${f.tag.linen}`, options))
      .body as ItemsPage & { dropped: string[] };
    expect(borrowed.dropped).toEqual([f.tag.linen]);
    const invented = (await call("items", `?tag=${GONE}`, options))
      .body as ItemsPage & { dropped: string[] };
    expect(invented.dropped).toEqual([GONE]);
  });

  it("drops a filter naming a dimension the user has hidden", async () => {
    await db
      .update(tagTypes)
      .set({ hidden: true })
      .where(eq(tagTypes.id, f.fabricType));

    const page = (await call("items", `?tag=${f.tag.linen}`, {
      sessionToken: f.token,
    })).body as ItemsPage & { dropped: string[] };
    // FR-5.4 hides a dimension from the vocabulary surfaces, so a URL may no
    // longer name it: the filter is dropped and reported, and the wardrobe
    // comes back whole rather than empty.
    expect(page.dropped).toEqual([f.tag.linen]);
    expect(page.total).toBe(4);
  });

  it("caps the page size and the number of hits", async () => {
    const page = (await call("items", "?limit=2", { sessionToken: f.token }))
      .body as ItemsPage;
    expect(page.items).toHaveLength(2);
    expect(page.total).toBe(4);
    expect(page.nextCursor).not.toBeNull();

    const hits = (await call("search", "?q=linen&limit=1", {
      sessionToken: f.token,
    })).body as { hits: SearchHit[] };
    expect(hits.hits).toHaveLength(1);

    for (const query of ["?q=linen&limit=banana", "?q=linen&limit=0", "?q=linen&limit=-3"]) {
      const fallback = (await call("search", query, { sessionToken: f.token }))
        .body as { hits: SearchHit[] };
      expect(fallback.hits.length, query).toBe(3);
    }
  });
});
