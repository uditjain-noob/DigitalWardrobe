# Hardening — what must happen before strangers can sign up

Nothing in this file blocks the local milestone. Everything in it blocks a public URL.

It exists because the alternative to writing things down is fixing them immediately, and
fixing everything immediately is how three tasks cost as much as the eight before them.
Each entry carries the measurement that found it, so nobody has to re-derive it.

**Status: milestone 1 (local, single user) in progress.** Items here are parked, not dropped.

---

## Blocks public signup

| # | Thing | Why it blocks | Where |
|---|---|---|---|
| H1 | **Per-account caps** (`checkCaps`) | CLAUDE.md: "the only thing between open signup and an unbounded bill". Task 10 left a commented seam between decode and `put`. | plan 1 Task 13 |
| H2 | **Account deletion** | A legal obligation once real people have accounts. | plan 1 Task 17 |
| H3 | **Cap must count cutout bytes** | Task 13 sums `originalBytes + displayBytes + thumbBytes` only. With plan 3's cutouts uncounted, real occupancy is several times what the cap believes. | plan 3 |
| H4 | **Upload rate limit vs decode timeout** | 20,000 ms per upload x 200 uploads/hour/account is ~1.1 CPU-hours per hour from one account. The two numbers have to be set together. Task 16 set the limit to those numbers (`UPLOAD_RATE_LIMIT`, `UPLOAD_RATE_WINDOW_SECONDS` in `src/app/api/items/upload/failure.ts`) without re-deriving the interaction, as briefed. | plan 1 Tasks 11/16 |
| H23 | **The upload route buffers the whole body before the size check** | NFR-3.4's 15 MiB ceiling is enforced inside `createItemFromPhoto`, i.e. after `request.formData()` has already read and materialised the body. A 200 MB POST is therefore 200 MB of this process's memory before it is refused, and the rate limit is the only thing bounding how often. A `content-length` pre-check is advisory (absent or lying on a chunked request); the real fix is a streaming cap at the boundary. | plan 1 Task 16 |
| H5 | **Database indexes** | The schema declares **zero** `index()`. Every query is `userId`-scoped and none has an index to use; the stranded sweep plans as `Seq Scan` + sort. Harmless at demo scale. Specifics measured since: `items (user_id, created_at desc, id desc)` for `listItems` — **the trailing `id` must descend** or the planner sorts anyway; `photos (user_id)` is the first high-frequency need, from Task 12's photo route. Plan 2 Task 8 adds a second: `photos (item_id, created_at, id)` — `listPhotos` and `deletePhoto` both read a piece's photographs in that exact order, and `deletePhoto` does it inside a transaction holding a `for update` lock on the piece, so a seq scan there is held lock time rather than only latency. Plan 2 Task 9 changes the first one: `listItems` now carries `archived_at is null`, so the index it wants is **partial** — `items (user_id, created_at desc, id desc) where archived_at is null` — and the archive screen wants its own, `items (user_id, archived_at desc, id desc) where archived_at is not null`. Wants `EXPLAIN` against a populated table, which does not exist yet. | plan 1 Task 13 |

## Blocks deploy (milestone 2)

| # | Thing | Why | Where |
|---|---|---|---|
| H6 | **Host time sync** | The orphan sweep refuses beyond 15 s of clock skew. No time sync = a daily failing job and a backlog that never drains, with the symptom nowhere near the cause. Runbook step 8 now installs it — verify it on the real box. | runbook |
| H7 | **DB role needs `pg_read_all_stats`** (or superuser) | Otherwise the orphan sweep refuses loudly, every time. True today (`POSTGRES_USER: wardrobe` is the bootstrap superuser) but not enforced anywhere. | runbook / compose |
| H8 | **R2 behaviour is untested** | Two production-vs-local gaps already bit us: Garage accepts `DeleteObjects` over 1,000 keys where S3/R2 reject it, and Garage accepted SigV4 signatures +24 h out. Verify both against real R2 before trusting either. | plan 1 Task 18 |
| H9 | **Decode concurrency is per process** | Web + worker each cap at 2, so the host can see 4 children (3,109 MiB at 49.8 MP). Exactly one process may spawn decode children. | infra doc |

## Known, measured, deliberately deferred

