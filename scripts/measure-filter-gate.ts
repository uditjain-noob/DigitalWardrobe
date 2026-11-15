/*
 * **NFR-2.2's 300 ms gate, re-measured against a real vocabulary** — plan 2
 * Task 14 step 5.
 *
 * Task 6's unit test approximates this with a handful of rows; the claim NFR-2.2
 * actually makes is about the top of NFR-6.1's range — 1,000 pieces, 50 tag
 * types, 1,000 tags — and about the cost *not* growing with the vocabulary. So
 * this seeds that wardrobe and times the four reads a filtered wardrobe
 * performs.
 *
 * ## It will not run against anything but its own database
 *
 * The dev database and the `wardrobe` bucket hold the user's real
 * photographs, and `npm test` once deleted them (HARDENING H22) because a test
 * database was paired with the dev bucket. So this script **refuses** to start
 * unless it is pointed at `wardrobe_test_perf` and `wardrobe-test-perf`, both
 * provisioned by:
 *
 *     TEST_SUFFIX=_perf bash scripts/test-db.sh
 *
 * and it prints `current_database()` before the first insert, so the run's own
 * output says which database it wrote to.
 *
 * Nothing here touches the object store at all: photo *rows* are inserted so
 * the grid's `left join photos` is real, and no bytes are stored.
 *
 * ## It exits
 *
 * Two throwaway seed scripts in this project ran for 5h21m and 4h05m because
 * they never closed the pool. This one closes it in a `finally`, calls
 * `process.exit` explicitly, and carries a hard time box that kills the run
 * rather than letting it hang.
 *
 *     TEST_SUFFIX=_perf bash scripts/test-db.sh
 *     DATABASE_URL=postgres://wardrobe:wardrobe@localhost:5432/wardrobe_test_perf \
 *     S3_BUCKET=wardrobe-test-perf S3_ENDPOINT=http://localhost:3900 \
 *     S3_ACCESS_KEY_ID=unused S3_SECRET_ACCESS_KEY=unused RESEND_API_KEY=unused \
 *     APP_URL=http://localhost:3000 SESSION_COOKIE_NAME=wardrobe_session \
 *     MAX_ITEMS_PER_ACCOUNT=2000 MAX_STORAGE_BYTES_PER_ACCOUNT=5368709120 \
 *     MAX_TAG_TYPES_PER_ACCOUNT=60 MAX_TAGS_PER_ACCOUNT=1200 \
 *     npx tsx scripts/measure-filter-gate.ts
 */

import { sql } from "drizzle-orm";
import type { Pool } from "pg";

import { db } from "../src/db";
import { itemTags, items, photos, tagTypes, tags, users } from "../src/db/schema";
import { listBands } from "../src/features/query/bands";
import type { TagFilter } from "../src/features/query/filters";
import { searchItems } from "../src/features/query/search";
import { queryItems } from "../src/features/query/sql";
import { seedVocabulary } from "../src/features/vocabulary/seed";

const DATABASE = "wardrobe_test_perf";
const BUCKET = "wardrobe-test-perf";
const TIME_BOX_MS = 10 * 60 * 1000;

/** NFR-6.1's ceiling, which is the scale NFR-2.2's claim is about. */
const ITEMS = 1_000;
const TAG_TYPES = 50;
const TAGS = 1_000;

/** The gate. */
const BUDGET_MS = 300;

const RUNS = 20;
const PAGE = 60;

function must(condition: boolean, message: string): void {
  if (!condition) {
    console.error(`refusing to run: ${message}`);
    process.exit(1);
  }
}

function chunk<T>(rows: T[], size: number): T[][] {
  const out: T[][] = [];
  for (let at = 0; at < rows.length; at += size) {
    out.push(rows.slice(at, at + size));
  }
  return out;
}

type Timing = {
  what: string;
  median: number;
  max: number;
  rows: number;
};

async function time(
  what: string,
  run: () => Promise<number>,
): Promise<Timing> {
  // One warm-up, discarded: the first call pays for the connection, the plan
  // cache and the pages Postgres has not read yet, and none of those is what
  // a filter tap costs in use.
  await run();
  const samples: number[] = [];
  let rows = 0;
  for (let n = 0; n < RUNS; n += 1) {
    const from = performance.now();
    rows = await run();
    samples.push(performance.now() - from);
  }
  samples.sort((a, b) => a - b);
  return {
    what,
    median: samples[Math.floor(samples.length / 2)],
    max: samples[samples.length - 1],
    rows,
  };
}

async function seed(): Promise<{
  userId: string;
  category: string;
  colour: string;
  style: string;
  fabric: string;
}> {
  const [user] = await db
    .insert(users)
    .values({
      email: `gate-${Date.now()}@example.test`,
      passwordHash: "not-a-real-hash",
      emailVerifiedAt: new Date(),
    })
    .returning({ id: users.id });
  const userId = user.id;

  // The five shipped dimensions and their eighteen values, through the one
  // seed the app itself uses — so the band dimension is the real one.
  await seedVocabulary(userId);

  const shipped = await db
    .select({ id: tagTypes.id, name: tagTypes.name })
    .from(tagTypes)
    .where(sql`${tagTypes.userId} = ${userId}::uuid`);
  const shippedByName = new Map(shipped.map((row) => [row.name, row.id]));

  // 45 more dimensions, to 50. The first is "Fabric", because the search
  // measurement wants a dense tag with a word in it.
  const extraNames = [
    "Fabric",
    ...Array.from({ length: TAG_TYPES - shipped.length - 1 }, (_, n) => `Dimension ${n + 1}`),
  ];
  const extra = await db
    .insert(tagTypes)
    .values(
      extraNames.map((name, index) => ({
        userId,
        name,
        position: shipped.length + index,
        multiValue: true,
      })),
    )
    .returning({ id: tagTypes.id, name: tagTypes.name });

  // 982 more values, to 1,000: the three shipped dimensions that ship empty,
  // then the 45 new ones, spread evenly with the remainder on Fabric.
  const empty = ["Colour", "Pattern", "General"] as const;
  const perEmpty = 10;
  const remaining = TAGS - 18 - empty.length * perEmpty;
  const perExtra = Math.floor(remaining / extra.length);
  const rows: { userId: string; tagTypeId: string; name: string; description: string | null; position: number }[] = [];

  for (const name of empty) {
    const tagTypeId = shippedByName.get(name) as string;
    for (let n = 0; n < perEmpty; n += 1) {
      rows.push({ userId, tagTypeId, name: `${name.toLowerCase()} ${n}`, description: null, position: n });
    }
  }
  extra.forEach((type, index) => {
    const count = perExtra + (index === 0 ? remaining - perExtra * extra.length : 0);
    for (let n = 0; n < count; n += 1) {
      rows.push({
        userId,
        tagTypeId: type.id,
        // "linen" is the term the search measurement uses, and it is in one
        // tag's name and in a hundred descriptions — the three branches of
        // `searchItems` all have work to do.
        name: index === 0 && n === 0 ? "linen" : `${type.name.toLowerCase()} ${n}`,
        description:
          rows.length % 10 === 0 ? "cool like linen in high summer" : null,
        position: n,
      });
    }
  });

  for (const batch of chunk(rows, 500)) {
    await db.insert(tags).values(batch);
  }

  const allTags = await db
    .select({ id: tags.id, tagTypeId: tags.tagTypeId, name: tags.name })
    .from(tags)
    .where(sql`${tags.userId} = ${userId}::uuid`);
  console.log(`seeded ${allTags.length} tags across ${TAG_TYPES} dimensions`);

  const byType = new Map<string, string[]>();
  for (const tag of allTags) {
    const list = byType.get(tag.tagTypeId);
    if (list === undefined) byType.set(tag.tagTypeId, [tag.id]);
    else list.push(tag.id);
  }
  const of = (name: string): string[] =>
    byType.get(
      (shippedByName.get(name) ??
        extra.find((type) => type.name === name)?.id) as string,
    ) ?? [];

  const categories = of("Category");
  const colours = of("Colour");
  const styles = of("Style");
  const fabrics = of("Fabric");

  // 1,000 pieces. Fifty are named for the search's *name* branch; the rest
  // carry no name, which is the ordinary case (FR-2.5 derives one).
  const itemRows = Array.from({ length: ITEMS }, (_, n) => ({
    userId,
    name: n % 20 === 0 ? `Linen piece ${n}` : null,
    createdAt: new Date(Date.UTC(2026, 0, 1, 0, 0, 0) + n * 60_000),
  }));
  const itemIds: string[] = [];
  for (const batch of chunk(itemRows, 250)) {
    const inserted = await db
      .insert(items)
      .values(batch)
      .returning({ id: items.id });
    itemIds.push(...inserted.map((row) => row.id));
  }

  // One photograph each, so the grid's `left join photos` has a row to find.
  for (const batch of chunk(itemIds, 250)) {
    await db.insert(photos).values(
      batch.map((itemId) => ({
        userId,
        itemId,
        originalBytes: 1_500_000,
        displayBytes: 400_000,
        thumbBytes: 40_000,
        width: 1200,
        height: 1600,
        status: "ready" as const,
      })),
    );
  }
  await db.execute(
    sql`update ${items} set primary_photo_id = p.id from ${photos} p where p.item_id = ${items.id} and ${items.userId} = ${userId}::uuid`,
  );

  // Six tags a piece: one from each of the four dense dimensions, plus two
  // from the long tail. Dense where a real wardrobe is dense, sparse where it
  // is sparse — a filter over tags carried by five pieces each would measure
  // nothing a user ever does.
  const links: { itemId: string; tagId: string }[] = [];
  itemIds.forEach((itemId, n) => {
    const pick = (list: string[], at: number) =>
      list.length === 0 ? null : list[at % list.length];
    const chosen = [
      pick(categories, n),
      pick(colours, n * 7),
      pick(styles, n * 3),
      pick(fabrics, n * 11),
      pick(allTags.map((tag) => tag.id), n * 97),
      pick(allTags.map((tag) => tag.id), n * 193 + 7),
    ];
    for (const tagId of new Set(chosen.filter((id): id is string => id !== null))) {
      links.push({ itemId, tagId });
    }
  });
  for (const batch of chunk(links, 1_000)) {
    await db.insert(itemTags).values(batch).onConflictDoNothing();
  }
  console.log(`seeded ${ITEMS} pieces and ${links.length} tag links`);

  // `analyze`, deliberately: autovacuum has not run on a table seeded
  // seconds ago, and a plan chosen from default statistics is not the plan
  // the app runs with.
  await db.execute(sql`analyze`);

  return {
    userId,
    category: categories[0],
    colour: colours[0],
    style: styles[0],
    fabric: fabrics[0],
  };
}