| # | Thing | Measurement |
|---|---|---|
| H10 | **NFR-2.3 exceeded for full-resolution HEIC** | 5.94 s at 49.8 MP, 9.28 s at the 80 MP ceiling, against 1.85 s for a phone's default 12.4 MP. Moving conversion to the worker halves it but forces storing the raw HEIC meanwhile (~7x the per-piece budget, permanent for a `failed` photo). |
| H11 | **Orphan objects are charged to nobody** | An upload interrupted between the `put` and the commit leaves an object with no row — invisible to the cap, on the operator's bill. The daily sweep reclaims it; the sweep itself is only worth running once there is real traffic. |
| H12 | **In-flight renders survive item deletion** | `processPhoto` reads its row once; if the item is deleted mid-flight the renditions are still written after the prefix delete, so a deleted item's photo survives up to a day. Recorded at plan 1 Task 16. **Widened at plan 2 Task 9**, which gave item deletion a use case (`deleteItem`): the window is now one per *photograph of the piece* rather than one, so a piece with eight photographs mid-render can leave up to sixteen objects. Same remedy — Task 11's sweep. What Task 9 did close is the other half: `deleteItem` takes `select … for update` on the piece before listing its photographs, so a concurrent `addPhotoToItem` cannot slip a row in after the listing and have the cascade remove it unseen. Measured rather than reasoned: with the lock, a second connection's `insert into photos … item_id = <locked piece>` is cancelled by a 700 ms `lock_timeout` (SQLSTATE 55P03) because a child insert takes `for key share` on the parent row; without it the same insert returns immediately. |
| H13 | **Two decode tests rely on vitest's default 5 s timeout** | They fail on a saturated machine. Fix is an explicit timeout, not a widened bound. |
| ~~H14~~ | ~~`photos.status` has no CHECK constraint~~ | **Fixed, both columns, at plan 2 Task 8** (migration `0006_easy_sphinx.sql`): `photos_status_check` and `email_tokens_purpose_check`. Measured rather than assumed, in both directions — before the migration `insert ... purpose = 'banana'` returned `rowCount: 1`; after it, dropping `photos_status_check` by hand let `status = 'banana'` through **and the row stayed in the test database until it was deleted by hand**, which is also what blocked re-adding the constraint. `email_tokens.purpose` went in the same migration deliberately: fixing one of a known pair is what leaves the next reader unable to tell which columns are guarded. | fixed |
| ~~H15~~ | ~~`setPrimaryPhoto` can point at another user's photo~~ | **Fixed at plan 2 Task 8**, the task that made the column writable from input. The update is one statement scoped by piece, owner, **and** an `exists` on a photograph whose `item_id` and `user_id` both match, with `returning` deciding `not_found`; cross-user, cross-item and cross-user-piece are each pinned by a test, and removing the `exists` clause turns exactly the cross-user and cross-item ones red (measured). What is *not* done: the database still accepts the broken state written directly. The belt-and-braces fix is a `unique (item_id, id)` on `photos` plus a composite `foreign key (id, primary_photo_id) references photos (item_id, id)`, which drizzle-kit cannot generate for a circular composite reference without a hand-edited migration — not worth that today, since the only writer is one scoped statement with tests on it. | fixed |
| H16 | **Partial delete reports nothing it deleted** | A mid-chunk `DeleteObjects` failure throws after real deletions. Harmless for the sweep; materially different for account and item deletion in Tasks 16/17. |
| H27 | **`deletePhoto` accepts two sources of orphaned objects** | Rows are deleted first and the objects second (NFR-5.2's direction: the reverse leaves a photograph whose bytes are gone and no screen offering a way to clear it), and the object delete is best-effort — a rejection would report failure for an operation that succeeded, and the retry would then answer `not_found`. So (a) a failing `store.delete` leaves up to three objects nothing references, and (b) a photograph deleted while `processPhoto` is mid-render gets its `display`/`thumb` written *after* those objects were removed — the handler reads its row once, and its final row update then matches nothing (measured: an update with no matching row is not an error). Same shape as H12, same remedy: Task 11's orphan sweep reclaims both after 24 h. |
| H25 | **The vocabulary caps are count-then-insert, so concurrency can overshoot them** | `checkTagTypeCap` / `checkTagCap` (plan 2 Task 2) read the account's count and the insert follows in a separate statement, so N simultaneous creates can all see the last free slot and land N-1 rows over the cap. Bounded by in-flight requests, and the cost is rows rather than a bill or a photograph — a tag is not an object in storage, which is why this is not treated like H1. The fix, when it matters, is a constraint trigger counting siblings or a per-account advisory lock; both make every create pay for a race one person pressing a button twice cannot usefully win. Measured only as reasoning about the two statements — not reproduced, because reproducing it needs concurrent requests the app cannot yet make. |
| H28 | **`listArchived` is unpaginated** | The signature the plan fixed (`listArchived(input: { userId: string })`) has no cursor, so the archive screen renders every archived piece in one payload — while the wardrobe beside it pages at 40. Harmless with one user, and archiving is deliberately the cheap answer to a full wardrobe, so the archive is the list most likely to grow: at the item cap's own scale (`MAX_ITEMS_PER_ACCOUNT`, 1,000 locally) that is a thousand summaries and a thousand thumbnail requests from one screen. Not fixed at plan 2 Task 9 because the fix is `listItems`' cursor applied to `archived_at` and the shape belongs to the screen that consumes it (plan 2 Task 13). Measured only as the absence of a `limit`, not profiled. |
| H26 | **Tag type and tag names have no length bound** | `createTagType` trims and refuses empty, and nothing else: `name` is `text`, so a 1 MB name is storable and would then be rendered in every chip, filter row and vocabulary list. Not sanitising is deliberate (CLAUDE.md, NFR-4.10) but that argument is about *characters*, not about length. The bound belongs in the same place as the cap values (`env`), and the matching one for `description` with it. Harmless with one user; it is a stranger-reachable way to make the UI unusable once signup is open. |
| ~~H24~~ | ~~Pre-existing dev accounts have no vocabulary~~ | **Fixed.** All 8 local accounts backfilled with the built-in vocabulary (40 tag types), the one-off script removed. Verified: `udit191@gmail.com` now has Category 12, Colour 0, Pattern 0, Style 6, General 0 — the shipped shape. Not a migration, because this is seed data per account (NFR-9.3), and production does not exist yet. | fixed |

| H17 | **`total` costs a second full scan on every page** | `listItems` runs `count(*)` alongside the page. Cheap now; if it matters, return `total` only when no cursor is supplied. | plan 1 Task 13 |
| H18 | **`total` and the page are two statements** | A concurrent insert can make them disagree by one. Cosmetic. | plan 1 Task 13 |
| H19 | **`HitArea`'s 44x44 is asserted, not hit-tested, in CI** | jsdom has no layout engine, so the standing test evaluates the overlay's declarations against an explicit model of the properties involved (position, width/height, min-width/min-height, pointer-events) and asserts the box they produce. Measured for real once at Task 14: in Chromium a chip drawn 24x26 gets a 44x44 overlay centred on it (offset 0,0), and a real mouse click 4px outside the drawn edge fired the control's own handler. A standing hit test needs a headless browser in the suite. | plan 1 Task 14 |
| H20 | **`next build` needs a filled `.env`, and `.env.example` does not fill it** | The build collects page data by importing route modules, which validate `src/env.ts` at module load, so every var must be set *at build time*. `.env.example` ships `RESEND_API_KEY=` empty and `env.ts` requires >=1 character, so `cp .env.example .env` still fails the build. Harmless locally (`npm run dev` never collects page data); the milestone-2 image build needs build-time values or a lazier env read. | plan 1 Task 14 |
| ~~H21~~ | ~~An unattributed intermittent suite failure~~ | **Attributed and fixed.** It was H22 — the sweep test went red exactly when the dev bucket happened to hold objects, which is why it looked intermittent. | fixed |

| ~~H22~~ | ~~`npm test` deletes the local app's photographs~~ | **Fixed.** The test database was `wardrobe_test` while the Garage bucket was `wardrobe` for both, so every dev object was a row-less orphan to `reclaimOrphanedPhotoObjects`. `docker/garage-init.sh` now provisions `wardrobe` **and** `wardrobe-test` and grants the key on both; `vitest.config.ts` points the suite at `wardrobe-test`. Verified rather than assumed: 9 dev objects seeded, full suite run, 9 still present — the same sequence left 0 before the change. Fixed immediately rather than parked because it is data loss on the exact path the user is about to walk. | fixed |

---

## The bar that put things here

During milestone 1, a review finding is fixed immediately only if it is one of:

1. **data loss** — the user's photographs or wardrobe are destroyed or corrupted;
2. **a hole a stranger can reach** — once there is a public URL;
3. **the app visibly does not work.**

Everything else lands in this file with its measurement. This is a deliberate change of pace,
made after tasks 9-11 consumed as much effort as tasks 1-8 combined while the app still had no
screen anybody could look at. The findings were real; fixing all of them immediately was not
the right order.