async function main(): Promise<void> {
  must(
    (process.env.DATABASE_URL ?? "").endsWith(`/${DATABASE}`),
    `DATABASE_URL must name ${DATABASE} — the dev database holds real photographs`,
  );
  must(
    process.env.S3_BUCKET === BUCKET,
    `S3_BUCKET must be ${BUCKET} — see HARDENING H22`,
  );

  const [{ database }] = (
    await db.execute<{ database: string }>(sql`select current_database() as database`)
  ).rows;
  console.log(`connected to: ${database}`);
  must(database === DATABASE, `connected to ${database}, not ${DATABASE}`);

  const existing = (
    await db.execute<{ count: string }>(sql`select count(*) as count from ${items}`)
  ).rows[0].count;
  console.log(`pieces already here: ${existing}`);

  const seeded = await seed();
  const one: TagFilter[] = [
    { tagTypeId: "", tagIds: [seeded.category] },
  ];
  // The filter's own type id, read back from the tag — `tagFilterCondition`
  // probes `tag_type_id`, so a filter naming the wrong one matches nothing.
  const typeOf = async (tagId: string): Promise<string> =>
    (
      await db.execute<{ id: string }>(
        sql`select tag_type_id as id from ${tags} where id = ${tagId}::uuid`,
      )
    ).rows[0].id;

  one[0].tagTypeId = await typeOf(seeded.category);
  const three: TagFilter[] = [
    { tagTypeId: await typeOf(seeded.category), tagIds: [seeded.category] },
    { tagTypeId: await typeOf(seeded.colour), tagIds: [seeded.colour] },
    { tagTypeId: await typeOf(seeded.style), tagIds: [seeded.style] },
  ];

  const timings: Timing[] = [];

  timings.push(
    await time("one filter applied (page + total)", async () => {
      const page = await queryItems({
        userId: seeded.userId,
        filters: one,
        sort: "newest",
        limit: PAGE,
      });
      return page.total;
    }),
  );

  timings.push(
    await time("three filters applied (page + total)", async () => {
      const page = await queryItems({
        userId: seeded.userId,
        filters: three,
        sort: "newest",
        limit: PAGE,
      });
      return page.total;
    }),
  );

  timings.push(
    await time("the band deck, one filter applied", async () => {
      const bands = await listBands({ userId: seeded.userId, filters: one });
      return bands.bands.length;
    }),
  );

  timings.push(
    await time("a search over names, tags and descriptions", async () => {
      const hits = await searchItems({ userId: seeded.userId, q: "linen" });
      return hits.length;
    }),
  );

  console.log("");
  console.log(
    `| measurement | median | slowest of ${RUNS} | rows | ${BUDGET_MS} ms gate |`,
  );
  console.log("|---|---|---|---|---|");
  for (const timing of timings) {
    console.log(
      `| ${timing.what} | ${timing.median.toFixed(1)} ms | ${timing.max.toFixed(
        1,
      )} ms | ${timing.rows} | ${timing.max <= BUDGET_MS ? "within" : "**EXCEEDED**"} |`,
    );
  }
}

const bomb = setTimeout(() => {
  console.error(`time box of ${TIME_BOX_MS} ms exceeded — killing the run`);
  process.exit(1);
}, TIME_BOX_MS);

main()
  .then(async () => {
    clearTimeout(bomb);
    await (db.$client as Pool).end();
    // Explicit, because a pool that failed to close, or any other stray
    // handle, is how a throwaway script runs for five hours.
    process.exit(0);
  })
  .catch(async (error: unknown) => {
    clearTimeout(bomb);
    console.error(error);
    await (db.$client as Pool).end().catch(() => {});
    process.exit(1);
  });
